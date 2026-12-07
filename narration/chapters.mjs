// Markdown to episodes: every "##" is one episode, every "###" a spoken cue, and
// fenced code and tables are dropped because nobody listens to a table. The pure
// functions are exported so segment.test.mjs can pin the rules.
import { readFileSync } from 'node:fs';
import { DOCS, docPath } from './docs.mjs';
import { toSpeech } from './speech.mjs';

export const MAX_SEGMENT = 1000;

// Under this many characters a chapter leans on its neighbour instead of standing
// alone, so there are no twenty-second episodes in the library.
const THIN_EPISODE = 250;

export function slugify(text) {
  return text
    .toLowerCase()
    .replace(/§/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
}

function splitNumber(raw) {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim();
  const match = /^(\d+(?:\.\d+)*)\.?\s+(.*)$/.exec(text);
  if (!match) return { number: '', title: text };
  return { number: match[1], title: match[2].trim() };
}

// The spoken heading: "Section 8. The state layer." A chapter without a number
// is just its title.
function headingText(number, title) {
  const spoken = toSpeech(title);
  if (!spoken) return '';
  return number ? `Section ${number}. ${spoken}.` : `${spoken}.`;
}

// A line that speaks nothing: a fence, a table row, an HTML block, a rule, the
// frontmatter. Everything else is text, a heading or a cue.
function cleanLines(markdown) {
  const source = markdown.replace(/\r\n?/g, '\n').split('\n');
  let index = 0;

  if (source[0]?.trim() === '---') {
    index = 1;
    while (index < source.length && source[index].trim() !== '---') index += 1;
    index += 1;
  }

  const lines = [];
  let inFence = false;
  for (; index < source.length; index += 1) {
    const line = source[index].replace(/\s+$/, '');
    const text = line.trim();
    if (inFence) {
      if (text.startsWith('```')) inFence = false;
      continue;
    }
    if (text.startsWith('```')) {
      inFence = true;
      continue;
    }
    if (text.startsWith('<!--')) continue;
    if (text.startsWith('<') && text.endsWith('>')) continue;
    if (text.startsWith('|')) continue;
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(text)) continue;
    lines.push(line);
  }
  return lines;
}

// One pass over the document, keeping the order of paragraphs and cues inside a
// chapter, because a cue is a seek point in the episode it belongs to.
function readSections(markdown, doc) {
  const sections = [];
  let current = { title: doc.title, blocks: [] };
  let paragraph = [];

  const flush = () => {
    if (paragraph.length === 0) return;
    current.blocks.push({ kind: 'text', text: paragraph.join(' ') });
    paragraph = [];
  };
  const start = (title) => {
    flush();
    sections.push(current);
    current = { title, blocks: [] };
  };

  for (const line of cleanLines(markdown)) {
    const text = line.trim();
    if (text === '') {
      flush();
      continue;
    }
    if (text.startsWith('### ')) {
      flush();
      current.blocks.push({ kind: 'mark', text: text.slice(4).trim() });
      continue;
    }
    if (text.startsWith('## ')) {
      start(text.slice(3).trim());
      continue;
    }
    if (text.startsWith('# ')) {
      if (sections.length === 0 && current.blocks.length === 0) current.title = text.slice(2).trim();
      continue;
    }
    if (/^(?:[-*+]|\d+\.)\s+/.test(text)) {
      flush();
      paragraph.push(text.replace(/^(?:[-*+]|\d+\.)\s+/, ''));
      flush();
      continue;
    }
    paragraph.push(text);
  }
  flush();
  sections.push(current);
  return sections;
}

// Sentences first, words only when one sentence is longer than a segment. A
// segment that ends mid-sentence sounds like a dropped call.
function cutWords(text, max) {
  const out = [];
  let current = '';
  for (const word of text.split(/\s+/)) {
    if (!current) {
      current = word;
      continue;
    }
    if (current.length + 1 + word.length <= max) {
      current += ` ${word}`;
      continue;
    }
    out.push(current);
    current = word;
  }
  if (current) out.push(current);
  return out;
}

export function pack(text, max = MAX_SEGMENT) {
  const out = [];
  let current = '';
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    if (sentence.length > max) {
      if (current) {
        out.push(current);
        current = '';
      }
      out.push(...cutWords(sentence, max));
      continue;
    }
    if (!current) {
      current = sentence;
      continue;
    }
    if (current.length + 1 + sentence.length <= max) {
      current += ` ${sentence}`;
      continue;
    }
    out.push(current);
    current = sentence;
  }
  if (current) out.push(current);
  return out.filter((piece) => piece.trim().length > 0);
}

function cut(items) {
  const segments = [];
  const marks = [];
  for (const item of items) {
    if (item.kind === 'mark') {
      marks.push({ label: item.label, segment: segments.length });
      continue;
    }
    const text = item.text.trim();
    if (!text) continue;
    for (const piece of pack(text, MAX_SEGMENT)) segments.push(piece);
  }
  return { segments, marks };
}

export function characters(episode) {
  return episode.segments.reduce((sum, text) => sum + text.length, 0);
}

const label = (episode) => (episode.section ? `§${episode.section} ${episode.title}` : episode.title);

// A chapter too thin to stand alone joins the next one, and the title says so;
// it is still the prose as written, in the same order.
function join(first, second) {
  const offset = first.segments.length;
  return {
    section: second.section,
    title: `${label(first)} and ${label(second)}`,
    segments: [...first.segments, ...second.segments],
    marks: [
      ...first.marks,
      ...second.marks.map((mark) => ({ ...mark, segment: mark.segment + offset })),
    ],
  };
}

function mergeThin(episodes) {
  const out = [];
  let carry = null;
  for (const episode of episodes) {
    const current = carry ? join(carry, episode) : episode;
    carry = null;
    if (characters(current) < THIN_EPISODE) {
      carry = current;
      continue;
    }
    out.push(current);
  }
  if (carry) {
    if (out.length > 0) out[out.length - 1] = join(out[out.length - 1], carry);
    else out.push(carry);
  }
  return out;
}

export function parseDoc(markdown, doc) {
  const episodes = [];
  for (const section of readSections(markdown, doc)) {
    const { number, title } = splitNumber(section.title);
    if (/^contents$/i.test(title)) continue;

    const items = [];
    const heading = headingText(number, title);
    if (heading) items.push({ kind: 'text', text: heading });

    for (const block of section.blocks) {
      if (block.kind === 'mark') {
        const cue = block.text.replace(/\s+/g, ' ').trim();
        if (!cue) continue;
        items.push({ kind: 'mark', label: cue });
        items.push({ kind: 'text', text: `${toSpeech(cue)}.` });
        continue;
      }
      const spoken = toSpeech(block.text);
      if (spoken) items.push({ kind: 'text', text: spoken });
    }

    const { segments, marks } = cut(items);
    if (segments.length === 0) continue;
    episodes.push({ section: number, title, segments, marks });
  }

  return mergeThin(episodes).map((episode, index) => {
    const pad = String(index + 1).padStart(2, '0');
    const slug = slugify(episode.title) || 'episode';
    return {
      ...episode,
      id: `${doc.slug}/${pad}-${slug}`,
      file: `${doc.slug}/${pad}-${slug}.mp3`,
    };
  });
}

// Every collection, in listening order.
export function build() {
  return DOCS.map((doc) => ({
    id: doc.slug,
    title: doc.title,
    season: doc.season,
    episodes: parseDoc(readFileSync(docPath(doc), 'utf8'), doc),
  }));
}

export function flat(collections = build()) {
  const out = [];
  for (const collection of collections) {
    for (const episode of collection.episodes) out.push({ collection, episode });
  }
  return out;
}

export function findEpisode(id, collections = build()) {
  for (const entry of flat(collections)) {
    if (entry.episode.id === id) return entry;
  }
  throw new Error(`no episode ${id} — "node narration/plan.mjs --stats" lists them all`);
}
