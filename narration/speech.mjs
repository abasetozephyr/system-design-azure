// Markdown-free text to something worth hearing: no symbols read out loud, units
// spelled, and the few terms a speech engine gets wrong replaced from the
// glossary. Pure functions only, so segment.test.mjs can pin every rule.
import { createHash } from 'node:crypto';

// The cheapest standard voice spells an acronym it does not recognise letter by
// letter only when it looks like one, so these are the ones it mangles or reads
// as a word. Every line is one edit, and a fix is a rerun of what it touched.
const GLOSSARY = [
  [/\bGCRA\b/g, 'G C R A'],
  [/\bCRDTs\b/g, 'C R D Ts'],
  [/\bCRDT\b/g, 'C R D T'],
  [/\bSKUs\b/g, 'S K U s'],
  [/\bSKU\b/g, 'S K U'],
  [/\bWAF\b/g, 'waff'],
  [/\bTTLs\b/g, 'T T Ls'],
  [/\bTTL\b/g, 'T T L'],
  [/\bIOPS\b/g, 'eye ops'],
  [/\bRTO\b/g, 'R T O'],
  [/\bRPO\b/g, 'R P O'],
  [/\bKEDA\b/g, 'Kedda'],
  [/\bAAD\b/g, 'A A D'],
  [/\bHMAC\b/g, 'H M A C'],
  [/\bPSP\b/g, 'P S P'],
  [/\bDDL\b/g, 'D D L'],
  [/\bAPIs\b/g, 'A P Is'],
  [/\bAPI\b/g, 'A P I'],
  [/\bHTTPS\b/g, 'H T T P S'],
  [/\bHTTP\b/g, 'H T T P'],
  [/\bJSON\b/g, 'J S O N'],
  [/\bSQL\b/g, 'S Q L'],
  [/\bUUID\b/g, 'U U I D'],
  [/\bDAU\b/g, 'D A U'],
  [/\bSLOs\b/g, 'S L Os'],
  [/\bSLO\b/g, 'S L O'],
  [/\bSLIs\b/g, 'S L Is'],
  [/\bSLI\b/g, 'S L I'],
  [/\bp95\b/g, 'P 95'],
  [/\bp99\b/g, 'P 99'],
  [/\bms\b/g, 'milliseconds'],
  [/\be\.g\./g, 'for example'],
  [/\bi\.e\./g, 'that is'],
  [/\bvs\b\.?/g, 'versus'],
];

// A number and its unit, spoken: "40k decisions/s" is not "forty kay".
const UNITS = [
  [/(\d[\d,.]*)\s*(?:req|requests)\s*\/\s*s\b/gi, '$1 requests per second'],
  [/(\d[\d,.]*)\s*\/\s*s\b/g, '$1 per second'],
  [/(\d[\d,.]*)\s*ms\b/g, '$1 milliseconds'],
  [/(\d[\d,.]*)\s*k\b/g, '$1 thousand'],
  [/(\d[\d,.]*)\s*K\b/g, '$1 thousand'],
  [/(\d[\d,.]*)\s*M\b/g, '$1 million'],
  [/(\d[\d,.]*)\s*%/g, '$1 percent'],
  [/(\d+(?:\.\d+)?)\s*x\b/g, '$1 times'],
  [/(\d[\d,.]*)\s*(?:s|sec)\b/g, '$1 seconds'],
];

const RANGES = [
  [/(\d)\s*[\u2013\u2014]\s*(\d)/g, '$1 to $2'],
];

const SYMBOLS = [
  [/\u2192/g, ' to '],
  [/\u2190/g, ' from '],
  [/\u2264|<=/g, ' at most '],
  [/\u2265|>=/g, ' at least '],
  [/\u2248|\u007e/g, ' about '],
  [/\u00b1/g, ' plus or minus '],
  [/§\s*/g, 'section '],
  [/\u2013|\u2014/g, ', '],
  [/&/g, ' and '],
  [/%/g, ' percent '],
  [/=/g, ' equals '],
  [/[#](?=\d)/g, 'number '],
  [/(\w)\/(\w)/g, '$1 or $2'],
  [/•/g, ' '],
];

const apply = (text, rules) =>
  rules.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);

// Everything that is markup rather than speech: images, link targets, code ticks,
// HTML, footnote marks, bare URLs, emoji, emphasis and underscores in names.
export function stripInline(markdown) {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
    .replace(/\[\^[^\]]*\]/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\bwww\.\S+/g, '')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '')
    .replace(/\*\*|__/g, '')
    .replace(/\*/g, '')
    .replace(/_/g, ' ')
    .replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/(^|\n)\s*(?:[-+]|\d+\.)\s+/g, '$1')
    .replace(/[|]/g, ' ');
}

function tidy(text) {
  return text
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .trim();
}

// The whole pipeline, in the order that keeps the glossary and the units from
// eating each other's results.
export function toSpeech(markdown) {
  let text = stripInline(markdown ?? '');
  text = apply(text, GLOSSARY);
  text = apply(text, UNITS);
  text = apply(text, RANGES);
  text = apply(text, SYMBOLS);
  return tidy(text);
}

// A segment's cache key: the same words, voice and model are the same audio, so a
// rerun speaks only what changed.
export function segmentKey(text, { model, voice, speed = 1 }) {
  return createHash('sha256').update(`${model}|${voice}|${speed}|${text}`).digest('hex').slice(0, 32);
}

// Fifteen characters a second is the measured rate of the default voice at 1x.
export const CHARS_PER_SECOND = 15;
