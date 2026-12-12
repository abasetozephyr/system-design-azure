// The same state machine as licensing.LicenseEngine, in the browser, so the page
// can show the switch without a backend. Nothing here is a mock of the rules:
// the table, the window arithmetic and the guard are the Java's.

const HOUR = 3_600_000;
const LEASE = 24 * HOUR;
const GRACE = 72 * HOUR;
const TOLERANCE = 5 * 60_000;
const GHOST = 5 * 60_000;

const ORDER = { FREE: 0, READ: 1, FULL: 2 };
const NEEDS = { READ_BASIC: 'FREE', READ_EXTENDED: 'READ', WRITE: 'FULL' };

const KEYS = {
  read: { id: 'rd', label: 'RD-4Q7M-9XKT-2V8B', tier: 'READ', revoked: false },
  write: { id: 'wr', label: 'WR-7H2D-5NQP-8Z3F', tier: 'FULL', revoked: false },
  revoked: { id: 'rv', label: 'WR-9J4T-2MWX-6R5C', tier: 'FULL', revoked: true },
};

const state = {
  tier: 'FREE',
  keyId: null,
  keyLabel: null,
  issuedAt: null,
  leaseUntil: null,
  graceUntil: null,
  sequence: 0,
  serverRevoked: false,
  offline: false,
  wall: 0,
  floor: 0,
  tampered: false,
  terminal: 'UNLICENSED',
  reason: 'started with no key',
  log: [],
  writes: 0,
  draft: null,
};

const el = (id) => document.getElementById(id);

function now() {
  const wall = state.wall;
  if (wall + TOLERANCE < state.floor) {
    state.tampered = true;
    return state.floor;
  }
  state.tampered = false;
  state.floor = Math.max(state.floor, wall);
  return state.floor;
}

function stateAt(t) {
  if (state.keyId === null) return state.terminal;
  if (t <= state.leaseUntil) return 'ACTIVE';
  if (t <= state.graceUntil) return 'GRACE';
  return 'EXPIRED';
}

function effectiveTier(t) {
  const at = stateAt(t);
  if (at === 'ACTIVE') return state.tier;
  if (at === 'GRACE') return state.tier === 'FULL' ? 'READ' : state.tier;
  return 'FREE';
}

function allows(capability, t) {
  if (state.tampered) return false;
  return ORDER[effectiveTier(t)] >= ORDER[NEEDS[capability]];
}

function fmt(ms) {
  if (ms === null || ms === undefined) return '—';
  const total = Math.max(0, Math.round(ms / 60_000));
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  return `${hours} h ${String(minutes).padStart(2, '0')} m`;
}

function log(text, tone = '') {
  state.log.unshift({ at: now(), text, tone });
  state.log = state.log.slice(0, 40);
}

function render() {
  const t = now();
  const at = stateAt(t);
  const tier = effectiveTier(t);

  // header
  el('pillTier').textContent = tier;
  el('pillState').textContent = at.toLowerCase();
  el('tierPill').dataset.tier = tier;

  // snapshot
  el('snapTier').textContent = state.tier;
  el('snapEffective').textContent = tier;
  el('snapState').textContent = at;
  el('snapKey').textContent = state.keyLabel || 'no key';
  el('snapLease').textContent = state.leaseUntil === null ? '—' : fmt(state.leaseUntil);
  el('snapGrace').textContent = state.graceUntil === null ? '—' : fmt(state.graceUntil);
  el('snapSeq').textContent = state.sequence === 0 ? '—' : String(state.sequence);
  el('snapReason').textContent =
    (state.tampered ? 'the clock is behind · ' : '') + state.reason;
  el('snapClock').textContent = fmt(t) + (state.tampered ? ' · clock behind' : '');

  // the gate rows and the capability matrix
  document.querySelectorAll('.gate').forEach((row) => {
    const capability = row.dataset.gate;
    const ok = allows(capability, t);
    row.classList.toggle('allowed', ok);
    row.classList.toggle('refused', !ok);
    row.querySelector('.result').textContent = ok ? 'allowed' : 'refused';
  });
  document.querySelectorAll('#matrixBody tr').forEach((row) => {
    const ok = allows(row.dataset.row, t);
    row.classList.toggle('on', ok);
    row.classList.toggle('blocked', !ok);
  });

  // the state machine
  document.querySelectorAll('[data-state]').forEach((node) => {
    const active = node.dataset.state === at;
    node.querySelectorAll('rect').forEach((box) => box.classList.toggle('active', active));
  });
  document.querySelectorAll('.edge[data-from]').forEach((edge) => {
    edge.classList.toggle('lit', edge.dataset.to === at);
  });

  // the lease timeline
  const x = timelineX(t);
  ['tlNowLine'].forEach((id) => {
    el(id).setAttribute('x1', x);
    el(id).setAttribute('x2', x);
  });
  el('tlNowDot').setAttribute('cx', x);
  el('tlNowLabel').setAttribute('x', x);
  el('tlReadout').textContent = `${fmt(t)} · tier ${tier} · ${at.toLowerCase()}`;

  // the draft and the two write buttons
  const canWrite = allows('WRITE', t);
  el('commitWrite').disabled = state.draft === null;
  el('draftState').textContent = state.draft === null
    ? 'no draft prepared'
    : `draft ${state.draft.id} prepared under ${state.draft.label} — ${canWrite ? 'ready to commit' : 'will be refused at commit'}`;

  renderLog();
}

function timelineX(t) {
  if (state.issuedAt === null) return 200;
  const span = state.graceUntil - state.issuedAt;
  const x = 200 + ((t - state.issuedAt) / span) * 600;
  return Math.max(200, Math.min(800, x));
}

function renderLog() {
  const list = el('log');
  list.replaceChildren(...state.log.map((entry) => {
    const item = document.createElement('li');
    if (entry.tone) item.classList.add(entry.tone);
    const time = document.createElement('time');
    time.textContent = fmt(entry.at);
    const text = document.createElement('span');
    text.innerHTML = entry.text;
    item.append(time, text);
    return item;
  }));
}

function publishFree(terminal, reason) {
  state.tier = 'FREE';
  state.keyId = null;
  state.keyLabel = null;
  state.issuedAt = null;
  state.leaseUntil = null;
  state.graceUntil = null;
  state.terminal = terminal;
  state.serverRevoked = false;
  state.reason = reason;
}

function addKey(kind) {
  const key = KEYS[kind];
  const t = now();
  if (state.tampered) {
    log('<strong>FREE</strong> — the clock is behind; activation refused', 'bad');
    render();
    return;
  }
  if (state.offline) {
    log('could not reach the licence server: nothing changed', 'bad');
    render();
    return;
  }
  if (key.revoked) {
    publishFree('REVOKED', `the server refused ${key.label}: REVOKED`);
    log(`<strong>REVOKED</strong> — ${key.label} was revoked`, 'bad');
    render();
    return;
  }
  state.tier = key.tier;
  state.keyId = key.id;
  state.keyLabel = key.label;
  state.issuedAt = t;
  state.leaseUntil = t + LEASE;
  state.graceUntil = t + GRACE;
  state.sequence += 1;
  state.serverRevoked = false;
  state.reason = `activated ${key.label}`;
  log(`<strong>${key.tier}</strong> — ${key.label} is in force, sequence ${state.sequence}`, 'good');
  render();
}

function removeKey() {
  const had = state.keyId;
  publishFree('UNLICENSED', had === null ? 'there was no key' : 'the key was removed');
  state.draft = null;
  log(had === null
    ? 'there was no key to remove'
    : '<strong>FREE</strong> — the key was removed, in one assignment', had === null ? '' : 'bad');
  render();
}

function heartbeat() {
  const t = now();
  if (state.tampered) {
    publishFree('UNLICENSED', 'the system clock is behind against the last time seen');
    log('<strong>FREE</strong> — the clock is wrong; a key must be entered again', 'bad');
    render();
    return;
  }
  if (state.keyId === null) {
    log('no key in force: nothing to renew');
    render();
    return;
  }
  if (state.offline) {
    log('unreachable: the lease stands, and the clock will expire it', 'bad');
    render();
    return;
  }
  if (state.serverRevoked) {
    publishFree('REVOKED', 'the server revoked this key');
    log('<strong>REVOKED</strong> — the revocation arrived on the heartbeat', 'bad');
    render();
    return;
  }
  state.issuedAt = t;
  state.leaseUntil = t + LEASE;
  state.graceUntil = t + GRACE;
  state.sequence += 1;
  state.reason = 'renewed by a heartbeat';
  log(`<strong>${state.tier}</strong> — heartbeat renewed the lease, sequence ${state.sequence}`, 'good');
  render();
}

function revoke() {
  if (state.keyId === null) {
    log('no key in force: nothing to revoke');
    render();
    return;
  }
  state.serverRevoked = true;
  log(`${state.keyLabel} is revoked on the server; it drops at the next heartbeat`, 'bad');
  render();
}

function rollback() {
  state.wall -= GHOST;
  log('the wall clock moved back six minutes; the next check refuses', 'bad');
  render();
}

function advance(hours) {
  state.wall += hours * HOUR;
  log(`the clock advanced ${hours} h`);
  render();
}

function prepareWrite() {
  const t = now();
  if (!allows('WRITE', t)) {
    log('a write needs a full key; the draft was never prepared', 'bad');
    render();
    return;
  }
  state.draft = { id: `doc-${state.writes + 1}`, keyId: state.keyId, label: state.keyLabel, at: t };
  log(`<strong>WRITE</strong> — ${state.draft.id} prepared under ${state.keyLabel}`, 'good');
  render();
}

function commitWrite() {
  const t = now();
  const draft = state.draft;
  if (draft === null) {
    log('there is no draft to commit');
    render();
    return;
  }
  if (!allows('WRITE', t) || draft.keyId !== state.keyId) {
    log(`<strong>refused</strong> — ${draft.id} was prepared under another licence; the draft is kept`, 'bad');
    render();
    return;
  }
  state.writes += 1;
  state.draft = null;
  log(`<strong>${draft.id}</strong> was written under ${draft.label}`, 'good');
  render();
}

function reset() {
  state.tier = 'FREE';
  state.keyId = null;
  state.keyLabel = null;
  state.issuedAt = null;
  state.leaseUntil = null;
  state.graceUntil = null;
  state.sequence = 0;
  state.serverRevoked = false;
  state.offline = false;
  state.wall = 0;
  state.floor = 0;
  state.tampered = false;
  state.terminal = 'UNLICENSED';
  state.reason = 'started with no key';
  state.log = [];
  state.writes = 0;
  state.draft = null;
  el('toggleNet').textContent = 'Network: up';
  el('toggleNet').setAttribute('aria-pressed', 'false');
  log('started with no key');
  render();
}

// --- the sequence players ---------------------------------------------------

function sequence(name, steps) {
  let index = 0;
  let timer = null;
  const list = el(`seq${name}Steps`);
  const count = el(`seq${name}Count`);
  const play = el(`seq${name}Play`);
  const groups = [...document.querySelectorAll(`[data-seq="${name}"]`)];

  steps.forEach((text, i) => {
    const item = document.createElement('li');
    const number = document.createElement('b');
    number.textContent = String(i + 1);
    item.append(number, document.createTextNode(text));
    list.append(item);
  });
  const items = [...list.children];

  function show(next) {
    index = Math.max(0, Math.min(steps.length - 1, next));
    count.textContent = `${index + 1} / ${steps.length}`;
    items.forEach((item, i) => item.classList.toggle('active', i === index));
    groups.forEach((group) => {
      const lit = Number(group.dataset.step) === index + 1;
      group.querySelectorAll('.msg').forEach((node) => node.classList.toggle('lit', lit));
      group.querySelectorAll('.msg-label').forEach((node) => node.classList.toggle('lit', lit));
    });
  }

  function stop() {
    if (timer) window.clearInterval(timer);
    timer = null;
    play.textContent = 'Play';
    play.setAttribute('aria-pressed', 'false');
  }

  el(`seq${name}Prev`).addEventListener('click', () => {
    stop();
    show(index - 1);
  });
  el(`seq${name}Next`).addEventListener('click', () => {
    stop();
    show(index + 1);
  });
  play.addEventListener('click', () => {
    if (timer) {
      stop();
      return;
    }
    if (index >= steps.length - 1) show(0);
    play.textContent = 'Pause';
    play.setAttribute('aria-pressed', 'true');
    timer = window.setInterval(() => {
      if (index >= steps.length - 1) {
        stop();
        return;
      }
      show(index + 1);
    }, 1700);
  });

  show(0);
}

sequence('1', [
  'You type the key. The engine parses it and keeps only the fingerprint and a mask.',
  'The shape is checked locally, so a typo costs no round trip and no rate-limit budget.',
  'The engine asks the licence server, sending the key and nothing else. It cannot ask for a tier.',
  'The server looks the fingerprint up, checks revocation and the key\'s own expiry, and signs the lease.',
  'The signed lease returns with a tier, a window, a sequence and the revoked set.',
  'The engine verifies the signature against its pinned key and rejects an older sequence as a replay.',
  'The snapshot is published in one assignment; the next gated call already reads the new tier.',
]);

sequence('2', [
  'You remove the key, or a heartbeat answers 403 REVOKED.',
  'The engine publishes the free tier in one atomic assignment, before it tells anyone.',
  'The stored lease is cleared, so a restart cannot resurrect it from disk.',
  'The heartbeat and the two expiry checks are cancelled on the scheduler.',
  'The seat is released on the server in the background; the copy is already free.',
  'The next gated call is refused, and the exception says what was needed and what was in force.',
]);

// --- controls --------------------------------------------------------------

el('addRead').addEventListener('click', () => addKey('read'));
el('addWrite').addEventListener('click', () => addKey('write'));
el('addRevoked').addEventListener('click', () => addKey('revoked'));
el('removeKey').addEventListener('click', removeKey);
el('beat').addEventListener('click', heartbeat);
el('leaseBeat').addEventListener('click', heartbeat);
el('revoke').addEventListener('click', revoke);
el('rollback').addEventListener('click', rollback);
el('prepareWrite').addEventListener('click', prepareWrite);
el('commitWrite').addEventListener('click', commitWrite);
el('resetDemo').addEventListener('click', reset);
el('toggleNet').addEventListener('click', () => {
  state.offline = !state.offline;
  el('toggleNet').textContent = state.offline ? 'Network: down' : 'Network: up';
  el('toggleNet').setAttribute('aria-pressed', String(state.offline));
  log(state.offline ? 'the network is down' : 'the network is back', state.offline ? 'bad' : 'good');
  render();
});
document.querySelectorAll('[data-advance]').forEach((button) => {
  button.addEventListener('click', () => advance(Number(button.dataset.advance)));
});

log('started with no key');
render();
