// What the pipeline must never do: read a table row, a code line or a symbol out
// loud, or cut a segment mid-sentence. Runs in the plan job, before a key exists.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_SEGMENT, pack, parseDoc } from './chapters.mjs';
import { toSpeech } from './speech.mjs';

const doc = { slug: 'fixture', title: 'Fixture', season: 1 };

const sentence =
  'The limiter keeps one cell per tenant, and each cell is one key on one shard, so a decision is one round trip. ';
const long = sentence.repeat(4);

test('code and tables never reach the audio', () => {
  const markdown = [
    '# Fixture',
    '',
    '## 1. A chapter',
    '',
    'Prose that should be spoken.',
    '',
    '| Field | Value |',
    '| --- | --- |',
    '| GCRA | 56 bytes |',
    '',
    '```lua',
    'redis.call("GET", KEYS[1])',
    '```',
    '',
  ].join('\n');

  const [episode] = parseDoc(markdown, doc);
  const speech = episode.segments.join(' ');

  assert.match(speech, /Prose that should be spoken/);
  assert.doesNotMatch(speech, /redis\.call/);
  assert.doesNotMatch(speech, /56 bytes/);
  assert.doesNotMatch(speech, /\|/);
});

test('a heading becomes a spoken section', () => {
  const [episode] = parseDoc('## 8. The state layer\n\nA cell holds one float.\n', doc);

  assert.equal(episode.section, '8');
  assert.equal(episode.title, 'The state layer');
  assert.equal(episode.segments[0], 'Section 8. The state layer.');
});

test('a cue is a seek point in its episode', () => {
  const markdown = ['## 8. The state layer', '', 'Cells are small.', '', '### 8.1 Key space', '', long].join(
    '\n',
  );

  const [episode] = parseDoc(markdown, doc);

  assert.equal(episode.marks.length, 1);
  assert.equal(episode.marks[0].label, '8.1 Key space');
  assert.ok(episode.marks[0].segment < episode.segments.length);
  assert.match(episode.segments[episode.marks[0].segment], /^8\.1 Key space\.$/);
});

test('a thin chapter joins the next one', () => {
  const markdown = ['## 1. Requirements', '', 'Short.', '', '## 2. Estimation', '', long].join('\n');
  const episodes = parseDoc(markdown, doc);

  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].title, '§1 Requirements and §2 Estimation');
  assert.match(episodes[0].segments[0], /^Section 1\. Requirements\.$/);
});

test('the contents chapter is not an episode', () => {
  const markdown = ['## Contents', '', '- [One](#one)', '- [Two](#two)', '', '## 8. The state layer', '', long].join(
    '\n',
  );
  const episodes = parseDoc(markdown, doc);

  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].title, 'The state layer');
});

test('segments stay under the cap and end on a sentence', () => {
  const [episode] = parseDoc(`## 1. Long\n\n${long.repeat(8)}`, doc);

  assert.ok(episode.segments.length > 1);
  for (const segment of episode.segments) {
    assert.ok(segment.length <= MAX_SEGMENT, `${segment.length} characters`);
    assert.match(segment, /[.!?]$/, segment.slice(-30));
  }
});

test('a sentence longer than a segment is cut on words', () => {
  const words = Array.from({ length: 400 }, (_, index) => `word${index}`).join(' ');
  const pieces = pack(`${words}.`);

  assert.ok(pieces.length > 1);
  for (const piece of pieces) assert.ok(piece.length <= MAX_SEGMENT);
});

test('the glossary speaks acronyms and units', () => {
  assert.match(toSpeech('GCRA and SKU and WAF'), /G C R A and S K U and waff/);
  assert.match(toSpeech('80 ms at p95'), /80 milliseconds at P 95/);
  assert.match(toSpeech('WAF → gateway'), /waff to gateway/);
  assert.match(toSpeech('≤ 3 ms'), /at most 3 milliseconds/);
});

test('markup is not read', () => {
  assert.equal(
    toSpeech('`system-design.md` **bold** [the flow](azure-request-flow.html)'),
    'system-design.md bold the flow',
  );
});
