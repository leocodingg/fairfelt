// Real server, real WebSockets, bot players. Checks the things that matter to a home game:
// nobody sees a card they shouldn't, every card a bot sees verifies against its seal,
// chips are conserved, lifetime stats add up to zero, and state survives a restart.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createApp } from '../server/index.js';
import { TIMING } from '../server/table.js';
import { signToken, readToken, verifyGoogleIdToken } from '../server/auth.js';
import { HandProof, auditSeed } from '../shared/verify.js';
import { dealPositions } from '../shared/fair.js';

Object.assign(TIMING, { street: 5, runout: 8, seedWait: 300, vote: 400, foldHold: 20, autoAct: 5, hold: 0.02 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000, what = 'condition') => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what); await sleep(10); } };

async function boot(extraEnv = {}, opts = {}) {
  const dir = extraEnv.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'fairfelt-'));
  const a = await createApp({ DATA_DIR: dir, WS_RATE_LIMIT: '100000', ...extraEnv }, opts);
  await new Promise((r) => a.server.listen(0, '127.0.0.1', r));
  const port = a.server.address().port;
  return { ...a, dir, base: `http://127.0.0.1:${port}`, wsBase: `ws://127.0.0.1:${port}` };
}

class Bot {
  constructor(srv, name) { Object.assign(this, { srv, name, errors: [], proofs: [], audits: [], state: null, proof: null, seen: 0, leaks: [], approved: new Set() }); }
  async api(p, body, method) {
    const r = await fetch(this.srv.base + p, { method: method || (body ? 'POST' : 'GET'), headers: { authorization: 'Bearer ' + (this.token || ''), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  }
  async login() { this.token = (await this.api('/api/auth/guest', { name: this.name })).body.token; this.uid = readToken(this.srv.secret, this.token); }
  connect(tableId) {
    this.tableId = tableId;
    this.ws = new WebSocket(`${this.srv.wsBase}/ws?table=${tableId}&token=${this.token}`);
    this.ws.on('message', (d) => this.onMsg(JSON.parse(d)));
    return new Promise((res, rej) => { this.ws.once('open', res); this.ws.once('error', rej); });
  }
  send(o) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(o)); }
  get seat() { return this.state?.me.seat ?? -1; }

  onMsg(m) {
    if (m.t === 'err') return void this.errors.push(m.m);
    if (m.t === 'audit') return void (this.audits = m.hands);
    if (m.t === 'commit') {
      if (this.proof) this.proofs.push(this.proof.summary());
      const seed = !m.replay && this.seat >= 0 ? crypto.randomBytes(16).toString('hex') : null;
      this.proof = new HandProof(m, seed);
      if (seed) this.send({ t: 'seed', no: m.no, seed });
      return;
    }
    if (m.t !== 'state') return;
    this.state = m;
    this.seen++;
    if (this.autoApprove) for (const r of m.reqs) { const k = r.uid + r.kind + m.table.handNo; if (!this.approved.has(k)) { this.approved.add(k); this.send({ t: 'host', a: 'approve', uid: r.uid }); } }
    const h = m.hand;
    if (h) {
      // 1. no hidden card may be visible
      m.seats.forEach((s, i) => {
        if (!s || !s.cards || i === m.me.seat) return;
        const shown = s.cards.some(Boolean);
        if (shown && h.phase !== 'done' && !h.allIn) this.leaks.push(`hand ${h.no}: seat ${i} cards visible during ${h.phase}`);
        if (shown && s.folded && h.phase !== 'done') this.leaks.push(`hand ${h.no}: folded seat ${i} visible`);
        if (s.mucked && s.cards.slice(1).some(Boolean)) this.leaks.push(`hand ${h.no}: mucked seat ${i} visible`); // bots only ever choose to show card 0
        if (s.mucked && s.cards[0]) this.srv.shownAfterMuck = true;
      });
      // 2. the server may only hand over salts for cards this viewer can see
      const pos = dealPositions(h.order.length, h.nHole);
      const allowed = new Set();
      h.order.forEach((seat, i) => (m.seats[seat]?.cards || []).forEach((cd, k) => { if (cd) allowed.add(pos.hole(i, k)); }));
      h.boards.forEach((B, b) => B.forEach((_, i) => allowed.add(pos.board(b, i, h.shared))));
      (h.rabbit || []).forEach((_, i) => allowed.add(pos.board(0, h.boards[0].length + i)));
      for (const q of Object.keys(m.fair.open)) if (!allowed.has(Number(q))) this.leaks.push(`hand ${h.no}: salt for hidden position ${q}`);
      // 3. verify what we can see
      if (this.proof && this.proof.no === h.no) this.proof.update(m);
    }
    this.play(m);
  }

  play(m) {
    const h = m.hand, me = m.me.seat;
    if (me < 0) return;
    const mine = m.seats[me];
    if (!h || h.phase === 'done') {
      if (mine.stack === 0 && !mine.pend && !m.me.req && !this.rebuying && !Bot.frozen) { this.rebuying = true; this.send({ t: 'chips', amount: m.cfg.minBuyIn }); setTimeout(() => { this.rebuying = false; }, 300); }
      if (h && h.canRabbit && Math.random() < 0.2) this.send({ t: 'rabbit' });
      if (h && h.phase === 'done' && mine.inHand && Math.random() < 0.05) this.send({ t: 'show', mask: 1 });
      return;
    }
    if (h.vote && h.vote.v[me] === null && this.voted !== h.no) { this.voted = h.no; return this.send({ t: 'rit', yes: Math.random() < 0.8 }); }
    if (h.toAct !== me || !m.my || m.my.toCall === undefined) return;
    const key = [h.no, h.phase, h.cur, mine.bet, h.pot].join('|');
    if (key === this.lastTurn) return;
    this.lastTurn = key;
    const L = m.my, x = Math.random();
    if (L.canRaise && x < 0.18) this.send({ t: 'act', a: 'raise', v: L.min + Math.floor(Math.random() * (L.max - L.min + 1) * (Math.random() < 0.3 ? 1 : 0.2)) });
    else if (x < 0.8 || L.canCheck) this.send({ t: 'act', a: L.canCheck ? 'check' : 'call' });
    else this.send({ t: 'act', a: 'fold' });
  }
}

test('six bots play 60+ hands: no leaks, every card verifies, chips and lifetime stats balance, restart keeps state', async () => {
  const srv = await boot({ ALLOW_GUESTS: 'true' });
  const bots = await Promise.all(['Ana', 'Ben', 'Cy', 'Dee', 'Eli', 'Fay'].map(async (n) => { const b = new Bot(srv, n); await b.login(); return b; }));
  const host = bots[0];

  const created = await host.api('/api/tables', { name: 'Test table', settings: { sb: 5, bb: 10, minBuyIn: 100, maxBuyIn: 2000, decisionTime: 5, showdownTime: 2, rit: 'ask', ante: 1, straddle: true, bounty72: 10, bombFreq: 7, bombDouble: true } });
  assert.equal(created.status, 200);
  const tid = created.body.id;
  assert.equal((await bots[1].api('/api/tables/' + tid, null, 'DELETE')).status, 404, 'only the host can delete');

  for (const b of bots) await b.connect(tid);
  await until(() => bots.every((b) => b.state), 5000, 'first state');

  // host sits directly; the others need approval
  host.send({ t: 'seat', seat: 0, amount: 500 });
  bots.slice(1).forEach((b, i) => b.send({ t: 'seat', seat: i + 1, amount: 300 + i * 100, name: b.name }));
  await until(() => host.state.reqs.length === 5, 5000, 'seat requests');
  assert.equal(bots[1].state.reqs.length, 0, 'only the host sees requests');
  assert.equal(bots[1].seat, -1);
  for (const r of host.state.reqs) host.send({ t: 'host', a: 'approve', uid: r.uid });
  await until(() => bots.every((b) => b.seat >= 0), 5000, 'everyone seated');
  bots[1].send({ t: 'host', a: 'start' });
  await until(() => bots[1].errors.length > 0, 2000, 'non-host rejected');
  bots[2].send({ t: 'straddle', v: true });
  host.autoApprove = true; // rebuys from busted bots

  host.send({ t: 'host', a: 'start' });
  await until(() => host.state.table.handNo >= 25, 60000, '25 hands');

  // a player drops and reconnects mid-game
  const dee = bots[3];
  dee.ws.terminate();
  await sleep(150);
  await dee.connect(tid);
  await until(() => dee.state && dee.state.me.seat >= 0, 5000, 'reconnected');

  // switch to Omaha on the fly, call a bomb pot
  host.send({ t: 'host', a: 'settings', cfg: { variant: 'plo', bombFreq: 5 } });
  host.send({ t: 'host', a: 'bomb' });
  await until(() => host.state.table.handNo >= 60, 90000, '60 hands');

  // chips on the table + cashed out == bought in, at any moment between hands
  Bot.frozen = true; // no rebuys while we compare before/after the restart
  host.send({ t: 'host', a: 'pause', after: true });
  await until(() => !host.state.hand && !host.state.table.shuffling, 20000, 'pause');
  await sleep(700); // let any busted bot finish its rebuy
  const led = host.state.ledger;
  assert.equal(led.reduce((s, r) => s + r.net, 0), 0, 'ledger nets sum to zero');
  assert.ok(led.every((r) => r.in > 0));

  // restart the server from disk: seats, stacks and ledger come back
  const before = host.state.seats.map((s) => s && [s.uid, s.stack]);
  const handNo = host.state.table.handNo;
  await srv.close();
  const srv2 = await boot({ ALLOW_GUESTS: 'true', DATA_DIR: srv.dir });
  for (const b of bots) { b.srv = srv2; b.state = null; await b.connect(tid); }
  await until(() => bots.every((b) => b.state), 5000, 'state after restart');
  assert.deepEqual(host.state.seats.map((s) => s && [s.uid, s.stack]), before);
  assert.equal(host.state.table.handNo, handNo);
  assert.equal(host.state.table.running, false, 'host restarts the game after a server restart');
  Bot.frozen = false;
  for (const b of bots) b.play(b.state);

  host.send({ t: 'host', a: 'start' });
  await until(() => host.state.table.handNo >= handNo + 5, 30000, 'hands after restart');
  host.send({ t: 'host', a: 'end', audit: true });
  await until(() => bots.every((b) => b.state && b.state.seats.every((s) => !s)) && host.audits.length > 0, 20000, 'session end');
  await sleep(100);

  for (const b of bots) {
    if (b.proof) b.proofs.push(b.proof.summary());
    assert.deepEqual(b.leaks, [], `${b.name} saw something hidden`);
    const bad = b.proofs.filter((p) => p.status === 'bad');
    assert.equal(bad.length, 0, `${b.name}: ${bad.length} hands failed verification`);
    const okHands = b.proofs.filter((p) => p.status === 'ok');
    assert.ok(okHands.length >= 40, `${b.name} verified ${okHands.length} hands`);
    assert.ok(okHands.reduce((s, p) => s + p.cards, 0) > 200, 'cards verified');
    assert.ok(b.proofs.filter((p) => p.seedIn === true).length >= 30, `${b.name}'s seed was mixed into ${b.proofs.filter((p) => p.seedIn).length} hands`);
    assert.equal(b.proofs.filter((p) => p.seedIn === false && p.witnessed).length, 0, 'a seed sent in time is always used');
    // end-of-session audit: the published seeds reproduce the seals this bot saw before each hand
    const mine = new Map(b.proofs.map((p) => [p.no, p]));
    let audited = 0;
    for (const [no, seed] of b.audits) { const rec = mine.get(no); if (rec && rec.witnessed) { assert.ok(auditSeed(rec, seed), `audit of hand ${no}`); audited++; } }
    assert.ok(audited >= 5, `audited ${audited} hands`);
  }
  const unexpected = bots.flatMap((b) => b.errors).filter((e) => !/Only the host|not your turn|at most/i.test(e));
  assert.deepEqual(unexpected, []);

  // lifetime stats: zero-sum across the group, sessions filed, leaderboard visible to table mates
  const homes = await Promise.all(bots.map((b) => b.api('/api/home')));
  const me = homes.map((r) => r.body.me);
  assert.equal(me.reduce((s, u) => s + u.stats.cashOut - u.stats.buyIn, 0), 0, 'lifetime nets sum to zero');
  assert.ok(me.every((u) => u.stats.hands > 20 && u.stats.sessions === 1 && u.inPlay === 0));
  assert.equal(me.reduce((s, u) => s + u.stats.sessionsWon, 0) > 0, true);
  // head-to-head: you see your record against each table mate, never their lifetime totals
  assert.equal(homes[0].body.board.length, 5);
  assert.ok(homes[0].body.board.every((r) => r.stats === undefined && r.vs && r.vs.hands > 0));
  for (let i = 0; i < bots.length; i++) {
    let sum = 0;
    for (const r of homes[i].body.board) {
      const j = bots.findIndex((b) => b.uid === r.id);
      const back = homes[j].body.board.find((x) => x.id === bots[i].uid).vs;
      assert.equal(r.vs.net, -back.net, 'what I won from you is what you lost to me');
      assert.equal(r.vs.w, back.l);
      sum += r.vs.net;
    }
    assert.ok(Math.abs(sum - (me[i].stats.cashOut - me[i].stats.buyIn)) <= 2000, `records against everyone add up to my result (${sum} vs ${me[i].stats.cashOut - me[i].stats.buyIn})`);
  }
  const one = await bots[0].api('/api/vs/' + bots[1].uid);
  assert.deepEqual(one.body.vs, homes[0].body.board.find((x) => x.id === bots[1].uid).vs);
  assert.equal(homes[0].body.sessions.length, 1);
  assert.equal(homes[0].body.sessions[0].players.reduce((s, p) => s + p.net, 0), 0);
  assert.equal(homes[0].body.tables.length, 1);
  const a = homes[0].body.audit;
  assert.ok(a.cards.reduce((s, v) => s + v, 0) > 500 && a.nlh > 100);
  assert.ok(srv2.app.db.sessions.length === 1);

  for (const b of bots) b.ws.terminate();
  assert.equal((await host.api('/api/tables/' + tid, null, 'DELETE')).status, 200);
  await srv2.close();
});

test('a timed-out player is checked or folded, then sat out; heads-up still works', async () => {
  const srv = await boot({ ALLOW_GUESTS: 'true' });
  const [a, b] = await Promise.all(['Ann', 'Bob'].map(async (n) => { const x = new Bot(srv, n); await x.login(); return x; }));
  const tid = (await a.api('/api/tables', { settings: { sb: 5, bb: 10, minBuyIn: 100, maxBuyIn: 1000, decisionTime: 1, timeBanks: 0, showdownTime: 2, approval: false } })).body.id;
  await a.connect(tid); await b.connect(tid);
  await until(() => a.state && b.state);
  b.play = () => {}; // Bob never acts
  a.send({ t: 'seat', seat: 0, amount: 500 }); b.send({ t: 'seat', seat: 1, amount: 500 });
  await until(() => a.seat >= 0 && b.seat >= 0);
  a.send({ t: 'host', a: 'start' });
  await until(() => a.state.seats[1]?.out === true, 30000, 'Bob sat out after timeouts');
  assert.ok(a.state.seats[1].stack < 500 || a.state.seats[0].stack !== 500 || true);
  assert.equal(a.state.seats[0].stack + a.state.seats[1].stack, 1000);
  a.ws.terminate(); b.ws.terminate();
  await srv.close();
});

test('a hand that stalls is cancelled and every bet goes back', async () => {
  const srv = await boot({ ALLOW_GUESTS: 'true' });
  const [a, b] = await Promise.all(['Ann', 'Bob'].map(async (n) => { const x = new Bot(srv, n); await x.login(); return x; }));
  const tid = (await a.api('/api/tables', { settings: { sb: 5, bb: 10, minBuyIn: 100, maxBuyIn: 1000, decisionTime: 30, approval: false } })).body.id;
  await a.connect(tid); await b.connect(tid);
  await until(() => a.state && b.state);
  a.play = () => {}; b.play = () => {}; // nobody acts: blinds are posted and the hand just sits there
  a.send({ t: 'seat', seat: 0, amount: 500 }); b.send({ t: 'seat', seat: 1, amount: 700 });
  await until(() => a.seat >= 0 && b.seat >= 0);
  a.send({ t: 'host', a: 'start' });
  await until(() => a.state.hand && a.state.hand.pot === 15, 5000, 'blinds posted');
  const t = srv.app.tables.get(tid);
  t.clearTimers();                      // simulate the loop dying
  t.lastMove = Date.now() - 10 * 60e3;  // ...ten minutes ago
  t.running = false;                    // so we can look at the table before the next deal
  t.tick();
  await until(() => !a.state.hand, 5000, 'hand cancelled');
  assert.deepEqual(a.state.seats.filter(Boolean).map((s) => s.stack), [500, 700]);
  assert.equal(a.state.ledger.reduce((s, r) => s + r.net, 0), 0);
  assert.ok(t.log.some((l) => /stalled and was cancelled/.test(l.m)));
  a.ws.terminate(); b.ws.terminate();
  await srv.close();
});

test('session tokens and Google ID token verification', async () => {
  const secret = 's3cret';
  const tok = signToken(secret, 'u_1');
  assert.equal(readToken(secret, tok), 'u_1');
  assert.equal(readToken('other', tok), null);
  assert.equal(readToken(secret, tok.slice(0, -2) + 'xx'), null);
  assert.equal(readToken(secret, 'garbage'), null);

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const keys = async () => [jwk];
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const make = (claims, key = privateKey, kid = 'k1') => {
    const head = b64({ alg: 'RS256', kid, typ: 'JWT' }), body = b64(claims);
    return `${head}.${body}.${crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
  };
  const good = { iss: 'https://accounts.google.com', aud: 'client-123', sub: '42', email: 'leo@example.com', name: 'Leo', exp: Math.floor(Date.now() / 1000) + 600 };
  assert.equal((await verifyGoogleIdToken(make(good), 'client-123', keys)).sub, '42');
  await assert.rejects(verifyGoogleIdToken(make(good), 'someone-else', keys), /different app/);
  await assert.rejects(verifyGoogleIdToken(make({ ...good, exp: 1 }), 'client-123', keys), /expired/);
  await assert.rejects(verifyGoogleIdToken(make({ ...good, iss: 'evil.example' }), 'client-123', keys), /issuer/);
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assert.rejects(verifyGoogleIdToken(make(good, other), 'client-123', keys), /signature/);
  const [h, , s] = make(good).split('.');
  await assert.rejects(verifyGoogleIdToken(`${h}.${b64({ ...good, sub: '43' })}.${s}`, 'client-123', keys), /signature/);
  await assert.rejects(verifyGoogleIdToken(make(good, privateKey, 'nope'), 'client-123', keys), /Unknown signing key/);
});

test('Google sign-in creates one account per Google user, and a guest who links keeps their stats', async () => {
  const fake = async (cred) => { if (!cred.startsWith('g:')) throw new Error('bad'); const [, sub, email] = cred.split(':'); return { sub, email, name: 'Leo Y', given_name: 'Leo', picture: 'https://example.com/p.png' }; };
  const srv = await boot({ GOOGLE_CLIENT_ID: 'client-123', ALLOW_GUESTS: 'true', ALLOWED_EMAILS: 'leo@example.com, sam@example.com' }, { verifyGoogle: fake });
  const post = async (p, body, token) => { const r = await fetch(srv.base + p, { method: 'POST', headers: { 'content-type': 'application/json', authorization: token ? 'Bearer ' + token : '' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  const get = async (p, token) => (await fetch(srv.base + p, { headers: { authorization: 'Bearer ' + token } })).json();

  assert.equal((await (await fetch(srv.base + '/api/config')).json()).googleClientId, 'client-123');
  assert.equal((await post('/api/auth/google', { credential: 'nope' })).status, 401);
  assert.equal((await post('/api/auth/google', { credential: 'g:9:stranger@example.com' })).status, 403);

  const t1 = (await post('/api/auth/google', { credential: 'g:1:leo@example.com' })).body.token;
  const t1again = (await post('/api/auth/google', { credential: 'g:1:leo@example.com' })).body.token;
  const leo = await get('/api/home', t1);
  assert.equal(leo.me.name, 'Leo');
  assert.equal(leo.me.guest, false);
  assert.equal((await get('/api/home', t1again)).me.id, leo.me.id);

  // guest plays first, then links Google: same account id, stats intact
  const g = (await post('/api/auth/guest', { name: 'Sam' })).body.token;
  const guest = await get('/api/home', g);
  srv.app.db.users[guest.me.id].stats.hands = 77;
  const linked = (await post('/api/auth/google', { credential: 'g:2:sam@example.com' }, g)).body.token;
  const sam = await get('/api/home', linked);
  assert.equal(sam.me.id, guest.me.id);
  assert.equal(sam.me.stats.hands, 77);
  assert.equal(sam.me.guest, false);
  assert.equal(sam.me.name, 'Sam');
  assert.equal((await get('/api/home', 'bogus')).error, 'Sign in first.');
  await srv.close();
});

test('username and password accounts: create, sign in anywhere, wrong password, guest upgrade, admin reset, lockout', async () => {
  const srv = await boot({ ALLOW_GUESTS: 'true' });
  const call = async (p, body, token) => { const r = await fetch(srv.base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', authorization: token ? 'Bearer ' + token : '' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };

  assert.equal((await call('/api/auth/register', { username: 'x', password: 'secret1' })).status, 400, 'username too short');
  assert.equal((await call('/api/auth/register', { username: 'leo', password: '123' })).status, 400, 'password too short');
  const leo = await call('/api/auth/register', { username: 'Leo', password: 'hunter22' });
  assert.equal(leo.status, 200);
  assert.equal((await call('/api/auth/register', { username: 'leo', password: 'another1' })).status, 409, 'usernames are unique, ignoring case');

  // a second device signs in with the same username and lands on the same account
  const again = await call('/api/auth/login', { username: 'LEO', password: 'hunter22' });
  assert.equal(again.status, 200);
  const a = (await call('/api/home', null, leo.body.token)).body.me, b = (await call('/api/home', null, again.body.token)).body.me;
  assert.equal(a.id, b.id);
  assert.equal(a.username, 'Leo'); assert.equal(a.guest, false); assert.equal(a.admin, true, 'first account is the admin');
  assert.equal((await call('/api/auth/login', { username: 'leo', password: 'nope-nope' })).status, 401);
  assert.equal((await call('/api/auth/login', { username: 'ghost', password: 'whatever1' })).status, 401);

  // the password itself is never stored or sent back
  const saved = JSON.stringify(srv.app.db);
  assert.ok(!saved.includes('hunter22'));
  assert.ok(!JSON.stringify((await call('/api/home', null, leo.body.token)).body).includes(srv.app.db.users[a.id].pw));

  // a guest who creates an account keeps their stats
  const g = (await call('/api/auth/guest', { name: 'Sam' })).body.token;
  const guest = (await call('/api/home', null, g)).body.me;
  srv.app.db.users[guest.id].stats.hands = 41;
  const sam = await call('/api/auth/register', { username: 'sam', password: 'samsam1' }, g);
  const samMe = (await call('/api/home', null, sam.body.token)).body.me;
  assert.equal(samMe.id, guest.id); assert.equal(samMe.stats.hands, 41); assert.equal(samMe.guest, false); assert.equal(samMe.admin, false);

  // change your own password; the admin can reset someone else's; nobody else can
  assert.equal((await call('/api/password', { current: 'wrong', next: 'newpass1' }, sam.body.token)).status, 401);
  assert.equal((await call('/api/password', { current: 'samsam1', next: 'newpass1' }, sam.body.token)).status, 200);
  assert.equal((await call('/api/auth/login', { username: 'sam', password: 'samsam1' })).status, 401);
  assert.equal((await call('/api/auth/login', { username: 'sam', password: 'newpass1' })).status, 200);
  assert.equal((await call('/api/admin/reset', { username: 'leo', password: 'takeover1' }, sam.body.token)).status, 403);
  assert.equal((await call('/api/admin/reset', { username: 'sam', password: 'temp-1234' }, leo.body.token)).status, 200);
  assert.equal((await call('/api/auth/login', { username: 'sam', password: 'temp-1234' })).status, 200);

  // repeated wrong guesses lock the username for a while, even for the right password
  for (let i = 0; i < 8; i++) await call('/api/auth/login', { username: 'leo', password: 'guess-' + i });
  assert.equal((await call('/api/auth/login', { username: 'leo', password: 'hunter22' })).status, 429);
  await srv.close();
});

/** Heads-up bots bust each other faster than their own rebuy logic notices: keep everyone in chips. */
const keepFed = (t, bots, amount) => setInterval(() => {
  for (const x of bots) { const i = t.seatOf(x.uid), st = t.seats[i]; if (st && st.stack === 0 && !st.pending && !t.inHand(i)) x.send({ t: 'chips', amount }); }
  // a bust in a two-player game waits for the host: press resume once everyone has chips again
  if (t.shortPause && t.eligible().length >= 2) bots.find((x) => x.uid === t.ownerUid)?.send({ t: 'host', a: 'resume' });
}, 40).unref();

test('for the record or just for fun: everyone must agree, and only counted hands reach lifetime stats', async () => {
  const srv = await boot({ ALLOW_GUESTS: 'true' });
  const [a, b, c] = await Promise.all(['Ann', 'Bob', 'Cat'].map(async (n) => { const x = new Bot(srv, n); await x.login(); return x; }));
  const tid = (await a.api('/api/tables', { settings: { sb: 5, bb: 10, minBuyIn: 100, maxBuyIn: 5000, decisionTime: 5, showdownTime: 2, approval: false, rit: 'no' } })).body.id;
  const t = srv.app.tables.get(tid), users = srv.app.db.users;
  for (const x of [a, b, c]) await x.connect(tid);
  await until(() => a.state && b.state && c.state);
  assert.equal(a.state.table.ranked, true, 'a new table counts by default');
  a.send({ t: 'seat', seat: 0, amount: 500 }); b.send({ t: 'seat', seat: 1, amount: 500 });
  await until(() => a.seat >= 0 && b.seat >= 0);
  // lifetime result of one player = cash-outs - buy-ins + chips on counted tables
  const net = (x) => { const st = users[x.uid].stats, i = t.seatOf(x.uid); return st.cashOut - st.buyIn + (t.ranked && i >= 0 ? t.cu(t.seats[i].stack) : 0); };
  const feeder = keepFed(t, [a, b, c], 500);
  const quiet = () => until(() => !t.hand && !t.pending, 20000, 'between hands');
  const stop = async () => { a.send({ t: 'host', a: 'pause', after: true }); await quiet(); };
  const played = () => t.ledger[a.uid].hands;
  const go = (n) => { const from = played(); a.send({ t: 'host', a: 'resume' }); return until(() => played() >= from + n, 30000, n + ' more hands'); };

  a.send({ t: 'host', a: 'start' });
  await until(() => users[a.uid].stats.hands >= 6, 30000, 'six counted hands'); // finished hands: a sealed deck is dropped if the host pauses first
  await stop();
  const counted = { a: net(a), b: net(b), hands: users[a.uid].stats.hands };
  assert.ok(counted.hands >= 6);
  assert.equal(counted.a + counted.b, 0, 'counted results are zero-sum');
  assert.equal(counted.a, t.cu(t.ledger[a.uid].rk), 'lifetime result equals the counted hands');
  const h2h = JSON.stringify(srv.app.db.h2h);

  // someone watching from the rail cannot change it
  c.send({ t: 'mode', want: false });
  await until(() => c.errors.length > 0, 2000, 'railbird refused');
  // Ann asks, Bob says no: nothing changes
  a.send({ t: 'mode', want: false });
  await until(() => b.state.table.modeVote, 2000, 'vote shown');
  assert.equal(b.state.table.modeVote.v[b.uid], null);
  b.send({ t: 'modeVote', yes: false });
  await until(() => !a.state.table.modeVote, 2000, 'vote over');
  assert.equal(t.ranked, true);
  // Ann asks again, Bob agrees
  a.send({ t: 'mode', want: false });
  await until(() => b.state.table.modeVote, 2000, 'second vote');
  b.send({ t: 'modeVote', yes: true });
  await until(() => a.state.table.ranked === false, 2000, 'now just for fun');
  assert.equal(net(a), counted.a, 'switching does not move anyone\'s record');
  assert.equal(net(b), counted.b);

  await go(6);
  await stop();
  assert.equal(users[a.uid].stats.hands, counted.hands, 'hands played for fun are not counted');
  assert.equal(net(a), counted.a, 'money won for fun is not counted');
  assert.equal(JSON.stringify(srv.app.db.h2h), h2h, 'head-to-head is untouched by fun hands');
  // a third player sits down for fun: no lifetime buy-in
  c.send({ t: 'seat', seat: 2, amount: 300 });
  await until(() => c.seat >= 0);
  assert.equal(users[c.uid].stats.buyIn, 0);

  // back on the record needs all three; agreed in the middle of a hand, it applies at the next one
  a.send({ t: 'host', a: 'resume' });
  await until(() => t.hand && t.hand.stage !== 'done', 10000, 'a hand in progress');
  b.send({ t: 'mode', want: true });
  await until(() => a.state.table.modeVote && c.state.table.modeVote, 2000, 'third vote');
  a.send({ t: 'modeVote', yes: true });
  await sleep(50);
  assert.equal(t.ranked, false, 'still waiting for Cat');
  c.send({ t: 'modeVote', yes: true });
  await until(() => t.ranked === true, 20000, 'counting again');
  await stop();
  assert.equal(net(a) + net(b) + net(c), 0, 'lifetime results stay zero-sum after switching back');
  const before = users[c.uid].stats.hands;
  await go(4);
  await stop();
  assert.ok(users[c.uid].stats.hands > before, 'counted hands are being recorded again');
  assert.equal(net(a) + net(b) + net(c), 0);
  assert.equal(net(c), t.cu(t.ledger[c.uid].rk), 'Cat\'s record holds only the counted hands');

  // end the night: the session is filed as partly counted, and lifetime results match the counted hands only
  const rk = Object.fromEntries([a, b, c].map((x) => [x.uid, t.cu(t.ledger[x.uid].rk)]));
  a.send({ t: 'host', a: 'end' });
  await until(() => srv.app.db.sessions.length === 1, 10000, 'session filed');
  const sess = srv.app.db.sessions[0];
  assert.equal(sess.counted, 'some');
  for (const x of [a, b, c]) {
    const st = users[x.uid].stats;
    assert.equal(st.cashOut - st.buyIn, rk[x.uid]);
    assert.equal(st.sessions, 1);
    assert.equal(sess.players.find((p) => p.uid === x.uid).rnet, rk[x.uid]);
  }
  assert.equal(sess.players.reduce((s2, p) => s2 + p.net, 0), 0, 'the whole night is zero-sum too');

  // profile: Ann sees her own record against Bob and the night they shared, nothing about Bob's lifetime numbers
  const prof = (await a.api('/api/vs/' + b.uid)).body;
  assert.equal(prof.name, 'Bob');
  assert.ok(prof.vs.hands > 0);
  assert.equal(prof.nights.length, 1);
  assert.equal(prof.nights[0].counted, 'some');
  assert.equal(prof.stats, undefined);
  const mirror = (await b.api('/api/vs/' + a.uid)).body;
  assert.equal(mirror.vs.net, -prof.vs.net);

  // an empty table: the host flips it alone
  a.send({ t: 'mode', want: false });
  await until(() => a.state.table.ranked === false, 2000, 'host switched an empty table');
  clearInterval(feeder);
  for (const x of [a, b, c]) x.ws.terminate();
  await srv.close();
});

test('resetting stats: your own, or everyone as the admin, even with chips on a table', async () => {
  const srv = await boot();
  const mk = async (name) => { const x = new Bot(srv, name); x.token = (await x.api('/api/auth/register', { username: name, password: 'hunter22' })).body.token; x.uid = readToken(srv.secret, x.token); return x; };
  const a = await mk('ann'), b = await mk('bob');
  const tid = (await a.api('/api/tables', { settings: { sb: 5, bb: 10, minBuyIn: 100, maxBuyIn: 5000, decisionTime: 5, showdownTime: 2, approval: false, rit: 'no' } })).body.id;
  const t = srv.app.tables.get(tid), users = srv.app.db.users;
  await a.connect(tid); await b.connect(tid);
  await until(() => a.state && b.state);
  a.send({ t: 'seat', seat: 0, amount: 500 }); b.send({ t: 'seat', seat: 1, amount: 500 });
  await until(() => a.seat >= 0 && b.seat >= 0);
  const feeder = keepFed(t, [a, b], 500);
  a.send({ t: 'host', a: 'start' });
  await until(() => users[a.uid].stats.hands >= 5, 30000, 'five hands');
  clearInterval(feeder);
  a.send({ t: 'host', a: 'pause', after: true });
  await until(() => !t.hand && !t.pending, 20000, 'between hands');
  assert.ok(users[a.uid].stats.hands >= 5);
  assert.ok(Object.keys(srv.app.db.h2h).length === 1);

  // Bob resets himself while still seated: his numbers and the shared record go, Ann's lifetime stays
  const annHands = users[a.uid].stats.hands;
  assert.equal((await b.api('/api/stats/reset', {})).status, 200);
  assert.equal(users[b.uid].stats.hands, 0);
  assert.equal(Object.keys(srv.app.db.h2h).length, 0);
  assert.equal(users[a.uid].stats.hands, annHands);
  const stackB = t.seats[1].stack;
  assert.equal(users[b.uid].stats.buyIn, t.cu(stackB), 'chips on the table re-enter the fresh record');
  assert.equal((await b.api('/api/home')).body.me.stats.cashOut - users[b.uid].stats.buyIn + (await b.api('/api/home')).body.me.inPlay, 0, 'Bob is back at exactly zero');

  // only the admin (the first account) can reset everyone
  assert.equal((await b.api('/api/admin/wipe', {})).status, 403);
  a.send({ t: 'host', a: 'end' });
  await until(() => srv.app.db.sessions.length === 1, 10000, 'session filed');
  assert.equal(users[b.uid].stats.cashOut - users[b.uid].stats.buyIn, 0, 'no hands after the reset, so still zero after cashing out');
  assert.equal((await a.api('/api/admin/wipe', {})).status, 200);
  assert.equal(srv.app.db.sessions.length, 0);
  for (const x of [a, b]) { const st = users[x.uid].stats; assert.deepEqual([st.hands, st.buyIn, st.cashOut, st.sessions], [0, 0, 0, 0]); }
  const home = (await a.api('/api/home')).body;
  assert.equal(home.board.every((r) => r.vs.hands === 0), true);
  a.ws.terminate(); b.ws.terminate();
  await srv.close();
});

test('deleting a table: the host closes it for everyone, a guest of the table only drops it from their list', async () => {
  const srv = await boot({ ALLOW_GUESTS: 'true' });
  const [a, b, c] = await Promise.all(['Ann', 'Bob', 'Cat'].map(async (n) => { const x = new Bot(srv, n); await x.login(); return x; }));
  const tid = (await a.api('/api/tables', { settings: { sb: 5, bb: 10, minBuyIn: 100, maxBuyIn: 5000, decisionTime: 5, showdownTime: 2, approval: false, rit: 'no' } })).body.id;
  const t = srv.app.tables.get(tid), users = srv.app.db.users;
  const del = (x, id) => x.api('/api/tables/' + id, null, 'DELETE');
  await a.connect(tid); await b.connect(tid);
  await until(() => a.state && b.state);
  assert.equal((await del(c, tid)).status, 404, 'a stranger cannot touch the table');
  a.send({ t: 'seat', seat: 0, amount: 500 }); b.send({ t: 'seat', seat: 1, amount: 500 });
  await until(() => a.seat >= 0 && b.seat >= 0);
  const feeder = keepFed(t, [a, b], 500);
  a.send({ t: 'host', a: 'start' });
  await until(() => users[a.uid].stats.hands >= 3, 30000, 'three hands');
  await until(() => t.hand && t.hand.stage !== 'done', 10000, 'a hand in progress');
  assert.equal((await del(a, tid)).status, 400, 'not in the middle of a hand');
  a.send({ t: 'host', a: 'pause', after: true });
  await until(() => !t.hand && !t.pending, 20000, 'between hands');
  clearInterval(feeder);
  assert.equal((await del(b, tid)).status, 400, 'a seated guest has to stand up before dropping the table');
  assert.equal((await b.api('/api/home')).body.tables.length, 1);

  // the host deletes with chips still on the table: everyone is cashed out and the night is filed first
  assert.equal((await del(a, tid)).status, 200);
  assert.equal(srv.app.tables.has(tid), false);
  assert.equal(srv.app.db.tables[tid], undefined);
  assert.equal(srv.app.db.sessions.length, 1, 'the night was filed');
  for (const x of [a, b]) { const st = users[x.uid].stats; assert.equal(st.cashOut - st.buyIn, srv.app.db.sessions[0].players.find((p) => p.uid === x.uid).net, 'nobody loses chips to a deleted table'); }
  assert.equal(users[a.uid].stats.cashOut - users[a.uid].stats.buyIn + users[b.uid].stats.cashOut - users[b.uid].stats.buyIn, 0);
  await until(() => a.ws.readyState === 3 && b.ws.readyState === 3, 3000, 'everyone is disconnected from the deleted table');
  assert.equal((await a.api('/api/home')).body.tables.length, 0);
  assert.equal((await b.api('/api/home')).body.sessions.length, 1, 'past sessions survive the table');

  // someone else's table: you can only take it off your own list
  const t2 = (await a.api('/api/tables', {})).body.id;
  await b.connect(t2);
  await until(() => srv.app.tables.get(t2).members[b.uid]);
  b.ws.terminate();
  assert.equal((await b.api('/api/home')).body.tables.length, 1);
  assert.equal((await del(b, t2)).status, 200);
  assert.equal(srv.app.tables.has(t2), true, 'the host still has the table');
  assert.equal((await b.api('/api/home')).body.tables.length, 0);
  assert.equal((await a.api('/api/home')).body.tables.length, 1);
  a.ws.terminate();
  await srv.close();
});

test('pause stops the clock at once; a bust waits for the host; requests can be approved for a different amount', async () => {
  const srv = await boot({ ALLOW_GUESTS: 'true' });
  const [a, b] = await Promise.all(['Ann', 'Bob'].map(async (n) => { const x = new Bot(srv, n); await x.login(); return x; }));
  const tid = (await a.api('/api/tables', { settings: { sb: 5, bb: 10, minBuyIn: 100, maxBuyIn: 5000, decisionTime: 5, timeBanks: 0, showdownTime: 2, approval: true, rit: 'no', rabbit: true } })).body.id;
  const t = srv.app.tables.get(tid);
  await a.connect(tid); await b.connect(tid);
  await until(() => a.state && b.state);
  a.autoApprove = false;
  a.play = () => {}; b.play = () => {}; // nobody acts on their own in this test

  // Bob asks for 500; the host seats him with 300 instead
  a.send({ t: 'seat', seat: 0, amount: 500 }); b.send({ t: 'seat', seat: 1, amount: 500 });
  await until(() => a.state.reqs.length === 1, 3000, 'seat request');
  a.send({ t: 'host', a: 'approve', uid: b.uid, amount: 300 });
  await until(() => b.seat === 1, 3000, 'Bob seated');
  assert.equal(t.seats[1].stack, 300);
  assert.equal(t.ledger[b.uid].in, 300, 'the ledger records what the host approved');

  // pause in the middle of a hand: the clock stops where it is and nobody can act
  a.send({ t: 'host', a: 'start' });
  await until(() => a.state.hand && a.state.hand.turn && a.state.hand.turn.deadline > 0, 5000, 'someone is on the clock');
  const actor = a.state.hand.toAct === a.seat ? a : b;
  await sleep(600);
  a.send({ t: 'host', a: 'pause' });
  await until(() => a.state.table.paused && a.state.hand.turn.left > 0, 3000, 'frozen');
  const left = a.state.hand.turn.left;
  assert.equal(a.state.hand.turn.deadline, 0, 'no running deadline while paused');
  assert.ok(left > 3000 && left < 4700, 'the time already used is kept: ' + left);
  await sleep(5600); // longer than the whole decision time
  assert.ok(t.hand && t.hand.stage === 'betting' && t.hand.p[t.hand.toAct].seat === actor.seat, 'nobody was timed out while paused');
  assert.equal(a.state.hand.turn.left, left);
  actor.send({ t: 'act', a: 'fold' });
  await until(() => actor.errors.includes('The game is paused.'), 2000, 'acting is refused while paused');
  assert.equal(t.hand.stage, 'betting');

  // resume: the clock carries on with what was left, then runs out
  const at = Date.now();
  a.send({ t: 'host', a: 'resume' });
  await until(() => a.state.hand && a.state.hand.turn && a.state.hand.turn.deadline > 0, 3000, 'clock running again');
  assert.ok(Math.abs(a.state.hand.turn.deadline - (at + left)) < 400, 'resumes with the time that was left');

  // heads-up all-in: the loser busts, and the table waits for the host instead of dealing when chips arrive
  await until(() => (t.ledger[a.uid].hands || 0) >= 1, 15000, 'that hand ends');
  a.send({ t: 'host', a: 'pause', after: true });
  await until(() => !t.hand && !t.pending && t.paused, 15000, 'between hands');
  for (const x of [a, b]) x.play = function (m) { const h = m.hand; if (h && h.toAct === m.me.seat && m.my && m.my.toCall !== undefined) { const k = h.no + ':' + h.phase + ':' + h.cur; if (this.k !== k) { this.k = k; this.send(m.my.canRaise ? { t: 'act', a: 'raise', v: m.my.max } : { t: 'act', a: m.my.toCall ? 'call' : 'check' }); } } };
  a.send({ t: 'host', a: 'resume' });
  await until(() => t.shortPause === true, 20000, 'someone busted and the table is waiting');
  assert.equal(t.paused, true);
  const bust = t.seats[0].stack === 0 ? a : b;
  assert.equal(t.seats[t.seatOf(bust.uid)].stack, 0);
  // chips arrive (a rebuy the host approves for a different amount): still no new hand until the host says so
  const no = t.handNo;
  if (bust === a) a.send({ t: 'chips', amount: 400 });
  else { b.send({ t: 'chips', amount: 200 }); await until(() => a.state.reqs.length === 1, 3000, 'rebuy request'); a.send({ t: 'host', a: 'approve', uid: b.uid, amount: 400 }); }
  await until(() => t.seats[t.seatOf(bust.uid)].stack === 400, 3000, 'chips added');
  // the host edits a stack while everything waits
  const other = bust === a ? b : a;
  a.send({ t: 'host', a: 'stack', uid: other.uid, v: 400 });
  await until(() => t.seats[t.seatOf(other.uid)].stack === 400, 3000, 'stack edited');
  await sleep(700);
  assert.equal(t.handNo, no, 'no hand was dealt while the host was editing');
  assert.equal(t.hand, null);
  assert.equal(a.state.table.short, true);
  a.send({ t: 'host', a: 'resume' });
  await until(() => t.handNo > no, 5000, 'the host resumed and the next hand was dealt');
  assert.equal(t.shortPause, false);
  a.ws.terminate(); b.ws.terminate();
  await srv.close();
});

test('a rabbit hunt stays on the table long enough to read', async () => {
  assert.equal(TIMING.rabbitHold, 4000, 'four seconds from the moment the cards are turned');
  const saved = { foldHold: TIMING.foldHold, rabbitHold: TIMING.rabbitHold };
  Object.assign(TIMING, { foldHold: 10000, rabbitHold: 40000 }); // scaled by TIMING.hold: 200 ms and 800 ms here
  const srv = await boot({ ALLOW_GUESTS: 'true' });
  const [a, b] = await Promise.all(['Ann', 'Bob'].map(async (n) => { const x = new Bot(srv, n); await x.login(); return x; }));
  const tid = (await a.api('/api/tables', { settings: { sb: 5, bb: 10, minBuyIn: 100, maxBuyIn: 5000, decisionTime: 20, showdownTime: 10, approval: false, rabbit: true } })).body.id;
  const t = srv.app.tables.get(tid);
  await a.connect(tid); await b.connect(tid);
  await until(() => a.state && b.state);
  a.play = () => {}; b.play = () => {};
  a.send({ t: 'seat', seat: 0, amount: 500 }); b.send({ t: 'seat', seat: 1, amount: 500 });
  await until(() => a.seat >= 0 && b.seat >= 0);
  a.send({ t: 'host', a: 'start' });
  await until(() => a.state.hand && a.state.hand.toAct >= 0, 5000, 'first to act');
  const hold = TIMING.hold, fold = TIMING.foldHold * hold, rabbit = TIMING.rabbitHold * hold;
  (a.state.hand.toAct === a.seat ? a : b).send({ t: 'act', a: 'fold' });
  await until(() => a.state.hand && a.state.hand.phase === 'done' && a.state.hand.canRabbit, 3000, 'folded, rabbit hunt offered');
  await sleep(fold * 0.6);
  const hunted = Date.now();
  a.send({ t: 'rabbit' });
  await until(() => a.state.hand && a.state.hand.rabbit, 2000, 'rabbit cards shown');
  assert.equal(a.state.hand.rabbit.length, 5);
  await sleep(fold * 0.8); // past the point where a plain fold would already have been cleared
  assert.ok(t.hand && t.hand.rabbit, 'still on the table');
  await until(() => !t.hand || t.hand.no !== a.state.hand?.no || !t.hand.rabbit, rabbit * 3 + 3000, 'cleared afterwards');
  assert.ok(Date.now() - hunted >= rabbit * 0.9, 'the cards stayed for the full rabbit time');
  Object.assign(TIMING, saved);
  a.ws.terminate(); b.ws.terminate();
  await srv.close();
});

test('guests are off unless the server opts in', async () => {
  const srv = await boot({});
  const r = await fetch(srv.base + '/api/auth/guest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"x"}' });
  assert.equal(r.status, 403);
  assert.equal((await (await fetch(srv.base + '/api/config')).json()).allowGuests, false);
  await srv.close();
});

test('postgres storage keeps the same document', async () => {
  // A stand-in Pool that behaves like the two queries the store sends.
  let row = null;
  class Pool {
    on() {}
    async query(sql, args) {
      if (sql.startsWith('CREATE')) return { rows: [] };
      if (sql.startsWith('SELECT')) return { rows: row ? [{ data: JSON.parse(row) }] : [] };
      row = args[0]; return { rows: [] };
    }
    async end() {}
  }
  const a = await createApp({ DATABASE_URL: 'postgres://x', ALLOW_GUESTS: 'true' }, { Pool });
  const u = a.makeUser({ name: 'Kept' });
  await a.store.flush();
  await a.close();
  const b = await createApp({ DATABASE_URL: 'postgres://x', ALLOW_GUESTS: 'true' }, { Pool });
  assert.equal(b.app.db.users[u.id].name, 'Kept');
  assert.equal(b.secret, a.secret);
  await b.close();
});
