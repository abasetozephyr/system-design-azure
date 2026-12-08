#!/usr/bin/env node
// Speaks one episode, a segment at a time: a cached segment is copied, a missing
// one is asked of the speech API and then cached. One shard of the matrix job, so
// a failure costs one episode and a rerun costs only what was never spoken.
import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findEpisode } from './chapters.mjs';
import { REPO_ROOT } from './docs.mjs';
import { segmentKey } from './speech.mjs';
import { flag, parseArgs } from './args.mjs';

const args = parseArgs(process.argv.slice(2));
const voice = args.voice ?? 'onyx';
const model = args.model ?? 'tts-1';
const force = flag(args.force);
const cacheDir = join(REPO_ROOT, args.cache ?? 'narration/.cache');
const outDir = join(REPO_ROOT, args.out ?? 'narration/.out');
const apiKey = process.env.OPENAI_API_KEY;
const { episode } = findEpisode(args.episode);

const targetDir = join(outDir, episode.id);
mkdirSync(cacheDir, { recursive: true });
mkdirSync(targetDir, { recursive: true });

// Three at a time keeps a shard inside the API's rate limits without making a
// failed episode slow to retry.
const workers = 3;
const queue = episode.segments.map((text, index) => ({ text, index }));
let cursor = 0;
let spoken = 0;
let reused = 0;

async function speak(text) {
  if (!apiKey) {
    const error = new Error('OPENAI_API_KEY is not set — add it as a repository secret (see narration/README.md)');
    error.status = 401;
    throw error;
  }
  const response = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, voice, input: text, response_format: 'mp3', speed: 1 }),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 400);
    const error = new Error(`${response.status} ${detail}`);
    error.status = response.status;
    throw error;
  }
  return Buffer.from(await response.arrayBuffer());
}

async function withRetry(text, index) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await speak(text);
    } catch (error) {
      const retryable = error.status === undefined || error.status === 429 || error.status >= 500;
      if (!retryable || attempt >= 5) throw new Error(`segment ${index}: ${error.message}`);
      const wait = 2000 * attempt * attempt;
      console.warn(`segment ${index}: ${error.message} — retrying in ${wait / 1000}s`);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

async function worker() {
  while (cursor < queue.length) {
    const { text, index } = queue[cursor];
    cursor += 1;

    const cachePath = join(cacheDir, `${segmentKey(text, { model, voice })}.mp3`);
    const target = join(targetDir, `${index}.mp3`);

    if (!force && existsSync(cachePath) && statSync(cachePath).size > 0) {
      copyFileSync(cachePath, target);
      reused += 1;
    } else {
      const audio = await withRetry(text, index);
      writeFileSync(cachePath, audio);
      writeFileSync(target, audio);
      spoken += 1;
    }

    const done = spoken + reused;
    console.log(`${episode.id} ${String(done).padStart(3)}/${queue.length} spoken ${spoken} reused ${reused}`);
  }
}

console.log(`${episode.id}: ${queue.length} segments, ${episode.title}`);
await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, worker));
console.log(`${episode.id}: done, spoke ${spoken}, reused ${reused}`);
