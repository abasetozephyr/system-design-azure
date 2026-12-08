# Spoken version of the design docs — implementation plan

Turn the repository's written designs into audio you can listen to while travelling: real MP3
episodes, generated once by a GitHub Actions workflow with `tts-1`, served from the existing
preview as a player page at `/listen/` and as a podcast feed at `/feed.xml`.

Decisions taken while planning: **verbatim prose** (no rewrite pass, code and tables dropped),
**every markdown file**, **both** a player page and a podcast feed, **cheapest standard voice**
(`tts-1`).

## 1. What is there today, and the constraints that shape this

- The markdown files are dense with tables, code and diagram captions: two long system
  designs, a deployment design, a second design that is a drop's inventory, and the READMEs
  of the labs and the kits.
- The preview builds from the repository root: `index.html` is the rate-limiter lab (Vite + React,
  `base: './'`, output `dist/`). Anything published has to go through that build.
- There is no `public/` folder yet. Vite copies one to `dist/` as is, which is how plain HTML, JS
  and MP3s get published without a build step.
- The repository is public, so Actions minutes are free and the audio can be committed to git
  without a hosting bill.
- There is no server app here and this plan adds none: a top-level `Dockerfile` would stop the
  static site being served and put the lab behind a container, for no gain here.
- The phone has no shell, so generation has to happen in Actions; the phone only plays and
  downloads.

## 2. The audio, as designed

**Episodes.** Each `##` section is one episode; each file is a collection (a podcast season, 1–8).
A `###` subsection is spoken as a cue ("8.1. Key space") and, later, becomes a seek point.

| Collection | File | Episodes |
| --- | --- | --- |
| 1 Overview | `README.md` | 1 (`Contents` dropped, the rest merged) |
| 2 Leaderboard | `realtime-gaming-leaderboard/system-design.md` | 18 (§1–§19, no `Contents`) |
| 3 Leaderboard flow | `realtime-gaming-leaderboard/README.md` | 3 |
| 4 Rate limiter | `rate-limiter/system-design.md` | 18 |
| 5 Deployment | `rate-limiter/azure-deployment-design.md` | counted by the plan job |
| 6 Rate limiter kit | `rate-limiter/README.md` | 4 |
| 7 Simulator | `rate-limiter/simulator/README.md` | 6 |
| 8 Counter lab | `distributed-counter-lab/README.md` | 7 |
| 9 Flash-sale inventory | `flash-sale-inventory/system-design.md` | counted by the plan job |
| 10 Flash-sale kit | `flash-sale-inventory/README.md` | counted by the plan job |

Roughly 70–80 episodes, and ~5–6 hours of speech once tables and code are removed.

**What is spoken, verbatim.**

- Prose paragraphs, list items and block quotes, as written.
- Headings, spoken as "Section 8. The state layer." and "8.2. Cell layout and memory."
- Dropped entirely: fenced code, tables (every row), inline HTML, mermaid, the `Contents`
  chapters (a list of links), frontmatter, horizontal rules.
- A chapter with under 250 characters of prose is merged into the next one, so there are no
  20-second episodes, and the episode title names both ("§2 Requirements and §3 Estimation").

**How it sounds.** `tts-1`, voice `onyx` by default, `mp3`, speed 1.0. Verbatim, so nothing is
paraphrased; the work is in not reading the unreadable:

- inline markdown stripped (`**`, `_`, backticks), links become their label, bare URLs and emoji
  dropped, `→` becomes "to" ("WAF to gateway to limiter").
- units and symbols spelled for speech: `80 ms` → "80 milliseconds", `40k` → "40 thousand",
  `p95` → "P 95", `≤` → "at most", `≥` → "at least", `×` → "times", `~` → "about", `§` → "section",
  `→` → "to", `/` in a path spoken as "slash".
- a small editable glossary, applied before TTS: GCRA, CRDT, SKU, WAF, TTL, IOPS, RTO/RPO, KEDA,
  AAD, Event Hubs, Postgres, Redis, Bicep, idempotent, DDL, p99, req/s. Every entry is one line,
  and fixing a mispronounced word is one line plus a re-run of the affected segments.

**Segments.** Each episode is cut into segments of at most 1,000 characters, split on sentence
boundaries, then on paragraph boundaries, never inside code (code is already gone). TTS accepts up
to 4,096 characters per call; short segments keep retries cheap and let the cache work at a fine
grain.

**Cache.** Each segment's key is a hash of (spoken text + model + voice + speed). A segment whose
key matches the cache is copied, not re-spoken, so re-runs after editing one paragraph cost one
paragraph.

## 3. The pipeline (`narration/`, plain Node 20+, no dependencies)

| File | What it does |
| --- | --- |
| `narration/docs.mjs` | The document list: path, collection number, slug, title. Adding a doc is one entry. Read by everything else. |
| `narration/speech.mjs` | Markdown-free text to speakable text: inline markup, links, URLs, the symbol and unit expansion, the glossary, `→`, whitespace. Exported pure functions, so they are testable. |
| `narration/chapters.mjs` | A file to a collection: frontmatter, `Contents`, code fences, tables and HTML removed; `##` makes episodes, `###` makes cues; thin chapters merged; segments cut with their character count and hash. Exported pure functions. |
| `narration/segment.test.mjs` | `node --test`: no fence, table pipe, backtick or URL survives into speech; headings are spoken; a thin chapter is merged; segments stay under the cap and end on a sentence end; the glossary applies. Runs in the plan job, before any key is needed. |
| `narration/plan.mjs` | Builds `narration/manifest.json`, prints the per-file table (episodes, segments, characters, minutes, estimated cost) to the run log. `--stats` never calls the API, so the whole estimate needs no key. |
| `narration/speak.mjs` | One episode: for each segment, a cache hit copies, a miss calls `POST /v1/audio/speech` (model, voice, input, `response_format: mp3`) with retries and backoff on 429/5xx, then writes `narration/.cache/<hash>.mp3`. |
| `narration/assemble.mjs` | `ffmpeg` concat per episode (`-c:a copy`, re-encode fallback), `ffprobe` durations, section start offsets, writes `public/audio/**`, `public/audio/manifest.json` and `public/feed.xml`. |

The manifest the site reads, published at `public/audio/manifest.json`; `file` is
relative to the manifest itself, which is how the page and the feed resolve it:

```json
{
  "generated": "2026-12-08T00:00:00Z",
  "model": "tts-1", "voice": "onyx",
  "collections": [
    { "id": "rate-limiter", "title": "Rate limiter", "season": 4,
      "episodes": [
        { "id": "rate-limiter/08-the-state-layer",
          "title": "The state layer", "section": "8",
          "file": "rate-limiter/08-the-state-layer.mp3",
          "bytes": 8123456, "seconds": 987.4,
          "marks": [ { "label": "8.1 Key space", "at": 12.0 } ] } ] } ] }
```

## 4. The workflow (`.github/workflows/narration.yml`)

`workflow_dispatch` only, with `concurrency` set so two runs cannot clobber each other, and
`permissions: contents: write` for the commit step.

Inputs: `voice` (default `onyx`), `docs` (`all` or one collection), `force` (`true` ignores the
cache), `site` (the absolute base for the feed, default the preview origin).

| Job | What it does | Time |
| --- | --- | --- |
| `plan` | checkout, `actions/setup-node@v4` (22), `node --test narration/`, `node narration/plan.mjs --stats`, uploads the manifest, exposes the episode list as a matrix (`max-parallel: 8`, `fail-fast: false`). No secret used. | ~1 min |
| `narrate` | one shard per episode: `actions/cache` on `narration/.cache`, `node narration/speak.mjs --episode …`, uploads `audio-<id>`. | ~1–3 min each |
| `assemble` | downloads `audio-*` (`merge-multiple: true`), `node narration/assemble.mjs --site …`, commits `public/` as `github-actions[bot]` with a message that names the episode count and total minutes, and pushes. | ~2 min |

The first full run takes ~30–45 min; a stopped run resumes from the cache. Editing one paragraph
re-speaks one segment.

Cost: `tts-1` is ~$15 per million characters, the surviving prose is ~200–300k characters, so
about **$3–5** for the whole set. Size: ~1 MB per minute, so a few tens of MB, committed under
`public/audio/`.

## 5. The player page (`public/listen/`)

Plain files, no build step: `index.html`, `listen.js`, `listen.css`, published as `/listen/` from
the repository root build (`base: './'` keeps it path-agnostic; audio is fetched relative, from
`../audio/…`).

- Eight collections, each with its episodes, durations and section ranges; a `Continue` bar that
  resumes the last episode and position (`localStorage`, one key per episode).
- Play/pause, ±15 s, 0.75–2× speed, previous/next episode, auto-advance through an episode and a
  collection.
- Section seek points from the manifest, listed under the player ("8.2 Cell layout and memory") and
  clickable.
- `navigator.mediaSession` metadata (episode, collection, artwork) and handlers for play, pause,
  seekbackward/forward, previoustrack/nexttrack, so the lock screen and Control Center work.
- A download link per episode (an `<a download>` that saves into Files for offline), and the feed
  link.
- An empty state until the first run: "No episodes yet — run the Narration workflow."

## 6. The feed (`public/feed.xml`)

RSS 2.0 with the iTunes namespace, generated by `assemble.mjs`: one channel (the repository's
description), one item per episode, containing `itunes:season` (collection) and `itunes:episode`
(order), `guid` = episode id (`isPermaLink="false"`), `enclosure` = absolute MP3 URL, byte length
and `itunes:duration`, `pubDate` ascending with the reading order, a short description naming the
sections, `itunes:explicit` false, category Technology. The base URL comes from `--site`, default
`https://system-design-azure-tkq3--preview.freemilk.app`.

## 7. Entry points and housekeeping

- `rate-limiter/simulator/src/App.tsx`: a `Listen` link in `.row-actions` (`href="./listen/"`), with
  one matching rule in `rate-limiter/simulator/src/styles.css`; it sits in the lab's header, which is
  the preview's home, so the audio is one tap away.
- `README.md`: a short "Listen" section above "The labs" — the player link, the feed link, and one
  line on how it is generated.
- `narration/README.md`: the pipeline, the manifest, the voice/model/glossary, the cache, the cost,
  how to add a document and how to re-render one.
- `.gitignore`: `narration/.cache/` (the cache is rebuilt, never committed).

## 8. How we check it works

1. The `plan` job's log: the tests pass and the printed table gives episodes, characters, minutes
   and cost before anything is spent — read with `github_checks`, and the numbers go into this
   plan's review.
2. `publish_preview` after the page and links land: the build stays green and `/listen/` shows the
   empty state (no audio yet) rather than a broken page.
3. After the run: the assemble log (durations, total size, seek points add up), then a pull and a
   publish; one episode played from the page; the feed added to a podcast app.
4. A wrong word or an awkward silence is a glossary or segment-size change and a re-run, which
   re-speaks only the affected segments.

## 9. Assumptions and risks

- Verbatim, as chosen: §2, §3 and §8 of the design docs are mostly tables, so those episodes are
  thin and lean on the merged neighbour; if that reads badly the fix is one option away (a rewrite
  pass with an LLM before TTS) but it changes the cost and the content.
- The preview's host is `system-design-azure-tkq3--preview.freemilk.app`; if it ever changes, the
  run's `site` input sets the feed's base and nothing else needs touching.
- Adding a feed URL by hand is not offered by Apple Podcasts on iOS (it is on a Mac); on the phone
  the reliable offline route is the page's download links into Files, or Overcast / Pocket Casts.
  Worth confirming on the first episode that playback from the page continues with the screen off in
  Safari (Media Session is set up for it, but only the device can confirm it).
- Changing the voice or model re-renders every segment, so the cost is paid again; the cache is
  keyed by voice and model for exactly that reason.
- One narrator, English; no transcript in the page, no per-word highlighting.
- The MP3s are committed: the repository grows by a few tens of MB, and a pull on the phone
  downloads them once. Actions stays free because the repository is public.

## 10. Order of work

1. `narration/` modules and the test, then a `plan --stats` run to replace the estimates in §2 with
   measured numbers.
2. `public/listen/` against a hand-made manifest entry, and the `Listen` link.
3. The workflow; the first full run; the commit it makes.
4. `README.md`, `narration/README.md`, display in a podcast app.

## 11. The one manual step

Create a key at https://platform.openai.com/api-keys and add it as the repository secret
`OPENAI_API_KEY` at
https://github.com/abasetozephyr/system-design-azure/settings/secrets/actions, then run **narration**
from the Actions tab. Only you can do this; the key never reaches a file or this chat.
