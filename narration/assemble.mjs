#!/usr/bin/env node
// One MP3 per episode from the segments the narrate shards produced, then the
// manifest the player reads and the podcast feed. Needs ffmpeg and ffprobe, both
// on the runner; nothing here talks to the speech API.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { build, flat } from './chapters.mjs';
import { REPO_ROOT } from './docs.mjs';
import { parseArgs } from './args.mjs';

const args = parseArgs(process.argv.slice(2));
const segmentsDir = join(REPO_ROOT, args.segments ?? 'narration/.out');
const publicDir = join(REPO_ROOT, args.out ?? 'public');
const audioDir = join(publicDir, 'audio');
const site = (args.site ?? 'https://system-design-azure-tkq3--preview.freemilk.app').replace(/\/+$/, '');
const voice = args.voice ?? 'onyx';
const model = args.model ?? 'tts-1';

const round = (value, digits = 1) => Number(value.toFixed(digits));
const megabytes = (bytes) => (bytes / 1_000_000).toFixed(1);

function stamp(seconds) {
  const whole = Math.max(0, Math.round(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
}

const xml = (text) =>
  String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

function duration(file) {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file],
    { encoding: 'utf8' },
  );
  const seconds = Number(out.trim());
  return Number.isFinite(seconds) ? seconds : 0;
}

// Copying an MP3 is enough when every segment came from the same encoder; a
// segment that does not copy is re-encoded rather than left out.
function concat(files, target) {
  const list = join(segmentsDir, 'concat.txt');
  writeFileSync(list, `${files.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join('\n')}\n`);
  const head = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list];
  try {
    execFileSync('ffmpeg', [...head, '-c:a', 'copy', target], { stdio: 'inherit' });
  } catch {
    execFileSync(
      'ffmpeg',
      [...head, '-c:a', 'libmp3lame', '-b:a', '48k', '-ar', '24000', '-ac', '1', target],
      { stdio: 'inherit' },
    );
  }
}

const collections = build();
const episodes = flat(collections).map(({ collection, episode }) => ({
  collection,
  episode,
  files: episode.segments.map((_, index) => join(segmentsDir, episode.id, `${index}.mp3`)),
}));

const missing = episodes
  .map(({ episode, files }) => ({
    id: episode.id,
    lost: files.filter((file) => !existsSync(file)).length,
    total: files.length,
  }))
  .filter((entry) => entry.lost > 0);

if (missing.length > 0) {
  for (const entry of missing) console.error(`${entry.id}: ${entry.lost} of ${entry.total} segments missing`);
  console.error('nothing written — rerun the narration workflow, the cache keeps it cheap');
  process.exit(1);
}

rmSync(audioDir, { recursive: true, force: true });
mkdirSync(audioDir, { recursive: true });

const manifest = { generated: new Date().toISOString(), model, voice, collections: [] };
const groups = new Map();
let totalSeconds = 0;
let totalBytes = 0;

for (const { collection, episode, files } of episodes) {
  const target = join(audioDir, episode.file);
  mkdirSync(dirname(target), { recursive: true });
  concat(files, target);

  const durations = files.map(duration);
  const cueAt = new Map(episode.marks.map((mark) => [mark.segment, mark.label]));
  const marks = [];
  let at = 0;
  episode.segments.forEach((_, index) => {
    const cue = cueAt.get(index);
    if (cue) marks.push({ label: cue, at: round(at) });
    at += durations[index] ?? 0;
  });

  const bytes = statSync(target).size;
  const seconds = round(at);
  totalSeconds += seconds;
  totalBytes += bytes;

  let group = groups.get(collection.id);
  if (!group) {
    group = { id: collection.id, title: collection.title, season: collection.season, episodes: [] };
    groups.set(collection.id, group);
    manifest.collections.push(group);
  }
  group.episodes.push({
    id: episode.id,
    title: episode.title,
    section: episode.section,
    file: episode.file,
    bytes,
    seconds,
    marks,
  });

  console.log(
    `${episode.id.padEnd(48)} ${stamp(seconds).padStart(8)}  ${megabytes(bytes).padStart(6)} MB  ${marks.length} marks`,
  );
}

writeFileSync(join(audioDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync(join(publicDir, 'feed.xml'), feed(manifest, site));

const summary = `Narration: ${episodes.length} episodes, ${stamp(totalSeconds)}, ${megabytes(totalBytes)} MB`;
writeFileSync(join(segmentsDir, 'summary.txt'), `${summary}\n`);
console.log(summary);
console.log(`written to ${audioDir} and ${join(publicDir, 'feed.xml')}`);

function feed(current, base) {
  const all = [];
  for (const collection of current.collections) {
    collection.episodes.forEach((episode, index) => all.push({ collection, episode, index }));
  }

  const items = all.map(({ collection, episode, index }, order) => {
    const parts = episode.marks.map((mark) => mark.label).join(' · ');
    const description = parts ? `${collection.title} — ${parts}` : collection.title;
    const url = `${base}/audio/${episode.file}`;
    const date = new Date(Date.now() - (all.length - order) * 3_600_000).toUTCString();
    return [
      '    <item>',
      `      <title>${xml(episode.title)}</title>`,
      `      <itunes:season>${collection.season}</itunes:season>`,
      `      <itunes:episode>${index + 1}</itunes:episode>`,
      `      <description>${xml(description)}</description>`,
      `      <itunes:summary>${xml(description)}</itunes:summary>`,
      `      <guid isPermaLink="false">${xml(episode.id)}</guid>`,
      `      <pubDate>${date}</pubDate>`,
      `      <enclosure url="${xml(url)}" length="${episode.bytes}" type="audio/mpeg"/>`,
      `      <itunes:duration>${stamp(episode.seconds)}</itunes:duration>`,
      '    </item>',
    ].join('\n');
  });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <channel>',
    '    <title>system-design-azure, read aloud</title>',
    `    <link>${xml(base)}</link>`,
    '    <description>The design walkthroughs in this repository, read aloud without their tables and code.</description>',
    '    <language>en</language>',
    '    <itunes:author>system-design-azure</itunes:author>',
    '    <itunes:explicit>false</itunes:explicit>',
    '    <itunes:category text="Technology"/>',
    `    <atom:link href="${xml(`${base}/feed.xml`)}" rel="self" type="application/rss+xml"/>`,
    ...items,
    '  </channel>',
    '</rss>',
    '',
  ].join('\n');
}
