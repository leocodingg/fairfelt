// Fairfelt client. No framework, no build step: the server sends the whole table state on
// every change and this file draws it. Text from other people (names, chat) is only ever
// inserted as text nodes, never as HTML.

import { HandProof, auditSeed } from '/shared/verify.js';
import { chi2Uniform } from '/shared/stats.js';
import { equity } from '/shared/equity.js';
import { cardIndex } from '/shared/cards.js';

// ------------------------------------------------------------------ helpers

const $ = (s, r = document) => r.querySelector(s);
const PROPS = new Set(['value', 'checked', 'disabled', 'selected', 'hidden']);
function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  if (attrs) for (const k in attrs) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (PROPS.has(k)) e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(3)) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
}
const LS = {
  get(k, d) { try { const v = localStorage.getItem('ff.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ff.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem('ff.' + k); } catch { /* private mode */ } },
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
/** A labelled form control. The label is tied to the control by id, so it reads cleanly to screen readers. */
const field = (label, input, id, hint) => { input.id = id; return el('div', { class: 'field' }, el('label', { for: id }, label), input, hint ? el('small', {}, hint) : null); };
const SUIT = { s: '♠\uFE0E', h: '♥\uFE0E', d: '♦\uFE0E', c: '♣\uFE0E' };

const App = {
  cfg: null,
  token: LS.get('token', null),
  prefs: { four: true, sound: true, bb: false, keys: true, ...LS.get('prefs', {}) },
  st: null, ws: null, tid: null, feed: [],
  proof: null, records: new Map(), tally: { hands: 0, cards: 0, bad: 0, mine: 0 }, audit: null,
  dt: 0, pre: null, raiseTo: 0, modalKind: null, after: null, retry: 0,
};
const T = { seats: [], N: 0, rot: -1, handNo: 0, sigA: '', sigC: '', sigR: '', boards: [], shown: {}, eqKey: '', eq: null };

function toast(msg, kind) {
  const t = el('div', { class: 'toast' + (kind ? ' ' + kind : '') }, msg);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'bad' ? 5200 : 3200);
}

async function api(path, body, method) {
  const r = await fetch(path, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (App.token || '') },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && !path.startsWith('/api/auth')) setToken(null);
  if (!r.ok) throw new Error(j.error || 'Something went wrong.');
  return j;
}
function setToken(t) { App.token = t; if (t) LS.set('token', t); else LS.del('token'); }

// Amounts. Inside a table everything is whole chips; with "cents" on, 100 chips = $1.00.
function fmt(v) {
  const c = App.st?.cfg;
  if (c && App.prefs.bb) return (Math.round((v / c.bb) * 10) / 10).toLocaleString() + ' BB';
  if (c?.cents) return '$' + (v / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v.toLocaleString();
}
function fmtChips(v) { // never in big blinds: for forms and the ledger
  return App.st?.cfg.cents ? '$' + (v / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : v.toLocaleString();
}
const toUnits = (str) => { const n = parseFloat(String(str).replace(/[$,\s]/g, '')); return Number.isFinite(n) ? Math.round(App.st?.cfg.cents ? n * 100 : n) : NaN; };
const fromUnits = (v) => (App.st?.cfg.cents ? (v / 100).toFixed(2) : String(v));
// Lifetime numbers are stored in hundredths so chip tables and dollar tables add up.
function life(v, sign) {
  const n = v / 100;
  const s = Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 });
  return (n < 0 ? '−' : sign && n > 0 ? '+' : '') + s;
}
const pct = (a, b) => (b ? Math.round((100 * a) / b) + '%' : '–');

function cardEl(c) {
  if (!c) return el('div', { class: 'card back' });
  return el('div', { class: 'card s-' + c[1] }, el('span', { class: 'r' }, c[0] === 'T' ? '10' : c[0]), el('span', { class: 's' }, SUIT[c[1]]));
}
const cardText = (c) => (c[0] === 'T' ? '10' : c[0]) + SUIT[c[1]];

/** Make `box` show exactly `list` (card codes; null = face down), animating only what changed. */
function syncCards(box, list, extraClass) {
  while (box.children.length > list.length) box.lastChild.remove();
  list.forEach((c, i) => {
    const key = (c || 'xx') + (extraClass?.[i] || '');
    const old = box.children[i];
    if (old && old.dataset.k === key) return;
    const fresh = cardEl(c);
    fresh.dataset.k = key;
    if (extraClass?.[i]) fresh.classList.add(extraClass[i]);
    if (!old) { fresh.classList.add('in'); box.append(fresh); }
    else { fresh.classList.add('flip'); old.replaceWith(fresh); }
  });
}

// ------------------------------------------------------------------ sound

let AC = null, NOISE = null;
function sfx(kind) {
  if (!App.prefs.sound) return;
  try {
    AC = AC || new (window.AudioContext || window.webkitAudioContext)();
    if (AC.state === 'suspended') AC.resume();
    if (!NOISE) { // one second of white noise, reused for every click and swish
      NOISE = AC.createBuffer(1, AC.sampleRate, AC.sampleRate);
      const d = NOISE.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    const t0 = AC.currentTime + 0.005;
    const out = AC.destination;
    const tone = (f, d, at = 0, g = 0.05, type = 'sine', f2) => {
      const o = AC.createOscillator(), a = AC.createGain();
      o.type = type; o.frequency.setValueAtTime(f, t0 + at);
      if (f2) o.frequency.exponentialRampToValueAtTime(f2, t0 + at + d);
      a.gain.setValueAtTime(0.0001, t0 + at);
      a.gain.exponentialRampToValueAtTime(g, t0 + at + 0.006);
      a.gain.exponentialRampToValueAtTime(0.0001, t0 + at + d);
      o.connect(a).connect(out);
      o.start(t0 + at); o.stop(t0 + at + d + 0.03);
    };
    const noise = (d, at, g, type, f, q = 1, f2) => {
      const n = AC.createBufferSource(), flt = AC.createBiquadFilter(), a = AC.createGain();
      n.buffer = NOISE;
      flt.type = type; flt.Q.value = q; flt.frequency.setValueAtTime(f, t0 + at);
      if (f2) flt.frequency.exponentialRampToValueAtTime(f2, t0 + at + d);
      a.gain.setValueAtTime(0.0001, t0 + at);
      a.gain.exponentialRampToValueAtTime(g, t0 + at + 0.004);
      a.gain.exponentialRampToValueAtTime(0.0001, t0 + at + d);
      n.connect(flt).connect(a).connect(out);
      n.start(t0 + at, Math.random() * 0.5); n.stop(t0 + at + d + 0.03);
    };
    // one clay chip landing: a bright click with a short ringing body
    const chip = (at, g = 1) => { noise(0.035, at, 0.16 * g, 'bandpass', 4200 + Math.random() * 900, 3); tone(2100 + Math.random() * 500, 0.05, at, 0.035 * g, 'triangle'); tone(880 + Math.random() * 120, 0.06, at, 0.02 * g, 'sine'); };
    const knock = (at) => { tone(150, 0.09, at, 0.16, 'sine', 70); noise(0.03, at, 0.08, 'lowpass', 900); };

    if (kind === 'bet') { chip(0); chip(0.055, 0.85); chip(0.12, 0.7); chip(0.17, 0.55); }
    else if (kind === 'call') { chip(0); chip(0.07, 0.75); }
    else if (kind === 'allin') { for (let i = 0; i < 9; i++) chip(i * 0.045 + Math.random() * 0.012, 1 - i * 0.07); tone(98, 0.5, 0, 0.07, 'sine', 62); }
    else if (kind === 'check') { knock(0); knock(0.11); }
    else if (kind === 'fold') { noise(0.22, 0, 0.07, 'bandpass', 2600, 0.7, 700); tone(190, 0.1, 0.12, 0.03, 'sine', 120); }
    else if (kind === 'card') { noise(0.11, 0, 0.09, 'highpass', 2500, 0.7, 6000); noise(0.02, 0.09, 0.08, 'bandpass', 1800, 2); }
    else if (kind === 'turn') { tone(784, 0.16, 0, 0.06); tone(1175, 0.3, 0.13, 0.06); }
    else if (kind === 'win') { for (let i = 0; i < 12; i++) chip(i * 0.05 + Math.random() * 0.02, 0.9); [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.5, 0.05 + i * 0.09, 0.05, 'triangle')); }
    else if (kind === 'ping') tone(1320, 0.12, 0, 0.035);
    else if (kind === 'sad') [[311, 0], [294, 0.42], [277, 0.84], [262, 1.26]].forEach(([f, at], i) => tone(f, i === 3 ? 1.1 : 0.38, at, 0.07, 'sawtooth', i === 3 ? f * 0.86 : f * 0.97)); // wah wah wah waaah
  } catch { /* no audio */ }
}

// ------------------------------------------------------------------ routing

function go(path) { history.pushState(null, '', path); route(); }
function route() {
  closeModal();
  const m = location.pathname.match(/^\/t\/([\w-]+)/);
  if (m && App.token) return showTable(m[1]);
  App.after = m ? location.pathname : null;
  if (App.token && location.pathname === '/') return quickPlay();
  showLobby();
}
/** Signed in and no table in the address: go straight to your latest table, or open a fresh one. Stats live at /home. */
async function quickPlay() {
  try {
    const d = await api('/api/home');
    const id = d.tables[0]?.id || (await api('/api/tables', {})).id;
    history.replaceState(null, '', '/t/' + id);
    route();
  } catch { showLobby(); }
}
addEventListener('popstate', route);
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-link]');
  if (a) { e.preventDefault(); go(a.getAttribute('href')); }
});

async function boot() {
  document.body.classList.toggle('two-color', !App.prefs.four);
  try { App.cfg = await (await fetch('/api/config')).json(); } catch { App.cfg = { name: 'Fairfelt', googleClientId: '', allowGuests: true }; }
  document.title = App.cfg.name;
  for (const n of document.querySelectorAll('[data-brand]')) n.textContent = App.cfg.name;
  route();
}

// ------------------------------------------------------------------ lobby

async function showLobby() {
  leaveTable();
  $('#table').hidden = true;
  $('#lobby').hidden = false;
  document.title = App.cfg.name;
  const main = $('#lmain');
  if (!App.token) return renderGate(main);
  let d;
  try { d = await api('/api/home'); } catch (e) {
    if (!App.token) return renderGate(main);
    main.replaceChildren(el('p', { class: 'empty' }, e.message));
    return;
  }
  renderHome(main, d);
}

function afterSignIn(token) {
  setToken(token);
  const to = App.after;
  App.after = null;
  go(to || '/');
}

function loadGoogle(target) {
  const init = () => {
    window.google.accounts.id.initialize({
      client_id: App.cfg.googleClientId,
      callback: async (r) => { try { afterSignIn((await api('/api/auth/google', { credential: r.credential })).token); } catch (e) { toast(e.message, 'bad'); } },
    });
    window.google.accounts.id.renderButton(target, { theme: 'filled_black', size: 'large', shape: 'pill', text: 'continue_with', width: 300 });
  };
  if (window.google?.accounts?.id) return init();
  const s = el('script', { src: 'https://accounts.google.com/gsi/client', async: true, onload: init, onerror: () => target.append('Could not reach Google. Check your connection or ad blocker.') });
  document.head.append(s);
}

function renderGate(main) {
  $('#who').replaceChildren();
  const left = el('div', {},
    el('div', { class: 'fan', 'aria-hidden': 'true' }, ['Ts', 'Js', 'Qs', 'Ks', 'As'].map(cardEl)),
    el('h1', {}, 'Your table. Nobody stacks the deck.'),
    el('p', { class: 'lead' }, 'Send your friends a link, sit down and play. Every deck is sealed before the deal, cut by the players, and checked by your own browser. Buy-ins and lifetime results are kept for you.'));
  const box = el('div', { class: 'panel signin' });
  const draw = (mode) => {
    const creating = mode === 'new';
    const user = el('input', { type: 'text', maxlength: 20, autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', value: LS.get('user', '') });
    const pass = el('input', { type: 'password', maxlength: 200, autocomplete: creating ? 'new-password' : 'current-password' });
    box.replaceChildren(
      el('h2', {}, App.after ? (creating ? 'Create an account to join the table' : 'Sign in to join the table') : creating ? 'Create your account' : 'Sign in'),
      el('div', { class: 'tabs', role: 'tablist' },
        el('button', { type: 'button', role: 'tab', 'aria-selected': String(!creating), onclick: () => draw('in') }, 'Sign in'),
        el('button', { type: 'button', role: 'tab', 'aria-selected': String(creating), onclick: () => draw('new') }, 'Create account')),
      el('form', { class: 'signin', onsubmit: async (e) => {
        e.preventDefault();
        try {
          const j = await api(creating ? '/api/auth/register' : '/api/auth/login', { username: user.value, password: pass.value });
          LS.set('user', user.value.trim());
          afterSignIn(j.token);
        } catch (err) { toast(err.message, 'bad'); }
      } },
      field('Username', user, 'acctUser', creating ? '3 to 20 letters, numbers, dots, dashes or underscores' : null),
      field('Password', pass, 'acctPass', creating ? 'At least 6 characters' : null),
      el('button', { class: 'btn', type: 'submit' }, creating ? 'Create account' : 'Sign in')),
      el('p', { class: 'muted' }, creating ? 'Your stats are saved to this account, so they follow you on any phone, laptop or browser.' : 'Forgot your password? Ask whoever runs this site to reset it for you.'));
    if (App.cfg.googleClientId) { const g = el('div', { id: 'gbtn' }); box.append(el('div', { class: 'or' }, 'or'), g); loadGoogle(g); }
    if (App.cfg.allowGuests) {
      const name = el('input', { type: 'text', maxlength: 20, placeholder: 'Your name', value: LS.get('name', '') });
      box.append(el('div', { class: 'or' }, 'or'), el('form', { class: 'signin', onsubmit: async (e) => {
        e.preventDefault();
        if (!name.value.trim()) return name.focus();
        LS.set('name', name.value.trim());
        try { afterSignIn((await api('/api/auth/guest', { name: name.value })).token); } catch (err) { toast(err.message, 'bad'); }
      } }, field('Play as a guest (stats stay in this browser)', name, 'guestName'), el('button', { class: 'btn ghost', type: 'submit' }, 'Continue as guest')));
    }
  };
  draw(LS.get('user', '') ? 'in' : 'new');
  main.replaceChildren(el('div', { class: 'gate' }, left, box));
}

function avatar(u) {
  const a = el('span', { class: 'avatar' });
  if (u.pic) a.append(el('img', { src: u.pic, alt: '', referrerpolicy: 'no-referrer' }));
  else a.textContent = (u.name || '?').trim().charAt(0).toUpperCase();
  return a;
}

function renderHome(main, d) {
  const me = d.me, st = me.stats;
  App.meName = me.name;
  $('#who').replaceChildren(avatar(me), el('span', {}, me.name),
    el('button', { class: 'link', type: 'button', id: 'acctSettings', onclick: () => accountModal(me) }, 'Name & password'),
    el('button', { class: 'link', type: 'button', onclick: () => { setToken(null); route(); } }, 'Sign out'));

  const net = st.cashOut - st.buyIn + me.inPlay;
  const tile = (v, label) => el('div', { class: 'tile' }, el('b', {}, v), el('span', {}, label));
  const lifePanel = el('section', { class: 'panel life' },
    el('div', { class: 'net ' + (net < 0 ? 'neg' : net > 0 ? 'pos' : '') }, el('small', {}, 'Lifetime result'), life(net, true)),
    el('div', { class: 'tiles' },
      tile(life(st.buyIn), 'bought in'),
      tile(life(st.cashOut), 'cashed out'),
      me.inPlay ? tile(life(me.inPlay), 'on the table now') : null,
      tile(`${st.sessionsWon}–${st.sessions - st.sessionsWon}`, 'winning–losing sessions'),
      tile(st.hands.toLocaleString(), 'hands played'),
      tile(pct(st.won, st.hands), 'hands won'),
      tile(st.vpipD ? `${Math.round((100 * st.vpip) / st.vpipD)}/${Math.round((100 * st.pfr) / st.vpipD)}` : '–', 'VPIP / PFR %'),
      tile(pct(st.sdWon, st.sd), 'showdowns won'),
      tile(life(st.bigPot), 'biggest pot'),
      st.sessions ? tile(life(st.best, true), 'best session') : null));

  const tables = el('section', { class: 'panel' }, el('h2', {}, 'Your tables', el('button', { class: 'btn sm', type: 'button', onclick: newTable }, 'New table')));
  if (!d.tables.length) tables.append(el('p', { class: 'empty' }, 'No tables yet. Start one, then send the link to your friends.'));
  for (const t of d.tables) {
    const stakes = t.cents ? `$${(t.sb / 100).toFixed(2)}/$${(t.bb / 100).toFixed(2)}` : `${t.sb}/${t.bb}`;
    const host = t.owner === me.id;
    tables.append(el('div', { class: 'trow-wrap' }, el('a', { class: 'trow', href: '/t/' + t.id, 'data-link': true },
      el('span', { class: 'tn' }, t.name),
      el('span', { class: 'ts num' }, `${t.variant === 'plo' ? 'PLO' : 'NLH'} ${stakes}${t.ranked === false ? ' · for fun' : ''}`),
      el('span', { class: 'ts' }, `${t.seated} of ${t.maxSeats} seated${t.owner === me.id ? ' · you host' : t.ownerName ? ' · hosted by ' + t.ownerName : ''}`),
      el('span', { class: 'ts ' + (t.running ? 'live' : '') }, t.running ? 'Playing now' : t.online ? `${t.online} here` : '')),
      el('button', { class: 'trow-x', type: 'button', title: host ? 'Delete this table' : 'Remove from my list', 'aria-label': (host ? 'Delete ' : 'Remove ') + t.name, onclick: () => deleteTable(t, host) }, host ? 'Delete' : 'Remove')));
  }
  // A guest (name only) can turn into a real account without losing anything.
  const link = me.guest ? el('section', { class: 'panel signin' }, el('h2', {}, 'Keep these stats'),
    el('p', { class: 'muted' }, 'You are playing as a guest, so your results live only in this browser. Create an account and they follow you everywhere.'),
    el('button', { class: 'btn', type: 'button', onclick: () => upgradeModal() }, 'Create an account')) : null;

  const rows = [...d.board].sort((x, y) => y.vs.net - x.vs.net);
  const board = el('section', { class: 'panel' }, el('h2', {}, 'Head to head'));
  if (!rows.length) board.append(el('p', { class: 'empty' }, 'Everyone you play against shows up here with your record against them.'));
  else board.append(el('div', { class: 'scroll-x' }, el('table', { class: 'tbl' },
    el('thead', {}, el('tr', {}, ['Against', 'You are', 'Hands won–lost', 'Hands together'].map((x) => el('th', {}, x)))),
    el('tbody', {}, rows.map((u) => el('tr', {},
      el('td', {}, el('button', { class: 'who-link', type: 'button', onclick: () => profileModal(u.id, u.name) }, avatar(u), u.name)),
      el('td', { class: u.vs.net < 0 ? 'neg' : u.vs.net > 0 ? 'pos' : '' }, life(u.vs.net, true)),
      el('td', {}, `${u.vs.w}–${u.vs.l}`),
      el('td', {}, u.vs.hands.toLocaleString())))))),
  el('p', { class: 'muted', style: 'margin:10px 0 0;font-size:12.5px' }, 'Tap a name for their profile. Private: each record is visible only to you and that player. Hands played just for fun are not counted.'));

  const sessions = el('section', { class: 'panel' }, el('h2', {}, 'Recent sessions'));
  if (!d.sessions.length) sessions.append(el('p', { class: 'empty' }, 'When the host ends a session, the results are filed here.'));
  for (const s of d.sessions) {
    sessions.append(el('div', { class: 'sess' },
      el('div', { class: 'when' }, `${new Date(s.end).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} · ${s.name}`,
        s.counted === 'none' ? el('span', { class: 'stag fun' }, 'just for fun') : s.counted === 'some' ? el('span', { class: 'stag' }, 'partly counted') : null),
      el('div', { class: 'pills' }, [...s.players].sort((a, b) => b.net - a.net).map((p) => el(p.uid === me.id ? 'span' : 'button', { class: 'pill ' + (p.net < 0 ? 'neg' : p.net > 0 ? 'pos' : ''), ...(p.uid === me.id ? {} : { type: 'button', onclick: () => profileModal(p.uid, p.name) }) }, el('i', {}, p.name), life(p.net, true))))));
  }

  // Deck audit: every card that has left a deck on this server.
  const A = d.audit, chi = chi2Uniform(A.cards);
  const audit = el('section', { class: 'panel' }, el('h2', {}, 'Deck audit'));
  if (chi.n < 520) audit.append(el('p', { class: 'empty' }, `${chi.n.toLocaleString()} cards dealt so far. After a few dozen hands this shows how often each card and each kind of starting hand has actually come up, next to what a fair deck predicts.`));
  else {
    const mx = Math.max(...A.cards);
    const line = (label, seen, total, expect) => [el('span', {}, label), el('span', { class: 'num' }, total ? ((100 * seen) / total).toFixed(2) + '%' : '–'), el('span', { class: 'num muted' }, `fair deck ${expect}%`)];
    audit.append(
      el('p', { class: 'muted' }, `${chi.n.toLocaleString()} cards dealt. Each bar is one of the 52 cards; in a fair deck they come up equally often.`),
      el('div', { class: 'bars', role: 'img', 'aria-label': 'How often each of the 52 cards was dealt' }, A.cards.map((v) => el('i', { style: `height:${Math.max(4, (100 * v) / mx)}%` }))),
      el('div', { class: 'kv' },
        el('span', {}, 'Evenness test (chi-square p)'), el('span', { class: 'num' }, chi.p.toFixed(3)), el('span', { class: 'num muted' }, 'normal: above 0.01'),
        ...line('Pocket pairs', A.pairs, A.nlh, '5.88'), ...line('Suited hands', A.suited, A.nlh, '23.53'), ...line('Pocket aces', A.aces, A.nlh, '0.45')));
  }

  main.replaceChildren(el('div', { class: 'cols' }, el('div', { class: 'stackcol' }, lifePanel, tables, link), el('div', { class: 'stackcol' }, board, sessions, audit)));
}

/** The host deletes a table for everyone; anyone else just takes it off their own list. */
function deleteTable(t, host, then) {
  const run = async () => { await api('/api/tables/' + t.id, null, 'DELETE'); toast(host ? 'Table deleted.' : 'Removed from your list.'); (then || showLobby)(); };
  if (!host) return confirmModal('Remove this table from your list?', `${t.name} stays open for its host. You can come back any time with the invite link.`, 'Remove', run);
  confirmModal('Delete this table?', `${t.name} and its invite link stop working for everyone. ` + (t.seated ? 'Players still seated are cashed out and the night is filed first. ' : '') + 'Past sessions and lifetime stats are kept. This cannot be undone.', 'Delete table', run);
}
async function newTable() {
  try { go('/t/' + (await api('/api/tables', {})).id); } catch (e) { toast(e.message, 'bad'); }
}
function upgradeModal() {
  const user = el('input', { type: 'text', maxlength: 20, autocomplete: 'username', autocapitalize: 'none', autofocus: true });
  const pass = el('input', { type: 'password', maxlength: 200, autocomplete: 'new-password' });
  modal('Create an account', el('form', { class: 'signin', onsubmit: async (e) => {
    e.preventDefault();
    try { setToken((await api('/api/auth/register', { username: user.value, password: pass.value })).token); LS.set('user', user.value.trim()); closeModal(); toast('Account created. Your stats are safe.'); showLobby(); } catch (err) { toast(err.message, 'bad'); }
  } }, field('Username', user, 'upUser', '3 to 20 letters, numbers, dots, dashes or underscores'), field('Password', pass, 'upPass', 'At least 6 characters'),
  el('div', { class: 'foot' }, el('button', { class: 'btn', type: 'submit' }, 'Create account'))));
}

function accountModal(me) {
  const name = el('input', { type: 'text', maxlength: 20, value: me.name || '' });
  const body = [
    me.username ? el('p', {}, `Signed in as ${me.username}.`) : null,
    el('form', { class: 'row2', style: 'align-items:end', onsubmit: async (e) => {
      e.preventDefault();
      try { await api('/api/profile', { name: name.value }); closeModal(); showLobby(); } catch (err) { toast(err.message, 'bad'); }
    } }, field('Display name', name, 'meName'), el('button', { class: 'btn ghost', type: 'submit' }, 'Save name')),
  ];
  if (me.username) {
    const cur = el('input', { type: 'password', autocomplete: 'current-password' }), next = el('input', { type: 'password', autocomplete: 'new-password' });
    body.push(el('h4', {}, 'Change password'), el('form', { class: 'signin', onsubmit: async (e) => {
      e.preventDefault();
      try { await api('/api/password', { current: cur.value, next: next.value }); closeModal(); toast('Password changed.'); } catch (err) { toast(err.message, 'bad'); }
    } }, el('div', { class: 'row2' }, field('Current password', cur, 'pwCur'), field('New password', next, 'pwNew')), el('div', { class: 'foot' }, el('button', { class: 'btn ghost', type: 'submit' }, 'Change password'))));
  }
  if (me.admin) {
    const who = el('input', { type: 'text', maxlength: 20, autocapitalize: 'none' }), pw = el('input', { type: 'text', maxlength: 200 });
    body.push(el('h4', {}, 'Reset a friend’s password'), el('p', {}, 'You are the admin of this site. Set a temporary password for someone who forgot theirs, tell them what it is, and have them change it.'),
      el('form', { class: 'signin', onsubmit: async (e) => {
        e.preventDefault();
        try { await api('/api/admin/reset', { username: who.value, password: pw.value }); who.value = ''; pw.value = ''; toast('Password reset.'); } catch (err) { toast(err.message, 'bad'); }
      } }, el('div', { class: 'row2' }, field('Their username', who, 'rsUser'), field('Temporary password', pw, 'rsPass')), el('div', { class: 'foot' }, el('button', { class: 'btn ghost', type: 'submit' }, 'Reset password'))));
  }
  body.push(el('h4', {}, 'Start over'), el('p', {}, 'Wipe your lifetime results back to zero. Your account, name and tables stay.'),
    el('div', { class: 'foot', style: 'justify-content:flex-start' },
      el('button', { class: 'btn danger', type: 'button', id: 'resetMine', onclick: () => confirmModal('Reset your stats?',
        'Your lifetime results and every head-to-head record you are part of go back to zero. That includes your friends’ records against you. This cannot be undone.',
        'Reset my stats', async () => { await api('/api/stats/reset', {}); toast('Your stats are back to zero.'); showLobby(); }) }, 'Reset my stats'),
      me.admin ? el('button', { class: 'btn danger', type: 'button', id: 'resetAll', onclick: () => confirmModal('Reset everyone?',
        'Every player’s lifetime results, every head-to-head record and the list of past sessions are deleted for the whole site. Accounts and tables stay. This cannot be undone.',
        'Reset everyone', async () => { await api('/api/admin/wipe', {}); toast('Everyone starts from zero.'); showLobby(); }) }, 'Reset everyone’s stats') : null));
  modal('Name & password', body);
}

/** One more look before anything is deleted for good. */
function confirmModal(title, text, label, run) {
  modal(title, [el('p', {}, text), el('div', { class: 'foot' },
    el('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Cancel'),
    el('button', { class: 'btn danger', type: 'button', id: 'confirmYes', onclick: async () => { try { await run(); closeModal(); } catch (e) { toast(e.message, 'bad'); } } }, label))]);
}

// ------------------------------------------------------------------ table: connection

function showTable(id) {
  $('#lobby').hidden = true;
  $('#table').hidden = false;
  if (App.tid === id && App.ws) return;
  leaveTable();
  App.tid = id;
  Object.assign(App, { st: null, feed: [], proof: null, records: new Map(), tally: { hands: 0, cards: 0, bad: 0, mine: 0 }, audit: null, pre: null });
  Object.assign(T, { N: 0, rot: -1, handNo: 0, sigA: '', sigC: '', sigR: '', shown: {}, eqKey: '', eq: null });
  $('#seats').replaceChildren(); $('#feed').replaceChildren(); $('#boards').replaceChildren(); $('#actions').replaceChildren(); $('#seatctl').replaceChildren();
  T.seats = []; T.boards = [];
  connect();
}

function leaveTable() {
  const ws = App.ws;
  App.ws = null; App.tid = null;
  clearTimeout(App.retryT);
  if (ws) try { ws.close(); } catch { /* already closed */ }
}

function connect() {
  const id = App.tid;
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?table=${encodeURIComponent(id)}&token=${encodeURIComponent(App.token)}`);
  App.ws = ws;
  ws.onopen = () => { App.retry = 0; $('#conn').hidden = true; };
  ws.onmessage = (e) => { if (App.ws === ws) onMsg(JSON.parse(e.data)); };
  ws.onclose = (e) => {
    if (App.ws !== ws) return;
    if (e.code === 4004) { toast('That table does not exist any more.', 'bad'); return go('/home'); }
    if (e.code === 4001) { setToken(null); App.after = location.pathname; return route(); }
    $('#conn').hidden = false;
    App.retryT = setTimeout(() => { if (App.tid === id) connect(); }, Math.min(8000, 600 * 2 ** App.retry++));
  };
}
const send = (o) => { if (App.ws?.readyState === 1) App.ws.send(JSON.stringify(o)); };
setInterval(() => send({ t: 'ping' }), 25000); // also keeps free hosts from idling out mid-game

function onMsg(m) {
  if (m.t === 'state') return onState(m);
  if (m.t === 'commit') return onCommit(m);
  if (m.t === 'err') return toast(m.m, 'bad');
  if (m.t === 'init') {
    App.feed = [...m.log.map((l) => ({ ...l, c: 0 })), ...m.chat.map((c) => ({ ...c, c: 1 }))].sort((a, b) => a.ts - b.ts);
    return renderFeed(true);
  }
  if (m.t === 'chat') {
    for (const c of m.add) App.feed.push({ ...c, c: 1 });
    if (m.add.some((c) => c.uid !== App.st?.me.uid)) sfx('ping');
    return renderFeed();
  }
  if (m.t === 'audit') return onAudit(m);
}

// ------------------------------------------------------------------ fair-deal bookkeeping

function onCommit(m) {
  closeProof();
  let seed = null;
  if (!m.replay && App.st && App.st.me.seat >= 0) {
    // Our contribution to the cut: fresh randomness, made only after the seals arrived.
    seed = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('');
    send({ t: 'seed', no: m.no, seed });
  }
  App.proof = new HandProof(m, seed);
}
function closeProof() {
  const p = App.proof;
  App.proof = null;
  if (!p || !p.cut) return;
  const s = p.summary();
  App.records.set(s.no, s);
  App.tally.hands++; App.tally.cards += s.cards;
  if (s.bad) App.tally.bad++;
  if (s.seedIn) App.tally.mine++;
}
function onAudit(m) {
  closeProof(); // file the hand that just ended before checking it
  let ok = 0, bad = 0, unseen = 0;
  for (const [no, seed] of m.hands) {
    const rec = App.records.get(no);
    if (!rec || !rec.witnessed) { unseen++; continue; }
    if (auditSeed(rec, seed)) ok++; else bad++;
  }
  App.audit = { ok, bad, unseen };
  toast(bad ? `Session audit: ${bad} hand(s) did NOT match their seals.` : `Session audit passed: ${ok} hand(s) reproduced from their published seeds.`, bad ? 'bad' : '');
  paintFair();
}
function fairStatus() {
  if (App.tally.bad || App.proof?.status === 'bad' || App.audit?.bad) return 'bad';
  if (App.proof?.status === 'ok' || App.tally.hands) return 'ok';
  return 'pending';
}
function paintFair() {
  const s = fairStatus(), b = $('#fairBtn');
  b.classList.toggle('ok', s === 'ok'); b.classList.toggle('bad', s === 'bad');
  $('#fairTxt').textContent = s === 'bad' ? 'CHECK FAILED' : s === 'ok' ? 'Fair deal' : 'Sealed';
  if (App.modalKind === 'fair') fairModal();
}

// ------------------------------------------------------------------ table: state

function onState(s) {
  App.dt = s.now - Date.now();
  const prev = App.st;
  App.st = s;
  if (s.log) { for (const l of s.log) App.feed.push({ ...l, c: 0 }); renderFeed(); }
  if (App.proof && s.fair && s.fair.no === App.proof.no) {
    const before = App.proof.bad.length;
    App.proof.update(s);
    if (App.proof.bad.length > before) toast('Fair-deal check FAILED on this hand. Open the shield for details.', 'bad');
  }
  if (!s.hand && App.proof?.cut) closeProof();
  if (s.hand && T.preKey !== s.hand.no + s.hand.phase) { T.preKey = s.hand.no + s.hand.phase; App.pre = null; }
  renderTable(s, prev);
  for (const e of s.ev || []) cue(e, s);
  const mine = s.hand && s.hand.toAct === s.me.seat && s.me.seat >= 0;
  if (mine && !(prev?.hand && prev.hand.toAct === prev.me.seat && prev.hand.no === s.hand.no && prev.hand.phase === s.hand.phase && prev.hand.cur === s.hand.cur)) { if (!runPre(s)) sfx('turn'); }
  document.title = (mine ? '● Your turn · ' : '') + s.table.name;
  if (App.modalKind === 'ledger') ledgerModal();
}

function cue(e, s) {
  if (e.k === 'act') sfx(e.a === 'fold' ? 'fold' : e.a === 'check' ? 'check' : e.allIn ? 'allin' : e.a === 'call' ? 'call' : 'bet');
  else if (e.k === 'deal' || e.k === 'board') sfx('card');
  else if (e.k === 'win' && e.seat === s.me.seat) sfx('win');
  else if (e.k === 'req' && s.me.host) sfx('ping');
  else if (e.k === 'beat') roast(s.seats[e.seat]?.name || 'Someone', e.desc, s.seats[e.by]?.name || 'the river', s.cfg);
}

const ROASTS = ['Thoughts and prayers.', 'The deck was sealed. This one is on you.', 'Pain. Verified pain.', 'That is poker, baby.', 'Rebuy button is bottom right.'];
/** Bad beat: a few seconds of public humiliation in the middle of the table. */
function roast(loser, desc, winner, cfg) {
  if (!cfg.beatFx) return;
  document.querySelector('.beat')?.remove();
  let media = null;
  const url = cfg.beatUrl;
  if (url && url.startsWith('https://')) {
    media = /\.(mp4|webm)(\?|#|$)/i.test(url)
      ? el('video', { src: url, autoplay: true, loop: true, playsinline: true })
      : el('img', { src: url, alt: '', referrerpolicy: 'no-referrer' });
    if (media.tagName === 'VIDEO') media.muted = !App.prefs.sound;
    media.addEventListener('error', () => media.remove());
  }
  const box = el('div', { class: 'beat', role: 'status' },
    media,
    el('div', { class: 'stamp' }, 'Bad beat'),
    el('div', { class: 'who' }, `${loser}'s ${desc.toLowerCase()} just lost to ${winner}.`),
    el('div', { class: 'quip' }, ROASTS[Math.floor(Math.random() * ROASTS.length)]));
  $('#felt').append(box);
  $('#felt').classList.add('shake');
  if (!media || media.tagName !== 'VIDEO') sfx('sad');
  setTimeout(() => { box.remove(); $('#felt').classList.remove('shake'); }, 5600);
}

function renderTable(s) {
  const c = s.cfg;
  $('#tName').textContent = s.table.name;
  $('#acctPic').textContent = (s.me.name || '?').trim().charAt(0).toUpperCase();
  const money = (v) => (c.cents ? '$' + (v / 100).toFixed(2) : v.toLocaleString());
  $('#tStakes').textContent = `${c.variant === 'plo' ? 'PLO' : 'NLH'} ${money(c.sb)}/${money(c.bb)}${c.ante ? ` · ante ${money(c.ante)}` : ''}${s.table.bombNext ? ' · bomb pot next' : ''}`;
  const mb = $('#modeBtn'), next = s.table.rankedNext;
  mb.textContent = (s.table.ranked ? 'Counts' : 'For fun') + (next === null || next === undefined ? '' : next ? ' → counts' : ' → for fun');
  mb.className = 'mode ' + (s.table.ranked ? 'on' : 'off');
  mb.title = s.table.ranked ? 'This game counts toward lifetime records and head-to-head' : 'Just for fun: nothing is recorded';
  const pb = $('#pauseBtn');
  pb.hidden = !(s.me.host && s.table.running);
  pb.textContent = s.table.paused ? 'Resume' : 'Pause';
  renderSeats(s);
  renderMid(s);
  renderReqs(s);
  renderHud(s);
  paintFair();
}

// ------------------------------------------------------------------ table: layout

/** n points spread evenly (by arc length) around an ellipse, starting at the bottom, clockwise on screen. */
function ringPoints(n, A, B) {
  const M = 720, pts = [], cum = [0];
  for (let i = 0; i <= M; i++) {
    const t = Math.PI / 2 + (i / M) * 2 * Math.PI;
    pts.push([A * Math.cos(t), B * Math.sin(t)]);
    if (i) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  const out = [];
  let j = 0;
  for (let k = 0; k < n; k++) { const target = (cum[M] * k) / n; while (cum[j] < target) j++; out.push(pts[j]); }
  return out;
}

function ensureSeats(n) {
  if (T.N === n) return;
  T.N = n; T.rot = -1;
  const wrap = $('#seats');
  wrap.replaceChildren();
  T.seats = [];
  for (let i = 0; i < n; i++) {
    const hole = el('div', { class: 'hole' }), desc = el('div', { class: 'desc' }), eq = el('div', { class: 'eq' });
    const name = el('div', { class: 'name' }), stack = el('div', { class: 'stack' }), bar = el('i'), timer = el('div', { class: 'timer' }, bar);
    const banks = el('div', { class: 'banks' }), secs = el('div', { class: 'secs' });
    const tag = el('div', { class: 'tag' }), bet = el('div', { class: 'bet none' });
    const plate = el('button', { class: 'plate', type: 'button', onclick: () => seatClick(i) }, name, stack, timer, banks, secs);
    const sit = el('button', { class: 'sit', type: 'button', onclick: () => seatClick(i) }, 'Sit');
    const root = el('div', { class: 'seat' }, el('div', { class: 'up' }, desc, hole), plate, eq, tag, bet, el('div', { class: 'dbtn', title: 'Dealer' }, 'D'), sit);
    wrap.append(root);
    T.seats.push({ root, hole, desc, eq, name, stack, timer, bar, tag, bet, plate, sit, banks, secs, betV: 0 });
  }
}

function layout() {
  const s = App.st, stage = $('#stage'), felt = $('#felt');
  if (!s || !T.N || $('#table').hidden) return;
  const cs = getComputedStyle(stage);
  const W = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const H = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  if (W <= 0 || H <= 0) return;
  const tall = W / H < 1.2;
  const aspect = tall ? 0.74 : 1.95;
  const fw = Math.max(260, Math.min(W, H * aspect, tall ? 600 : 1280)), fh = fw / aspect;
  felt.style.width = fw + 'px'; felt.style.height = fh + 'px';
  felt.style.setProperty('--fw', fw + 'px');
  felt.classList.toggle('tall', tall);
  const n = T.N, rot = Math.max(0, s.me.seat);
  T.rot = rot;
  const ring = ringPoints(n, ((tall ? 39 : 44) * fw) / 100, ((tall ? 44 : 39) * fh) / 100);
  T.seats.forEach((E, i) => {
    const r = (i - rot + n) % n;
    const x = 50 + (ring[r][0] / fw) * 100, y = 50 + (ring[r][1] / fh) * 100;
    E.root.style.left = x + '%'; E.root.style.top = y + '%';
    // Chips sit between the seat and the middle; your own sit above your cards.
    // On a narrow table there is no room beside the board, so they tuck under the name plate.
    let bx = x + (50 - x) * 0.3, by = y + (47 - y) * 0.3;
    if (tall) { bx = x; by = y + (58 / fh) * 100; }
    if (r === 0) { bx = 50; by = tall ? 62 : 63.5; }
    const st = E.root.style;
    st.setProperty('--ox', ((bx - x) / 100) * fw + 'px'); st.setProperty('--oy', ((by - y) / 100) * fh + 'px');
    st.setProperty('--px', ((50 - x) / 100) * fw + 'px'); st.setProperty('--py', (((tall ? 36 : 27.5) - y) / 100) * fh + 'px');
    E.root.classList.toggle('dl', x >= 50); E.root.classList.toggle('dr', x < 50);
  });
}
addEventListener('resize', layout);

function setBet(E, v) {
  const had = E.betV;
  E.betV = v;
  if (v > 0) { clearTimeout(E.betT); E.bet.textContent = fmt(v); E.bet.classList.remove('none', 'away'); }
  else if (had > 0) {
    E.bet.classList.add('away'); // slide toward the pot, then disappear
    clearTimeout(E.betT);
    E.betT = setTimeout(() => { E.bet.classList.add('none'); E.bet.classList.remove('away'); E.bet.textContent = ''; }, 360);
  }
}

function renderSeats(s) {
  const h = s.hand, me = s.me.seat, done = h?.phase === 'done';
  ensureSeats(s.seats.length);
  if (T.rot !== Math.max(0, me)) layout();
  const fresh = h && T.handNo !== h.no;
  if (h) T.handNo = h.no;

  s.seats.forEach((d, i) => {
    const E = T.seats[i], cl = E.root.classList;
    cl.toggle('taken', !!d);
    cl.toggle('ghost', !d && me >= 0);
    if (!d) {
      E.sit.textContent = s.me.req?.kind === 'seat' && s.me.req.seat === i ? '…' : 'Sit';
      E.sit.setAttribute('aria-label', `Sit in seat ${i + 1}`);
      cl.remove('me', 'turn', 'folded', 'out', 'off', 'won', 'dealer', 'reveal');
      E.hole.replaceChildren(); E.desc.textContent = ''; E.tag.textContent = '';
      setBet(E, 0);
      return;
    }
    const inHand = !!(h && d.inHand);
    cl.toggle('me', i === me);
    cl.toggle('turn', !!h && h.toAct === i);
    cl.toggle('folded', inHand && d.folded);
    cl.toggle('out', !inHand && (d.out || d.stack === 0));
    cl.toggle('off', !d.conn);
    cl.toggle('won', inHand && done && d.net > 0);
    cl.toggle('dealer', !!h && h.button === i);
    E.name.textContent = d.name;
    E.stack.textContent = fmt(d.stack);
    // time banks left, shown on every name plate
    const tb = s.cfg.decisionTime && s.cfg.timeBanks ? d.tb : null;
    E.banks.textContent = tb == null ? '' : String(tb);
    E.banks.title = tb == null ? '' : `${tb} time bank${tb === 1 ? '' : 's'} left`;
    E.banks.classList.toggle('empty', tb === 0);

    let cards = [];
    if (inHand && d.cards) {
      const any = d.cards.some(Boolean);
      cards = i === me || (!d.folded && !d.mucked) || any ? d.cards : [];
    }
    if (fresh) E.hole.replaceChildren();
    syncCards(E.hole, cards);
    E.hole.classList.toggle('four', cards.length === 4);
    cl.toggle('reveal', i !== me && cards.some(Boolean));
    E.desc.textContent = (inHand && !d.folded ? d.desc || (i === me && s.my?.desc) || '' : '').replace(' / ', '\n'); // one line per board

    let tag = '', kind = '';
    if (inHand) {
      if (done && d.net > 0) { tag = '+' + fmt(d.net); kind = 'win'; }
      else if (d.mucked) { tag = 'Muck'; kind = 'fold'; }
      else if (d.folded) { tag = 'Fold'; kind = 'fold'; }
      else if (d.allIn) { tag = 'All in'; kind = 'allin'; }
      else if (d.last) tag = { check: 'Check', call: 'Call', bet: 'Bet', raise: 'Raise' }[d.last.a] || '';
    }
    if (!tag) tag = !d.conn ? 'Offline' : d.leaving ? 'Leaving' : d.out ? 'Sitting out' : d.stack === 0 && !inHand ? 'Busted' : d.sitNext ? 'Sitting out next' : '';
    E.tag.textContent = tag;
    E.tag.className = 'tag' + (kind ? ' ' + kind : '');
    setBet(E, inHand ? d.bet : 0);

    const turn = h?.turn;
    const on = !!turn && turn.seat === i && (turn.deadline > 0 || turn.left > 0);
    E.timer.classList.toggle('on', on);
    if (on && turn.left) { // paused: the clock stands still where it was
      E.bar.style.transform = `scaleX(${clamp(turn.left / turn.total, 0, 1)})`;
      E.secs.textContent = Math.ceil(turn.left / 1000) + 's';
    }
    E.timer.classList.toggle('bank', on && turn.bank);
    cl.toggle('banking', on && turn.bank);
    if (!on) E.secs.textContent = '';
  });
  renderEquity(s);
}

/**
 * All-in with the cards face up: show each player's chance of winning, and update it card by card.
 * Worked out in the browser from the cards on screen (see shared/equity.js); it only describes the deal.
 */
function renderEquity(s) {
  const h = s.hand;
  let key = '', live = [];
  if (h && h.allIn && h.phase !== 'done' && h.boards.length === 1 && h.boards[0].length < 5) {
    live = s.seats.map((d, i) => ({ d, i })).filter(({ d }) => d && d.inHand && !d.folded);
    if (live.length >= 2 && live.every(({ d }) => d.cards && d.cards.length === h.nHole && d.cards.every(Boolean))) {
      key = [h.no, h.variant, h.boards[0].join(''), ...live.map(({ d, i }) => i + ':' + d.cards.join(''))].join('|');
    }
  }
  if (key !== T.eqKey) {
    T.eqKey = key; T.eq = null;
    if (key) {
      const r = equity(h.variant, live.map(({ d }) => d.cards.map(cardIndex)), h.boards[0].map(cardIndex), [], h.variant === 'plo' ? 2500 : 60000);
      T.eq = {};
      live.forEach(({ i }, k) => { T.eq[i] = r.eq[k]; });
    }
  }
  const best = T.eq ? Math.max(...Object.values(T.eq)) : 0;
  T.seats.forEach((E, i) => {
    const v = T.eq ? T.eq[i] : undefined;
    const txt = v === undefined ? '' : (v > 0 && v < 0.005 ? '<1' : v < 1 && v > 0.995 ? '>99' : Math.round(v * 100)) + '%';
    if (E.eq.textContent !== txt) E.eq.textContent = txt;
    E.eq.classList.toggle('lead', v !== undefined && v === best && v > 0);
    E.eq.classList.toggle('dead', v === 0);
  });
}

// the countdown under the acting player's name
setInterval(() => {
  const turn = App.st?.hand?.turn;
  if (!turn || !turn.deadline) return;
  const E = T.seats[turn.seat];
  if (!E) return;
  const left = turn.deadline - (Date.now() + App.dt);
  E.bar.style.transform = `scaleX(${clamp(left / turn.total, 0, 1)})`;
  E.secs.textContent = Math.max(0, Math.ceil(left / 1000)) + 's';
  if (turn.seat === App.st.me.seat && left < 5000 && left > 4850) sfx('turn');
}, 150);

function renderMid(s) {
  const h = s.hand, t = s.table;
  $('#pot').hidden = !(h && h.pot > 0);
  if (h) {
    $('#potV').textContent = fmt(h.pot);
    $('#potS').textContent = h.pots && h.pots.length > 1 ? h.pots.map((p, i) => (i ? 'side ' : 'main ') + fmt(p.v)).join(' · ') : h.bomb ? 'bomb pot' : '';
  }
  // boards
  const box = $('#boards');
  const lists = h ? h.boards.map((b) => [...b]) : [];
  const marks = lists.map((b) => b.map(() => ''));
  if (h?.rabbit && lists[0]) for (const c of h.rabbit) { lists[0].push(c); marks[0].push('rabbit'); }
  while (T.boards.length > lists.length) T.boards.pop().remove();
  while (T.boards.length < lists.length) { const row = el('div', { class: 'board' }); T.boards.push(row); box.append(row); }
  lists.forEach((b, i) => syncCards(T.boards[i], b, marks[i]));
  box.classList.toggle('two', lists.length > 1);

  // centre note: who we are waiting for
  const n = $('#note');
  n.replaceChildren();
  n.classList.toggle('low', !!h);
  n.classList.remove('vote');
  $('#felt').classList.toggle('voting', !!h?.vote);
  if (h?.vote) {
    const mine = s.me.seat in h.vote.v, voted = mine && h.vote.v[s.me.seat] !== null;
    n.classList.add('vote');
    n.append(el('div', { class: 'ask' }, 'Run it twice?'));
    if (mine && !voted) n.append(el('div', { class: 'yn' }, el('button', { class: 'btn', type: 'button', onclick: () => send({ t: 'rit', yes: true }) }, 'Yes, twice'), el('button', { class: 'btn ghost', type: 'button', onclick: () => send({ t: 'rit', yes: false }) }, 'No, once')));
    else n.append(el('div', { class: 'sub' }, mine ? 'Waiting for the other player…' : 'The all-in players are deciding.'));
    return;
  }
  if (h) return;
  if (t.shuffling) return void n.append(el('div', { class: 'sub' }, 'Sealing and cutting the deck…'));
  const ready = s.seats.filter((x) => x && !x.out && x.stack > 0).length;
  if (!t.running || t.paused) {
    if (s.me.host) {
      n.append(el('button', { class: 'btn big', type: 'button', disabled: ready < 2, onclick: () => send({ t: 'host', a: t.paused ? 'resume' : 'start' }) }, t.paused ? 'Resume game' : 'Start game'));
      if (t.paused && t.short) n.append(el('div', { class: 'sub' }, ready < 2 ? 'Someone is out of chips. Add chips or edit stacks (click a player), then resume.' : 'Everyone has chips. Resume when you are ready.'));
      else if (ready < 2) n.append(el('div', { class: 'sub' }, s.me.seat < 0 ? 'Pick a seat, then send this link to your friends. The game needs two players with chips.' : 'Waiting for a second player with chips. Send this link to your friends.'), inviteBox());
    } else n.append(el('div', { class: 'sub' }, t.paused ? (t.short ? 'Waiting for the host to resume the game.' : 'The host paused the game.') : s.me.seat < 0 ? 'Pick an open seat to join.' : 'Waiting for the host to start the game.'));
  } else if (ready < 2) n.append(el('div', { class: 'sub' }, 'Waiting for another player with chips…'));
}

function renderReqs(s) {
  const box = $('#reqs');
  const frozen = s.table.paused && !!s.hand && s.hand.phase !== 'done'; // paused in the middle of a hand
  const sig = JSON.stringify([s.reqs, s.table.modeVote, s.me.req, s.me.uid, s.me.host, frozen, s.cfg.cents, s.seats.map((x) => x && x.uid)]);
  if (sig === T.sigR) return; // unchanged: keep whatever the host is typing
  T.sigR = sig;
  box.replaceChildren();
  if (frozen) {
    box.append(el('div', { class: 'req hold' }, el('span', {}, el('b', {}, 'Paused.'), ' The clock is stopped and nobody can act.'), el('span', { class: 'sp' }),
      s.me.host ? el('button', { class: 'btn sm', type: 'button', id: 'resumeMid', onclick: () => send({ t: 'host', a: 'resume' }) }, 'Resume game') : el('span', { class: 'wait' }, 'Waiting for the host')));
  }
  for (const r of s.reqs) {
    const amt = el('input', { class: 'amt', type: 'text', inputmode: 'decimal', value: fromUnits(r.amount), 'aria-label': `Chips for ${r.name}`, title: 'Change the amount before you approve' });
    const approve = () => { const v = toUnits(amt.value); if (!(v > 0)) return toast('Enter a chip amount.', 'bad'); send({ t: 'host', a: 'approve', uid: r.uid, amount: v }); };
    amt.addEventListener('keydown', (e) => { if (e.key === 'Enter') approve(); e.stopPropagation(); });
    box.append(el('div', { class: 'req' },
      el('span', {}, el('b', {}, r.name), r.kind === 'seat' ? ` wants seat ${r.seat + 1} with` : ' wants to add'), amt,
      el('span', { class: 'sp' }),
      el('button', { class: 'btn sm', type: 'button', onclick: approve }, 'Approve'),
      el('button', { class: 'btn sm ghost', type: 'button', onclick: () => send({ t: 'host', a: 'deny', uid: r.uid }) }, 'Deny')));
  }
  const mv = s.table.modeVote;
  if (mv) {
    const what = mv.want ? 'make this game count toward your records' : 'play just for fun, with nothing recorded';
    const waiting = s.seats.filter((x) => x && mv.v[x.uid] === null).map((x) => x.name);
    if (mv.v[s.me.uid] === null) {
      box.append(el('div', { class: 'req ask-mode' },
        el('span', {}, el('b', {}, mv.by), ` wants to ${what}. It only happens if everyone at the table agrees.`),
        el('span', { class: 'sp' }),
        el('button', { class: 'btn sm', type: 'button', onclick: () => send({ t: 'modeVote', yes: true }) }, 'Agree'),
        el('button', { class: 'btn sm ghost', type: 'button', onclick: () => send({ t: 'modeVote', yes: false }) }, 'No')));
    } else box.append(el('div', { class: 'req' }, el('span', {}, el('b', {}, mv.by), ` wants to ${what}. Waiting for ${waiting.join(', ') || 'the table'}…`)));
  }
  if (s.me.req) {
    box.append(el('div', { class: 'req' }, el('span', {}, s.me.req.kind === 'seat' ? 'Waiting for the host to approve your seat…' : 'Waiting for the host to approve your chips…'), el('span', { class: 'sp' }),
      el('button', { class: 'btn sm ghost', type: 'button', onclick: () => send({ t: 'cancel' }) }, 'Cancel')));
  }
}

// ------------------------------------------------------------------ table: your controls

const act = (a, v) => { send({ t: 'act', a, v }); $('#actions').style.pointerEvents = 'none'; setTimeout(() => { $('#actions').style.pointerEvents = ''; }, 600); };

/** If a pre-selected action still applies now that it is our turn, play it. */
function runPre(s) {
  const my = s.my, p = App.pre;
  if (!p || !my || my.toCall === undefined) return false;
  App.pre = null;
  if (p === 'cf') { act(my.canCheck ? 'check' : 'fold'); return true; }
  if (p.call !== undefined && p.call === my.toCall) { act(my.toCall ? 'call' : 'check'); return true; }
  T.sigA = '';
  renderHud(s);
  return false;
}

function renderHud(s) {
  const me = s.me.seat, mine = me >= 0 ? s.seats[me] : null, h = s.hand, my = s.my, c = s.cfg;

  // seat controls
  const ctl = [];
  if (mine) {
    const away = mine.out || mine.sitNext;
    ctl.push(['sit', away ? 'I’m back' : 'Sit out next hand', away]);
    if (c.straddle) ctl.push(['straddle', 'Straddle', mine.straddle]);
    if (h && mine.inHand && !mine.folded && h.phase !== 'done' && c.showLive && mine.desc === undefined && (T.shown[h.no] || 0) !== (1 << (mine.cards || []).length) - 1) ctl.push(['show', 'Show a card', false]);
    ctl.push(['chips', mine.stack === 0 && !mine.inHand ? 'Rebuy' : 'Add chips', false]);
    ctl.push(['leave', mine.leaving ? 'Leaving after this hand' : 'Stand up', false]);
  }
  const sigC = JSON.stringify(ctl);
  if (sigC !== T.sigC) {
    T.sigC = sigC;
    $('#seatctl').replaceChildren(...ctl.map(([k, label, on]) => el('button', { class: 'sc', type: 'button', 'aria-pressed': k === 'sit' || k === 'straddle' ? String(!!on) : null, onclick: () => {
      if (k === 'sit') send({ t: 'sitout', v: !on });
      else if (k === 'straddle') send({ t: 'straddle', v: !on });
      else if (k === 'show') showCardModal();
      else if (k === 'chips') chipsModal();
      else if (k === 'leave') leaveModal();
    } }, label)));
  }

  let mode = 'idle';
  if (h && mine?.inHand && !(s.table.paused && h.phase !== 'done')) {
    if (h.phase === 'done') mode = 'post';
    else if (my && my.toCall !== undefined && h.toAct === me) mode = 'act';
    else if (!mine.folded && !mine.allIn && h.toAct >= 0 && h.phase !== 'runout') mode = 'pre'; // only while someone else is thinking
  }
  $('#hud').classList.toggle('acting', mode === 'act');
  const owe = h && mine ? Math.min(Math.max(0, h.cur - (mine.bet || 0)), mine.stack) : 0;
  const sig = mode === 'act' ? ['act', h.no, h.phase, my.toCall, my.min, my.max, my.canRaise, my.canCheck, my.pot, App.prefs.bb].join()
    : mode === 'pre' ? ['pre', h.no, h.phase, owe, JSON.stringify(App.pre), App.prefs.bb].join()
      : mode === 'post' ? ['post', h.no, h.canRabbit, T.shown[h.no] || 0, (mine.cards || []).join()].join() : 'idle';
  if (sig === T.sigA) return;
  T.sigA = sig;
  const box = $('#actions');
  box.replaceChildren();
  box.style.pointerEvents = '';

  if (mode === 'act') {
    const allIn = mine.bet + mine.stack;
    if (my.canRaise) {
      App.raiseTo = my.min;
      const potTo = (f) => clamp(Math.round(my.cur + f * (my.pot + my.need)), my.min, my.max);
      const range = el('input', { type: 'range', min: my.min, max: my.max, step: 1, value: my.min, 'aria-label': 'Bet size' });
      const amt = el('input', { type: 'text', inputmode: 'decimal', id: 'raiseAmt', value: fromUnits(my.min), 'aria-label': 'Bet amount' });
      const go = el('button', { class: 'ab raise', type: 'button' });
      const paint = () => {
        const v = App.raiseTo;
        go.replaceChildren(v >= allIn ? 'All in' : my.cur === 0 ? 'Bet' : 'Raise to', el('small', {}, fmt(v)), el('kbd', {}, 'R'));
      };
      const set = (v, from) => {
        App.raiseTo = clamp(v, my.min, my.max);
        if (from !== 'range') range.value = App.raiseTo;
        if (from !== 'amt') amt.value = fromUnits(App.raiseTo);
        paint();
      };
      range.addEventListener('input', () => set(Number(range.value), 'range'));
      amt.addEventListener('input', () => { const v = toUnits(amt.value); if (Number.isFinite(v)) set(v, 'amt'); });
      amt.addEventListener('blur', () => { amt.value = fromUnits(App.raiseTo); });
      amt.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); act('raise', App.raiseTo); } });
      go.addEventListener('click', () => act('raise', App.raiseTo));
      const presets = [['Min', my.min], ['½ pot', potTo(0.5)], ['¾ pot', potTo(0.75)], ['Pot', potTo(1)], [c.variant === 'plo' ? 'Max' : 'All in', my.max]];
      const step = c.bb; // one big blind per press
      box.append(el('div', { class: 'sizing' },
        el('div', { class: 'presets' }, presets.map(([label, v]) => el('button', { type: 'button', onclick: () => set(v) }, label))),
        el('div', { class: 'amt' },
          el('button', { class: 'stepb', type: 'button', 'aria-label': 'Smaller bet, one big blind', onclick: () => set(App.raiseTo - step) }, '−'),
          range,
          el('button', { class: 'stepb', type: 'button', 'aria-label': 'Bigger bet, one big blind', onclick: () => set(App.raiseTo + step) }, '+'),
          amt)));
      const row = el('div', { class: 'abtns' });
      if (!my.canCheck) row.append(el('button', { class: 'ab stop', type: 'button', onclick: () => act('fold') }, 'Fold', el('kbd', {}, 'F')));
      row.append(my.canCheck ? el('button', { class: 'ab go', type: 'button', onclick: () => act('check') }, 'Check', el('kbd', {}, 'C'))
        : el('button', { class: 'ab go', type: 'button', onclick: () => act('call') }, my.toCall >= mine.stack ? 'Call all in' : 'Call', el('small', {}, fmt(my.toCall)), el('kbd', {}, 'C')));
      row.append(go);
      box.append(row);
      paint();
    } else {
      const row = el('div', { class: 'abtns' });
      if (!my.canCheck) row.append(el('button', { class: 'ab stop', type: 'button', onclick: () => act('fold') }, 'Fold', el('kbd', {}, 'F')));
      row.append(my.canCheck ? el('button', { class: 'ab go', type: 'button', onclick: () => act('check') }, 'Check', el('kbd', {}, 'C'))
        : el('button', { class: 'ab go', type: 'button', onclick: () => act('call') }, my.toCall >= mine.stack ? 'Call all in' : 'Call', el('small', {}, fmt(my.toCall)), el('kbd', {}, 'C')));
      box.append(row);
    }
  } else if (mode === 'pre') {
    const pre = App.pre;
    const toggle = (v) => { App.pre = JSON.stringify(App.pre) === JSON.stringify(v) ? null : v; T.sigA = ''; renderHud(App.st); };
    box.append(el('div', { class: 'abtns' },
      el('button', { class: 'ab pre', type: 'button', 'aria-pressed': String(pre === 'cf'), onclick: () => toggle('cf') }, owe ? 'Fold when it’s my turn' : 'Check / fold'),
      el('button', { class: 'ab pre', type: 'button', 'aria-pressed': String(pre?.call === owe), onclick: () => toggle({ call: owe }) }, owe ? `Call ${fmt(owe)}` : 'Check')));
  } else if (mode === 'post') {
    const row = el('div', { class: 'abtns' });
    const shown = T.shown[h.no] || 0, full = (1 << (mine.cards || []).length) - 1;
    const publicly = mine.desc !== undefined || h.allIn; // already face up for everyone
    const show = (mask) => { T.shown[h.no] = shown | mask; send({ t: 'show', mask }); T.sigA = ''; renderHud(App.st); };
    if (!publicly && mine.cards && shown !== full) {
      row.append(el('button', { class: 'ab pre', type: 'button', onclick: () => show(full) }, 'Show my hand'));
      if (mine.cards.length === 2) mine.cards.forEach((cd, k) => { if (cd && !((shown >> k) & 1)) row.append(el('button', { class: 'ab pre', type: 'button', onclick: () => show(1 << k) }, 'Show ' + cardText(cd))); });
    }
    if (h.canRabbit) row.append(el('button', { class: 'ab pre', type: 'button', onclick: () => send({ t: 'rabbit' }) }, 'Rabbit hunt'));
    if (row.children.length) box.append(row);
  }
}

addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#modal').hidden) return closeModal();
  if (!App.prefs.keys || $('#table').hidden || !$('#modal').hidden || e.metaKey || e.ctrlKey || e.altKey) return;
  const tag = document.activeElement?.tagName;
  if ((tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') && document.activeElement.id !== 'raiseAmt') return;
  const s = App.st, my = s?.my;
  if (!my || my.toCall === undefined || s.hand?.toAct !== s.me.seat) return;
  const k = e.key.toLowerCase();
  if (document.activeElement?.id === 'raiseAmt' && k !== 'f' && k !== 'c') return;
  if (k === 'f' && !my.canCheck) { e.preventDefault(); act('fold'); }
  else if (k === 'c' || k === 'k') { e.preventDefault(); act(my.canCheck ? 'check' : 'call'); }
  else if (k === 'r' && my.canRaise) { e.preventDefault(); const a = $('#raiseAmt'); a?.focus(); a?.select(); }
});

// ------------------------------------------------------------------ log + chat

function renderFeed(reset) {
  const box = $('#feed');
  if (App.feed.length > 500) App.feed.splice(0, App.feed.length - 500);
  const stick = reset || box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const from = reset ? 0 : Number(box.dataset.n || 0);
  if (reset || from > App.feed.length) box.replaceChildren();
  const start = reset || from > App.feed.length ? Math.max(0, App.feed.length - 150) : from;
  for (let i = start; i < App.feed.length; i++) box.append(feedLine(App.feed[i]));
  box.dataset.n = App.feed.length;
  while (box.children.length > 220) box.firstChild.remove();
  if (stick) box.scrollTop = box.scrollHeight;
}
const feedLine = (e) => (e.c ? el('div', { class: 'c' }, e.uid && e.uid !== App.st?.me.uid ? el('b', { class: 'who', role: 'button', tabindex: 0, onclick: () => profileModal(e.uid, e.name) }, e.name) : el('b', {}, e.name), e.m) : el('div', { class: 'l k-' + e.k }, e.m));

$('#chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const i = $('#chatIn');
  if (i.value.trim()) send({ t: 'chat', m: i.value });
  i.value = '';
});
$('#chatBtn').addEventListener('click', () => { $('#dock').classList.toggle('open'); renderFeed(true); });
$('#dockClose').addEventListener('click', () => $('#dock').classList.remove('open'));
$('#logBtn').addEventListener('click', () => {
  const box = el('div', { class: 'feed', style: 'max-height:60dvh;background:var(--ink);border-radius:12px;padding:10px 12px' }, App.feed.filter((e) => !e.c).map(feedLine));
  modal('Hand log', [box, el('div', { class: 'foot' }, el('button', { class: 'btn ghost', type: 'button', onclick: () => copy(App.feed.filter((e) => !e.c).map((e) => e.m).join('\n'), 'Log copied.') }, 'Copy log'))], { wide: true });
  box.scrollTop = box.scrollHeight;
});

// ------------------------------------------------------------------ modals

function modal(title, body, opts = {}) {
  const sheet = $('#sheet');
  sheet.className = 'sheet' + (opts.wide ? ' wide' : '');
  sheet.replaceChildren(el('h3', {}, el('span', {}, title), el('button', { class: 'x', type: 'button', 'aria-label': 'Close', onclick: closeModal }, '×')), ...[].concat(body).filter(Boolean));
  $('#modal').hidden = false;
  App.modalKind = opts.kind || null;
  if (!opts.keepFocus) sheet.querySelector('[autofocus]')?.focus();
}
function closeModal() { $('#modal').hidden = true; App.modalKind = null; }
$('#modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal') closeModal(); });

async function copy(text, done) {
  try { await navigator.clipboard.writeText(text); toast(done); } catch {
    const i = el('input', { type: 'text', value: text, readonly: true });
    modal('Copy this', [i]);
    i.select();
  }
}
const inviteUrl = () => location.origin + '/t/' + App.tid;
/** The table's link with a copy button, shown on the felt while the table waits for players. */
function inviteBox() {
  return el('div', { class: 'invite' }, el('span', { class: 'url' }, inviteUrl().replace(/^https?:\/\//, '')),
    el('button', { class: 'btn sm', type: 'button', id: 'copyInvite', onclick: () => copy(inviteUrl(), 'Invite link copied. Send it to your friends.') }, 'Copy link'));
}
$('#inviteBtn').addEventListener('click', () => copy(location.origin + '/t/' + App.tid, 'Invite link copied. Send it to your friends.'));

function seatClick(i) {
  const s = App.st, d = s.seats[i];
  if (d) { if (s.me.host || d.uid !== s.me.uid) playerModal(i); return; }
  if (s.me.seat >= 0) return;
  if (s.me.req) return toast('Your request is with the host.');
  const c = s.cfg;
  const name = el('input', { type: 'text', maxlength: 20, value: LS.get('name', '') || s.me.name || '', autofocus: true });
  const amt = el('input', { type: 'text', inputmode: 'decimal', value: fromUnits(clamp(c.bb * 100, c.minBuyIn, c.maxBuyIn)) });
  const direct = s.me.host || !c.approval;
  modal(`Seat ${i + 1}`, el('form', { class: 'signin', onsubmit: (e) => {
    e.preventDefault();
    const v = toUnits(amt.value);
    if (!(v >= c.minBuyIn && v <= c.maxBuyIn)) return toast(`Buy in for between ${fmtChips(c.minBuyIn)} and ${fmtChips(c.maxBuyIn)}.`, 'bad');
    LS.set('name', name.value.trim());
    send({ t: 'seat', seat: i, amount: v, name: name.value });
    closeModal();
  } },
  field('Name at the table', name, 'seatName'),
  field(`Buy-in (${fmtChips(c.minBuyIn)} to ${fmtChips(c.maxBuyIn)})`, amt, 'seatAmount'),
  el('p', {}, (direct ? 'Your buy-in goes on tonight’s ledger. ' : 'The host approves each buy-in, then it goes on tonight’s ledger. ')
    + (s.table.ranked ? 'This game counts: sitting down means your results here go on your lifetime record and head-to-head.' : 'This game is just for fun: nothing here touches your lifetime record.')),
  el('div', { class: 'foot' }, el('button', { class: 'btn', type: 'submit' }, direct ? 'Sit down' : 'Ask to sit'))));
}

/** Turn one or both of your cards face up for the whole table, while the hand is still going. */
function showCardModal() {
  const s = App.st, h = s.hand, mine = s.seats[s.me.seat];
  if (!h || !mine?.cards) return;
  const shown = T.shown[h.no] || 0, full = (1 << mine.cards.length) - 1;
  const show = (mask) => { T.shown[h.no] = (T.shown[h.no] || 0) | mask; send({ t: 'show', mask }); closeModal(); T.sigC = ''; renderHud(App.st); };
  modal('Show a card', [
    el('p', {}, 'Everyone at the table sees it straight away, and it stays face up for the rest of the hand.'),
    el('div', { class: 'foot', style: 'justify-content:flex-start' },
      mine.cards.map((cd, k) => (cd && !((shown >> k) & 1) ? el('button', { class: 'btn ghost', type: 'button', onclick: () => show(1 << k) }, 'Show ' + cardText(cd)) : null)),
      el('button', { class: 'btn', type: 'button', onclick: () => show(full) }, 'Show my whole hand')),
  ]);
}

function chipsModal() {
  const s = App.st, c = s.cfg, mine = s.seats[s.me.seat];
  if (!mine) return;
  const room = c.maxBuyIn - mine.stack - (mine.pend || 0);
  if (room <= 0) return toast(`You are already at the table maximum of ${fmtChips(c.maxBuyIn)}.`);
  const amt = el('input', { type: 'text', inputmode: 'decimal', value: fromUnits(Math.min(room, Math.max(c.minBuyIn, c.bb * 100))), autofocus: true });
  const direct = s.me.host || !c.approval;
  modal(mine.stack === 0 ? 'Rebuy' : 'Add chips', el('form', { class: 'signin', onsubmit: (e) => {
    e.preventDefault();
    const v = toUnits(amt.value);
    if (!(v > 0)) return toast('Enter an amount.', 'bad');
    send({ t: 'chips', amount: v });
    closeModal();
  } },
  field(`Amount (up to ${fmtChips(room)})`, amt, 'chipsAmount'),
  el('p', {}, `${direct ? 'Added' : 'Once the host approves, added'} ${mine.inHand ? 'when this hand ends' : 'right away'}, and recorded as another buy-in.`),
  el('div', { class: 'foot' }, el('button', { class: 'btn', type: 'submit' }, direct ? 'Add chips' : 'Ask the host'))));
}

function leaveModal() {
  const s = App.st, mine = s.seats[s.me.seat];
  if (!mine) return;
  modal('Stand up?', [
    el('p', {}, `You cash out ${mine.inHand ? 'whatever you have when this hand ends' : fmtChips(mine.stack)}. It is recorded on the ledger${s.table.ranked ? ' and in your lifetime results' : ''}. You can sit back down any time with a new buy-in.`),
    el('div', { class: 'foot' }, el('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Stay'), el('button', { class: 'btn danger', type: 'button', onclick: () => { send({ t: 'leave' }); closeModal(); } }, 'Stand up')),
  ]);
}

/** A player's profile, as you see it: who they are and your own record against them. Nobody else sees that record. */
async function profileBody(uid, name) {
  let p = null;
  try { p = await api('/api/vs/' + uid); } catch { /* shown as unavailable */ }
  if (!p) return [el('p', {}, 'This profile is not available right now.')];
  const vs = p.vs;
  const tile = (v, label, cls) => el('div', { class: 'tile' }, el('b', { class: cls || '' }, v), el('span', {}, label));
  const day = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const body = [el('div', { class: 'prof' }, avatar(p), el('div', {},
    el('div', { class: 'pn' }, p.name),
    el('div', { class: 'ps' }, [p.username ? '@' + p.username : null, p.since ? 'playing since ' + day(p.since) : null].filter(Boolean).join(' · '))))];
  if (p.self) return body;
  body.push(el('h4', {}, 'You against ' + (name || p.name)));
  body.push(vs.hands
    ? el('div', { class: 'tiles' },
      tile(life(vs.net, true), vs.net < 0 ? 'you are down against them' : 'you are up against them', vs.net < 0 ? 'neg' : vs.net > 0 ? 'pos' : ''),
      tile(`${vs.w}–${vs.l}`, 'hands you won–lost to each other'),
      tile(vs.hands.toLocaleString(), 'counted hands together'))
    : el('p', {}, 'No counted hands against each other yet.'));
  if (p.nights.length) {
    body.push(el('h4', {}, 'Nights you both played'));
    for (const n of p.nights) {
      body.push(el('div', { class: 'sess' },
        el('div', { class: 'when' }, `${day(n.end)} · ${n.name}`, n.counted === 'none' ? el('span', { class: 'stag fun' }, 'just for fun') : n.counted === 'some' ? el('span', { class: 'stag' }, 'partly counted') : null),
        el('div', { class: 'pills' },
          el('span', { class: 'pill ' + (n.me < 0 ? 'neg' : n.me > 0 ? 'pos' : '') }, el('i', {}, 'You'), life(n.me, true)),
          el('span', { class: 'pill ' + (n.them < 0 ? 'neg' : n.them > 0 ? 'pos' : '') }, el('i', {}, p.name), life(n.them, true)))));
    }
  }
  body.push(el('p', {}, `Only you and ${p.name} can see your record against each other. Hands played just for fun are left out.`));
  return body;
}
async function profileModal(uid, name) {
  // someone sitting at this table: open the seat view, which adds the host tools
  const st = App.st, i = !$('#table').hidden && st ? st.seats.findIndex((x) => x && x.uid === uid) : -1;
  if (i >= 0) return playerModal(i);
  modal('Profile', await profileBody(uid, name));
}

async function playerModal(i) {
  const s = App.st, d = s.seats[i], host = s.me.host, self = d.uid === s.me.uid;
  const body = await profileBody(d.uid, d.name);
  if (host) {
    const stack = el('input', { type: 'text', inputmode: 'decimal', value: fromUnits(d.stack + (d.pend || 0)) });
    const hostAct = (o) => { send({ t: 'host', uid: d.uid, ...o }); closeModal(); };
    body.push(
      el('h4', {}, 'Host tools'),
      el('p', {}, `Stack ${fmtChips(d.stack)}${d.pend ? ` (${d.pend > 0 ? '+' : '−'}${fmtChips(Math.abs(d.pend))} after this hand)` : ''}. Chips you add count as a buy-in for them; chips you remove count as a cash-out.`),
      el('form', { class: 'row2', style: 'align-items:end', onsubmit: (e) => { e.preventDefault(); const v = toUnits(stack.value); if (!(v >= 0)) return toast('Enter a stack size.', 'bad'); hostAct({ a: 'stack', v }); } },
        field('Set stack to', stack, 'setStack'), el('button', { class: 'btn', type: 'submit' }, 'Update stack')),
      el('div', { class: 'foot' },
        !self ? el('button', { class: 'btn ghost', type: 'button', onclick: () => hostAct({ a: 'transfer' }) }, 'Make host') : null,
        !d.out ? el('button', { class: 'btn ghost', type: 'button', onclick: () => hostAct({ a: 'away' }) }, 'Sit them out') : null,
        el('button', { class: 'btn danger', type: 'button', onclick: () => hostAct({ a: 'kick' }) }, 'Remove from table')));
  }
  modal('Profile', body);
}

/** For the record or just for fun: explain it, and let a seated player ask the table to switch. */
function modeModal() {
  const s = App.st, t = s.table, seated = s.seats.filter(Boolean).length;
  const want = !(t.rankedNext ?? t.ranked);
  const can = s.me.seat >= 0 || (s.me.host && !seated);
  const alone = seated <= 1;
  modal(t.ranked ? 'This game counts' : 'Just for fun', [
    el('p', {}, t.ranked
      ? 'Every hand here goes on each player’s lifetime results and on your head-to-head records against each other.'
      : 'Nothing here is recorded: no lifetime results, no head-to-head. Tonight’s ledger still keeps score so you can settle up.'),
    t.rankedNext !== null && t.rankedNext !== undefined ? el('p', {}, t.rankedNext ? 'Everyone agreed to make it count from the next hand.' : 'Everyone agreed to play just for fun from the next hand.') : null,
    el('p', {}, 'Switching takes a yes from every player sitting at the table. If anyone says no, or does not answer in 30 seconds, it stays as it is.'),
    el('div', { class: 'foot' },
      el('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Close'),
      can && !t.modeVote ? el('button', { class: 'btn', type: 'button', id: 'modeAsk', onclick: () => { send({ t: 'mode', want }); closeModal(); } },
        alone ? (want ? 'Make it count' : 'Play just for fun') : (want ? 'Ask the table to make it count' : 'Ask the table to play for fun')) : null),
    !can ? el('p', {}, 'Take a seat to ask the table to switch.') : null,
  ]);
}
$('#modeBtn').addEventListener('click', modeModal);

function settle(rows) {
  const owes = rows.filter((r) => r.net < 0).map((r) => ({ n: r.name, v: -r.net })).sort((a, b) => b.v - a.v);
  const gets = rows.filter((r) => r.net > 0).map((r) => ({ n: r.name, v: r.net })).sort((a, b) => b.v - a.v);
  const out = [];
  let i = 0, j = 0;
  while (i < owes.length && j < gets.length) {
    const v = Math.min(owes[i].v, gets[j].v);
    out.push([owes[i].n, gets[j].n, v]);
    owes[i].v -= v; gets[j].v -= v;
    if (!owes[i].v) i++;
    if (!gets[j].v) j++;
  }
  return out;
}

function ledgerModal() {
  const s = App.st, rows = [...s.ledger].sort((a, b) => b.net - a.net);
  const body = [];
  if (!rows.length) body.push(el('p', {}, 'Nobody has bought in yet. Every buy-in, top-up and cash-out of this session appears here.'));
  else {
    body.push(el('div', { class: 'scroll-x' }, el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {}, ['Player', 'Bought in', 'Cashed out', 'Stack', 'Result'].map((x) => el('th', {}, x)))),
      el('tbody', {}, rows.map((r) => el('tr', { class: r.uid === s.me.uid ? 'me' : '' },
        el('td', {}, r.uid === s.me.uid ? r.name : el('button', { class: 'who-link', type: 'button', onclick: () => profileModal(r.uid, r.name) }, r.name)), el('td', {}, fmtChips(r.in)), el('td', {}, fmtChips(r.out)), el('td', {}, fmtChips(r.stack)),
        el('td', { class: r.net < 0 ? 'neg' : r.net > 0 ? 'pos' : '' }, (r.net > 0 ? '+' : r.net < 0 ? '−' : '') + fmtChips(Math.abs(r.net)))))))));
    const pay = settle(rows);
    if (pay.length) body.push(el('h4', {}, 'If you settle up now'), el('div', { class: 'pills' }, pay.map(([a, b, v]) => el('span', { class: 'pill' }, el('i', {}, `${a} pays ${b}`), fmtChips(v)))));
    body.push(el('p', {}, 'Stacks are as of the last finished hand. The app only keeps score; it never moves money.' + (s.table.ranked ? '' : ' This game is just for fun, so none of it goes on lifetime records.')));
  }
  body.push(el('div', { class: 'foot' },
    rows.length ? el('button', { class: 'btn ghost', type: 'button', onclick: () => copy(['Player,Bought in,Cashed out,Stack,Result', ...rows.map((r) => [JSON.stringify(r.name), r.in, r.out, r.stack, r.net].map((x) => (typeof x === 'number' && s.cfg.cents ? (x / 100).toFixed(2) : x)).join(','))].join('\n'), 'Ledger copied as CSV.') }, 'Copy as CSV') : null,
    s.me.host && rows.length ? el('button', { class: 'btn danger', type: 'button', onclick: endSessionModal }, 'End session…') : null));
  modal('Ledger', body, { wide: true, kind: 'ledger', keepFocus: true });
}
$('#ledgerBtn').addEventListener('click', ledgerModal);

function endSessionModal() {
  const audit = el('input', { type: 'checkbox' });
  modal('End the session?', [
    el('p', {}, 'Everyone is cashed out at their current stack, the night is filed under recent sessions, and the ledger starts fresh next time. Only hands played while the game counted go on lifetime records. The table and its link stay.'),
    el('label', { class: 'check' }, audit, el('span', {}, 'Also publish every hand’s deck seed for a full audit. This reveals all folded cards from tonight to everyone.')),
    el('div', { class: 'foot' }, el('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Keep playing'), el('button', { class: 'btn danger', type: 'button', onclick: () => { send({ t: 'host', a: 'end', audit: audit.checked }); closeModal(); } }, 'End session')),
  ]);
}

const FIELDS = [
  ['h', 'Game'],
  ['variant', 'Game', 'select', [['nlh', 'No-Limit Hold’em'], ['plo', 'Pot-Limit Omaha']]],
  ['maxSeats', 'Seats at the table (2–10)', 'int'],
  ['h', 'Blinds and antes'],
  ['sb', 'Small blind', 'chips'], ['bb', 'Big blind', 'chips'],
  ['ante', 'Ante (0 = none)', 'chips'], ['anteType', 'Who antes', 'select', [['all', 'Everyone'], ['bb', 'Big blind only']]],
  ['straddle', 'Allow a straddle: twice the big blind from under the gun', 'bool'],
  ['h', 'Buy-ins'],
  ['minBuyIn', 'Smallest buy-in', 'chips'], ['maxBuyIn', 'Largest stack you can buy', 'chips'],
  ['approval', 'Host approves every seat and chip request', 'bool'],
  ['h', 'Clock'],
  ['decisionTime', 'Seconds to act (0 = no clock)', 'int'], ['showdownTime', 'Seconds results stay up', 'int'],
  ['timeBanks', 'Time banks each player gets (0 = none)', 'int'], ['timeBank', 'Seconds added by one time bank', 'int'],
  ['timeBankHands', 'Refill everyone’s time banks every N hands', 'int'],
  ['h', 'All-ins and showdowns'],
  ['rit', 'Run it twice', 'select', [['no', 'Off'], ['ask', 'Ask the all-in players'], ['always', 'Always']]],
  ['rabbit', 'Rabbit hunting: after a fold, players can peek at the cards that would have come', 'bool'],
  ['autoMuck', 'Beaten hands are mucked at showdown instead of shown', 'bool'],
  ['showLive', 'Players still in a hand may turn a card face up before it ends', 'bool'],
  ['h', 'Extras'],
  ['bombFreq', 'Bomb pot every N hands (0 = only when the host calls one)', 'int'], ['bombAnte', 'Bomb pot ante, in big blinds', 'int'],
  ['bombDouble', 'Bomb pots are dealt with two boards', 'bool'],
  ['bounty72', '7-2 bounty: each player pays this when 7-2 wins (0 = off)', 'chips'],
  ['beatFx', 'Roast bad beats: when three of a kind or better loses at showdown, the whole table hears about it', 'bool'],
  ['beatUrl', 'Bad beat meme to play: an https link to a GIF or MP4 (optional)', 'text'],
  ['cents', 'Count in dollars and cents (100 chips = $1.00)', 'bool'],
];

function optionsModal(tab = 'game') {
  const s = App.st, c = s.cfg, host = s.me.host;
  const tabs = el('div', { class: 'tabs', role: 'tablist' }, [['game', 'Game'], ['me', 'My display'], host ? ['host', 'Host tools'] : null].filter(Boolean).map(([k, label]) =>
    el('button', { type: 'button', role: 'tab', 'aria-selected': String(k === tab), onclick: () => optionsModal(k) }, label)));
  const body = [tabs];

  if (tab === 'game') {
    const inputs = {};
    const grid = [];
    let pair = [];
    const flush = () => { if (pair.length) grid.push(el('div', { class: 'row2' }, pair)); pair = []; };
    for (const [key, label, kind, options] of FIELDS) {
      if (key === 'h') { flush(); grid.push(el('h4', {}, label)); continue; }
      if (kind === 'bool') {
        flush();
        const locked = key === 'cents' && (s.ledger.length > 0 || s.seats.some(Boolean));
        inputs[key] = el('input', { type: 'checkbox', id: 'cfg-' + key, checked: !!c[key], disabled: !host || locked });
        grid.push(el('label', { class: 'check' }, inputs[key], el('span', {}, label + (locked && host ? ' — end the session to switch' : ''))));
        continue;
      }
      if (kind === 'text') {
        flush();
        inputs[key] = el('input', { type: 'text', inputmode: 'url', maxlength: 300, placeholder: 'https://…', value: c[key] || '', disabled: !host });
        grid.push(field(label, inputs[key], 'cfg-' + key));
        continue;
      }
      if (kind === 'select') inputs[key] = el('select', { disabled: !host }, options.map(([v, t]) => el('option', { value: v, selected: c[key] === v }, t)));
      else inputs[key] = el('input', { type: 'text', inputmode: kind === 'chips' ? 'decimal' : 'numeric', value: kind === 'chips' ? fromUnits(c[key]) : String(c[key]), disabled: !host });
      pair.push(field(label, inputs[key], 'cfg-' + key));
      if (pair.length === 2) flush();
    }
    flush();
    body.push(el('form', { class: 'signin', onsubmit: (e) => {
      e.preventDefault();
      const cfg = {};
      for (const [key, , kind] of FIELDS) {
        if (key === 'h') continue;
        const i = inputs[key];
        // amounts are read in the unit the form is being saved in: dollars if "cents" is ticked
        const money = (str) => { const n = parseFloat(String(str).replace(/[$,\s]/g, '')); return Number.isFinite(n) ? Math.round(inputs.cents.checked ? n * 100 : n) : NaN; };
        cfg[key] = kind === 'bool' ? i.checked : kind === 'select' || kind === 'text' ? i.value : kind === 'chips' ? money(i.value) : parseInt(i.value, 10);
        if (kind === 'text' && i.value.trim() && !/^https:\/\/\S+$/.test(i.value.trim())) { i.focus(); return toast('The meme link has to start with https://', 'bad'); }
        if (kind !== 'bool' && kind !== 'select' && kind !== 'text' && !Number.isFinite(cfg[key])) { i.focus(); return toast('That needs a number.', 'bad'); }
      }
      send({ t: 'host', a: 'settings', cfg });
      closeModal();
      toast(s.hand ? 'Saved. New settings start with the next hand.' : 'Settings saved.');
    } }, grid, host ? el('div', { class: 'foot' }, el('button', { class: 'btn', type: 'submit' }, 'Save settings')) : el('p', {}, 'Only the host can change these.')));
  } else if (tab === 'me') {
    const pref = (key, label) => {
      const i = el('input', { type: 'checkbox', checked: !!App.prefs[key] });
      i.addEventListener('change', () => {
        App.prefs[key] = i.checked; LS.set('prefs', App.prefs);
        document.body.classList.toggle('two-color', !App.prefs.four);
        T.sigA = ''; if (App.st) renderTable(App.st);
      });
      return el('label', { class: 'check' }, i, el('span', {}, label));
    };
    body.push(pref('four', 'Four-colour deck (blue diamonds, green clubs)'), pref('bb', 'Show every amount in big blinds'), pref('sound', 'Sounds'), pref('keys', 'Keyboard shortcuts: F fold, C check or call, R raise'),
      el('p', {}, 'These only change what you see on this device.'),
      el('div', { class: 'foot', style: 'justify-content:flex-start' }, el('button', { class: 'btn ghost', type: 'button', onclick: () => { closeModal(); roast('Somebody', 'Three of a kind, Jacks', 'a runner-runner flush', { ...s.cfg, beatFx: true }); } }, 'Preview the bad beat roast')));
  } else {
    const name = el('input', { type: 'text', maxlength: 20, value: s.table.name });
    const h = (a, extra) => { send({ t: 'host', a, ...extra }); closeModal(); };
    body.push(
      el('form', { class: 'row2', style: 'align-items:end', onsubmit: (e) => { e.preventDefault(); h('rename', { name: name.value }); } }, field('Table name', name, 'tableName'), el('button', { class: 'btn ghost', type: 'submit' }, 'Rename')),
      el('div', { class: 'foot', style: 'justify-content:flex-start' },
        s.table.running && !s.table.paused ? el('button', { class: 'btn ghost', type: 'button', onclick: () => { send({ t: 'host', a: 'pause', after: true }); closeModal(); } }, 'Pause after this hand') : el('button', { class: 'btn ghost', type: 'button', onclick: () => h(s.table.paused ? 'resume' : 'start') }, s.table.paused ? 'Resume game' : 'Start game'),
        el('button', { class: 'btn ghost', type: 'button', onclick: () => h('bomb') }, s.table.bombNext ? 'Cancel the bomb pot' : 'Make the next hand a bomb pot'),
        el('button', { class: 'btn danger', type: 'button', onclick: endSessionModal }, 'End session…'),
        el('button', { class: 'btn danger', type: 'button', id: 'delTable', onclick: () => deleteTable({ id: App.tid, name: s.table.name, seated: s.seats.filter(Boolean).length }, true, () => go('/home')) }, 'Delete table…')),
      el('p', {}, 'Click any player’s name plate to change their stack, sit them out, remove them, or hand over hosting.'));
  }
  modal('Options', body, { wide: tab === 'game' });
}
$('#optBtn').addEventListener('click', () => optionsModal());
$('#pauseBtn').addEventListener('click', () => send({ t: 'host', a: App.st?.table.paused ? 'resume' : 'pause' }));

function fairModal() {
  const p = App.proof, st = fairStatus(), t = App.tally;
  const short = (x) => (x ? x.slice(0, 12) + '…' : '–');
  const facts = [];
  const fact = (k, v) => facts.push(el('dt', {}, k), el('dd', {}, v));
  if (p) {
    fact('Hand', '#' + p.no);
    fact('Deck sealed', p.witnessed ? `yes, before any seed was sent (fingerprint ${short(p.digest)})` : 'you joined mid-hand, so you saw the seals after the deal');
    if (p.cut) {
      fact('Cut by', `${p.seeds.length} player${p.seeds.length === 1 ? '' : 's'}`);
      fact('Your seed', p.seedIn === true ? `${short(p.mySeed)} is part of the cut` : p.seedIn === false ? 'not used this hand: another tab or device of yours sent one first, or it arrived late' : 'not dealt in this hand');
      fact('Cards checked', `${p.ok} matched their seal${p.bad.length ? `, ${p.bad.length} did NOT` : ''}`);
    } else fact('Cut', 'waiting for the players’ seeds');
  }
  fact('This visit', `${t.hands} hand${t.hands === 1 ? '' : 's'} finished, ${t.cards} cards checked, ${t.bad} failed, your seed in ${t.mine}`);
  if (App.audit) fact('Session audit', `${App.audit.ok} hands reproduced from published seeds${App.audit.bad ? `, ${App.audit.bad} did NOT match` : ''}${App.audit.unseen ? `, ${App.audit.unseen} you were not here for` : ''}`);
  modal('How the cards are dealt', [
    el('div', { class: 'verdict ' + (st === 'bad' ? 'bad' : st === 'ok' ? '' : 'wait') }, el('span', { class: 'shield' }), st === 'bad' ? 'A card did not match its seal. Stop and check with the host.' : st === 'ok' ? 'Every card you have seen matches the deck that was sealed before the deal.' : 'Checks start with the first card you see.'),
    el('ol', { class: 'steps' },
      el('li', {}, 'Before each hand the server shuffles with operating-system randomness and publishes 52 seals, one per card. A seal pins the card without revealing it.'),
      el('li', {}, 'Only then does every seated player’s browser send fresh randomness of its own. Together those seeds cut the deck in a way the server could not predict when it sealed it.'),
      el('li', {}, 'Cards come off the cut deck in a fixed order: hole cards around the table, then the board. Nothing can depend on how the betting goes.'),
      el('li', {}, 'Each card you see arrives with its key, and your browser checks it against the seal from step 1. Folded hands stay sealed.')),
    el('dl', { class: 'facts' }, facts),
    el('p', {}, 'What this proves: the deck was fixed before anyone acted, and neither the server nor any player could steer who got which card. What it cannot prove: that whoever runs the server is not reading its memory. That is true of every online card room, so host it somewhere neutral.'),
  ], { wide: true, kind: 'fair', keepFocus: true });
}
$('#fairBtn').addEventListener('click', fairModal);

// ------------------------------------------------------------------ go

if (window.ResizeObserver) new ResizeObserver(layout).observe($('#stage'));
addEventListener('pointerdown', () => { if (AC?.state === 'suspended') AC.resume(); }, { passive: true });
boot();
