# Narration — the design docs, read aloud

Turns the eight markdown files in this repository into MP3 episodes, so the
designs can be listened to while travelling. One episode per `##` chapter, one
collection (a podcast season) per file, the prose exactly as written: fenced code
and tables are dropped, a chapter with almost no prose joins its neighbour.

Everything is generated once by [the workflow](../.github/workflows/narration.yml)
and committed under [`public/audio/`](../public/audio), so listening costs nothing
and a clone has the audio.

## Listening

- **Player page**: `/listen/` in the site — chapters by season, section seek
  points, speed, resume, lock-screen controls, and a download link per episode for
  offline in Files.
- **Podcast feed**: `/feed.xml` — add it to a podcast app that accepts a feed
  URL (Overcast, Pocket Casts, Apple Podcasts on a Mac) for offline downloads and
  speed control.
- **Action in the lab**: the rate-limiter lab's header links to the page.

## Run it

1. Create a key at https://platform.openai.com/api-keys.
2. Add it as the repository secret `OPENAI_API_KEY` at
   https://github.com/abasetozephyr/system-design-azure/settings/secrets/actions.
3. Actions → **narration** → **Run workflow**.

The `plan` job runs `node --test narration/`, then prints what the run would
speak — episodes, segments, characters, length and cost — before a segment is
paid for. It needs no key.

| Job | What it does |
| --- | --- |
| plan | the tests, the estimate, and the matrix of episodes to speak |
| narrate | one shard per episode: calls `POST /v1/audio/speech` per segment |
| assemble | `ffmpeg` concat, durations, the manifest, the feed, and the commit |

A first full run takes about half an hour; the cache holds every segment, so a
rerun after editing one paragraph speaks one paragraph. `force: true` speaks
everything again; changing the voice does the same, since the cache is keyed by
voice and model.

## The scripts

| File | What it does |
| --- | --- |
| `docs.mjs` | the document list: add a document here, in listening order |
| `chapters.mjs` | markdown to episodes and segments; drops code, tables and the `Contents` chapter; merges thin chapters |
| `speech.mjs` | spoken text: strips markup, spells units, and the `GLOSSARY` of acronyms the voice gets wrong |
| `plan.mjs` | counts and manifest, no API call |
| `speak.mjs` | one episode, a segment at a time, cached |
| `assemble.mjs` | one MP3 per episode, `public/audio/manifest.json`, `public/feed.xml` |
| `segment.test.mjs` | `node --test`, no key needed |

`node narration/plan.mjs --stats` alone prints the estimate:

```
model tts-1, voice onyx

collection                  episodes  segments  characters   length       cost
rate-limiter                      18       412      98,000   1 h 48 min     $1.47
```

## Cost and size

`tts-1` is about $15 per million characters, and the prose that survives the
drop is a few hundred thousand characters: a run costs a few dollars. The audio
is roughly a megabyte per minute, a few tens of megabytes in the repository.

## Fixing a word

A mispronounced acronym is one line in the `GLOSSARY` of `speech.mjs`; a segment
that ends oddly is `MAX_SEGMENT` in `chapters.mjs`. Either way the rerun speaks
only the segments whose text changed.
