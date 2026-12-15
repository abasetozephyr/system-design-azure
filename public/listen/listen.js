// The player for the narrated docs. No build step: narration/assemble.mjs writes
// the manifest next to the audio, and this page reads both from the same site.
const manifestUrl = new URL('../audio/manifest.json', location.href);
const feedUrl = new URL('../feed.xml', location.href);

const $ = (id) => document.getElementById(id);
const audio = $('audio');
const seek = $('seek');

const state = { collections: [], flat: [], index: 0, speed: 1, savedAt: 0 };

const LAST = 'listen:v1:last';
const SPEED = 'listen:v1:speed';
const atKey = (id) => `listen:v1:at:${id}`;

const read = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // a private tab has no storage; the episode still plays from the start
  }
};

function clock(seconds) {
  const whole = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = whole % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
    : `${minutes}:${String(rest).padStart(2, '0')}`;
}

const total = () => {
  if (Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration;
  return Number(seek.max) || 0;
};

boot();

async function boot() {
  bindTransport();
  bindMediaSession();
  restoreSpeed();
  const feed = $('feed');
  if (feed) feed.href = feedUrl.href;

  let manifest;
  try {
    const response = await fetch(manifestUrl, { cache: 'no-cache' });
    if (!response.ok) throw new Error(`manifest ${response.status}`);
    manifest = await response.json();
  } catch {
    document.getElementById('status').hidden = true;
    document.getElementById('empty').hidden = false;
    return;
  }

  state.collections = Array.isArray(manifest.collections) ? manifest.collections : [];
  state.flat = state.collections.flatMap((collection) =>
    collection.episodes.map((episode) => ({ collection, episode })),
  );

  if (state.flat.length === 0) {
    $('status').hidden = true;
    $('empty').hidden = false;
    return;
  }

  $('status').hidden = true;
  $('player').hidden = false;
  renderLibrary();

  const last = read(LAST);
  const index = state.flat.findIndex((entry) => entry.episode.id === last);
  load(index >= 0 ? index : 0, false);
  showContinue();
}

function bindTransport() {
  $('play').addEventListener('click', toggle);
  $('back').addEventListener('click', () => seekBy(-15));
  $('forward').addEventListener('click', () => seekBy(15));
  $('prev').addEventListener('click', () => load(state.index - 1, true));
  $('next').addEventListener('click', () => load(state.index + 1, true));

  seek.addEventListener('input', () => {
    audio.currentTime = Number(seek.value);
    paint();
  });

  $('speed').addEventListener('change', () => {
    state.speed = Number($('speed').value) || 1;
    audio.playbackRate = state.speed;
    write(SPEED, String(state.speed));
    paint();
  });

  audio.addEventListener('play', () => {
    paintButton(true);
    setPlaybackState('playing');
  });
  audio.addEventListener('pause', () => {
    paintButton(false);
    save();
    setPlaybackState('paused');
  });
  audio.addEventListener('timeupdate', () => {
    paint();
    saveThrottled();
  });
  audio.addEventListener('loadedmetadata', paint);
  audio.addEventListener('ended', () => {
    save(0);
    const next = state.index + 1;
    if (next < state.flat.length) load(next, true);
    else paintButton(false);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') save();
  });
}

function restoreSpeed() {
  const stored = Number(read(SPEED) ?? '1');
  state.speed = Number.isFinite(stored) && stored > 0 ? stored : 1;
  $('speed').value = String(state.speed);
  audio.playbackRate = state.speed;
}

function showContinue() {
  const bar = $('continue');
  const last = read(LAST);
  const index = state.flat.findIndex((entry) => entry.episode.id === last);
  const at = Number(read(atKey(last ?? '')) ?? '0');

  if (index < 0 || !(at > 5)) {
    bar.hidden = true;
    return;
  }

  bar.hidden = false;
  bar.textContent = `Continue · ${state.flat[index].episode.title} · ${clock(at)}`;
  bar.addEventListener('click', () => {
    bar.hidden = true;
    load(index, true);
  });
}

function load(index, play) {
  if (index < 0 || index >= state.flat.length) return;
  state.index = index;
  const { collection, episode } = state.flat[index];

  audio.src = new URL(episode.file, manifestUrl).href;
  audio.playbackRate = state.speed;

  $('playerCollection').textContent = `${collection.title} · season ${collection.season}`;
  $('playerTitle').textContent = episode.title;
  $('position').textContent = '0:00';
  $('duration').textContent = clock(episode.seconds);
  seek.max = String(episode.seconds || 1);
  seek.value = '0';

  const download = $('download');
  download.href = audio.src;
  download.setAttribute('download', episode.file.split('/').pop() ?? 'episode.mp3');

  renderMarks(episode);
  setMedia(collection, episode);
  paintButton(play);
  markLibrary();
  write(LAST, episode.id);

  const at = Number(read(atKey(episode.id)) ?? '0');
  audio.addEventListener(
    'loadedmetadata',
    () => {
      if (at > 0 && at < total() - 1) audio.currentTime = at;
      paint();
    },
    { once: true },
  );

  if (play) playAudio();
}

function toggle() {
  if (audio.paused) playAudio();
  else audio.pause();
}

async function playAudio() {
  try {
    await audio.play();
  } catch {
    paintButton(false);
  }
}

function seekBy(delta) {
  const length = total();
  if (!(length > 0)) return;
  audio.currentTime = Math.max(0, Math.min(length - 0.25, audio.currentTime + delta));
  paint();
}

function paint() {
  const length = total();
  seek.max = String(length || 1);
  seek.value = String(Math.min(audio.currentTime, length || 1));
  $('position').textContent = clock(audio.currentTime);
  $('duration').textContent = clock(length);
  highlightMarks(audio.currentTime);
  setPosition(length, audio.currentTime);
}

function paintButton(playing) {
  $('play').textContent = playing ? 'Pause' : 'Play';
  $('play').classList.toggle('on', playing);
}

function save(reset) {
  const entry = state.flat[state.index];
  if (!entry) return;
  const at = typeof reset === 'number' ? reset : audio.currentTime;
  write(atKey(entry.episode.id), String(at));
}

function saveThrottled() {
  const now = Date.now();
  if (now - state.savedAt < 2000) return;
  state.savedAt = now;
  save();
}

function renderMarks(episode) {
  const list = $('marks');
  const marks = Array.isArray(episode.marks) ? episode.marks : [];
  list.replaceChildren();

  for (const mark of marks) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = mark.label;
    button.dataset.at = String(mark.at);
    button.addEventListener('click', () => {
      audio.currentTime = Math.max(0, Number(mark.at));
      paint();
    });
    item.append(button);
    list.append(item);
  }

  list.hidden = marks.length === 0;
}

function highlightMarks(time) {
  const buttons = [...$('marks').querySelectorAll('button')];
  let active = -1;
  for (const [index, button] of buttons.entries()) {
    if (Number(button.dataset.at) <= time + 0.5) active = index;
  }
  for (const [index, button] of buttons.entries()) {
    button.classList.toggle('on', index === active);
  }
}

function renderLibrary() {
  const library = $('library');
  library.replaceChildren();
  let offset = 0;

  for (const collection of state.collections) {
    const section = document.createElement('section');
    section.className = 'collection';

    const title = document.createElement('h2');
    title.textContent = `Season ${collection.season} · ${collection.title}`;
    section.append(title);

    const list = document.createElement('ol');
    list.className = 'episodes';

    for (const episode of collection.episodes) {
      const index = offset;
      offset += 1;

      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'episode';
      button.dataset.index = String(index);
      button.classList.toggle('on', index === state.index);

      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = episode.title;

      const length = document.createElement('span');
      length.className = 'length';
      length.textContent = clock(episode.seconds);

      button.append(name, length);
      button.addEventListener('click', () => load(index, true));
      item.append(button);
      list.append(item);
    }

    section.append(list);
    library.append(section);
  }
}

function markLibrary() {
  for (const button of $('library').querySelectorAll('button.episode')) {
    button.classList.toggle('on', Number(button.dataset.index) === state.index);
  }
}

function setMedia(collection, episode) {
  if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: episode.title,
    artist: collection.title,
    album: 'System design, read aloud',
  });
}

function bindMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const session = navigator.mediaSession;

  const handlers = {
    play: () => playAudio(),
    pause: () => audio.pause(),
    seekbackward: () => seekBy(-15),
    seekforward: () => seekBy(15),
    previoustrack: () => load(state.index - 1, true),
    nexttrack: () => load(state.index + 1, true),
  };

  for (const [action, handler] of Object.entries(handlers)) {
    try {
      session.setActionHandler(action, handler);
    } catch {
      // the device does not offer this control on its lock screen
    }
  }
}

function setPlaybackState(value) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.playbackState = value;
}

function setPosition(length, position) {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  if (!(length > 0) || !Number.isFinite(length)) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: length,
      playbackRate: state.speed,
      position: Math.max(0, Math.min(position, length)),
    });
  } catch {
    // a position outside the episode is not worth a broken lock screen
  }
}
