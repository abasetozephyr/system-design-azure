#!/usr/bin/env node
// Counts what a run would speak, and lists the episodes the narrate job fans out
// to. It calls no API: the numbers cost nothing and need no key, so the workflow
// prints them before it spends anything.
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build, characters } from './chapters.mjs';
import { REPO_ROOT } from './docs.mjs';
import { CHARS_PER_SECOND } from './speech.mjs';
import { parseArgs } from './args.mjs';

const COST_PER_MILLION = 15; // tts-1, US dollars per million characters

const args = parseArgs(process.argv.slice(2));
const voice = args.voice ?? 'onyx';
const model = args.model ?? 'tts-1';
const only = args.docs ?? 'all';

const collections = build();
const selected = collections.filter((collection) => only === 'all' || collection.id === only);
if (selected.length === 0) {
  console.error(`no collection ${only} — one of ${collections.map((c) => c.id).join(', ')}`);
  process.exit(1);
}

function stamp(seconds) {
  const whole = Math.max(0, Math.round(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  return `${hours} h ${String(minutes).padStart(2, '0')} min`;
}

const money = (characters) => `$${((characters / 1_000_000) * COST_PER_MILLION).toFixed(2)}`;

const rows = selected.map((collection) => {
  const segments = collection.episodes.reduce((sum, episode) => sum + episode.segments.length, 0);
  const chars = collection.episodes.reduce((sum, episode) => sum + characters(episode), 0);
  return { collection, segments, chars };
});

const total = rows.reduce(
  (sum, row) => ({
    episodes: sum.episodes + row.collection.episodes.length,
    segments: sum.segments + row.segments,
    chars: sum.chars + row.chars,
  }),
  { episodes: 0, segments: 0, chars: 0 },
);

console.log(`model ${model}, voice ${voice}`);
console.log('');
console.log('collection                  episodes  segments  characters   length       cost');
for (const row of rows) {
  console.log(
    [
      row.collection.id.padEnd(27),
      String(row.collection.episodes.length).padStart(8),
      String(row.segments).padStart(9),
      String(row.chars).padStart(11),
      stamp(row.chars / CHARS_PER_SECOND).padStart(9),
      money(row.chars).padStart(10),
    ].join(' '),
  );
}
console.log(
  [
    'total'.padEnd(27),
    String(total.episodes).padStart(8),
    String(total.segments).padStart(9),
    String(total.chars).padStart(11),
    stamp(total.chars / CHARS_PER_SECOND).padStart(9),
    money(total.chars).padStart(10),
  ].join(' '),
);
console.log('');
console.log('estimated from 15 characters a second at 1x; assemble.mjs replaces it with measured');

const manifest = {
  generated: new Date().toISOString(),
  model,
  voice,
  collections: selected.map((collection) => ({
    id: collection.id,
    title: collection.title,
    season: collection.season,
    episodes: collection.episodes.map((episode) => ({
      id: episode.id,
      title: episode.title,
      section: episode.section,
      file: episode.file,
      segments: episode.segments.length,
      characters: characters(episode),
      seconds: Math.round(characters(episode) / CHARS_PER_SECOND),
      marks: episode.marks,
    })),
  })),
};

const manifestPath = join(REPO_ROOT, 'narration/manifest.json');
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`manifest ${manifestPath}`);

const output = args['github-output'];
if (typeof output === 'string') {
  const episodes = selected.flatMap((collection) => collection.episodes.map((episode) => episode.id));
  appendFileSync(output, `matrix=${JSON.stringify({ episode: episodes })}\n`);
  appendFileSync(output, `episodes=${episodes.length}\n`);
  console.log(`${episodes.length} episodes queued`);
}
