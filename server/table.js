// A table: seats, the host's settings, the ledger, and the loop that runs hand after hand.
// The engine (engine.js) decides what is legal; this file owns time, people and money in/out.

import crypto from 'node:crypto';
import { Hand } from './engine.js';
import { sealDeck, cutPermutation } from '../shared/fair.js';
import { toHex } from '../shared/sha256.js';
import { cardStr, describeScore, RANKS } from '../shared/cards.js';

export const DEFAULTS = {
  variant: 'nlh', // 'nlh' No-Limit Hold'em | 'plo' Pot-Limit Omaha
  sb: 10, bb: 20,
  ante: 0, anteType: 'all', // 'all' everyone antes | 'bb' big blind pays one ante
  straddle: false, // allow a 2x straddle from under the gun
  minBuyIn: 400, maxBuyIn: 4000,
  approval: true, // host approves seats and chip requests
  decisionTime: 30, // seconds per decision, 0 = no clock
  timeBanks: 3, timeBank: 30, timeBankHands: 30, // each player holds N time banks of S seconds; refilled every N hands
  rit: 'ask', // run it twice: 'no' | 'ask' | 'always'
  rabbit: true, // players may reveal undealt cards after a hand
  autoMuck: true, // beaten hands are mucked at showdown
  showLive: true, // a player still in the hand may turn cards face up before it ends
  beatFx: true, // roast the table when three of a kind or better loses at showdown
  beatUrl: '', // optional https link to a GIF or MP4 to play for a bad beat
  bombFreq: 0, // bomb pot every N hands (0 = only when the host calls one)
  bombAnte: 5, // in big blinds
  bombDouble: false, // bomb pots use two boards
  bounty72: 0, // each dealt-in player pays this when 7-2 wins
  showdownTime: 5, // seconds results stay on screen
  cents: false, // chips are cents, shown as dollars
  maxSeats: 9,
};

/** Pauses that exist only so people can follow the action. Tests shrink them. */
export const TIMING = { street: 700, runout: 1500, seedWait: 1500, vote: 12000, modeVote: 30000, foldHold: 2200, rabbitHold: 4000, autoAct: 500, hold: 1 };

const int = (v, lo, hi, dflt) => {
  v = Math.floor(Number(v));
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt;
};

export function sanitize(input = {}, prev = DEFAULTS) {
  const s = { ...prev };
  const num = (k, lo, hi) => { if (input[k] !== undefined) s[k] = int(input[k], lo, hi, s[k]); };
  if (input.variant === 'nlh' || input.variant === 'plo') s.variant = input.variant;
  num('bb', 1, 1e9);
  num('sb', 1, 1e9);
  if (s.sb > s.bb) s.sb = s.bb;
  num('ante', 0, 1e9);
  if (input.anteType === 'all' || input.anteType === 'bb') s.anteType = input.anteType;
  for (const k of ['straddle', 'approval', 'rabbit', 'autoMuck', 'bombDouble', 'cents', 'showLive', 'beatFx']) {
    if (typeof input[k] === 'boolean') s[k] = input[k];
  }
  num('minBuyIn', 1, 1e12);
  num('maxBuyIn', 1, 1e12);
  if (s.maxBuyIn < s.minBuyIn) s.maxBuyIn = s.minBuyIn;
  num('decisionTime', 0, 600);
  num('timeBanks', 0, 20);
  num('timeBank', 5, 600);
  num('timeBankHands', 1, 1000);
  if (['no', 'ask', 'always'].includes(input.rit)) s.rit = input.rit;
  num('bombFreq', 0, 1000);
  num('bombAnte', 1, 1000);
  num('bounty72', 0, 1e9);
  num('showdownTime', 2, 30);
  num('maxSeats', 2, 10);
  if (typeof input.beatUrl === 'string') { const u = input.beatUrl.trim().slice(0, 300); s.beatUrl = /^https:\/\/[^\s"'<>]+$/.test(u) ? u : ''; }
  return s;
}

export const cleanName = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 20);
const cleanText = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
const SUIT = ['♣', '♦', '♥', '♠'];
const pretty = (cs) => cs.map((c) => RANKS[c >> 2] + SUIT[c & 3]).join(' ');
const cap = (s) => s[0].toUpperCase() + s.slice(1);

export class Table {
  constructor(app, snap) {
    this.app = app;
    this.id = snap.id;
    this.name = snap.name || 'Home game';
    this.ownerUid = snap.ownerUid;
    this.settings = sanitize(snap.settings || {});
    this.seats = Array.from({ length: this.settings.maxSeats }, (_, i) => (snap.seats?.[i] ? { ...snap.seats[i], banks: snap.seats[i].banks ?? this.settings.timeBanks } : null));
    this.ledger = snap.ledger || {};
    this.sessionId = snap.sessionId || null;
    this.sessionStart = snap.sessionStart || null;
    this.sessionSeeds = snap.sessionSeeds || [];
    this.handNo = snap.handNo || 0;
    this.button = snap.button ?? -1;
    this.sinceBomb = snap.sinceBomb || 0;
    this.members = snap.members || {};
    this.created = snap.created || Date.now();
    this.lastActive = snap.lastActive || Date.now();
    this.log = snap.log || [];
    this.logSeq = this.log.length ? this.log[this.log.length - 1].id + 1 : 1;
    this.chat = [];
    // Does this game count toward lifetime records and head-to-head, or is it just for fun?
    // Changing it takes a yes from every seated player.
    this.ranked = snap.ranked ?? true;
    this.rankedNext = null; // agreed during a hand: applies when the hand is over
    this.modeVote = null;

    this.running = false;
    this.paused = false;
    this.bombNext = false;
    this.endAfter = null;
    this.hand = null;
    this.fair = null;
    this.pending = null; // a sealed deck waiting for the players' cut
    this.vote = null;
    this.turn = null;
    this.reqs = [];
    this.conns = new Set();
    this.t = {};
    this.newLog = [];
    this.ev = [];
  }

  // ------------------------------------------------------------ small helpers

  fmt(v) {
    return this.settings.cents
      ? '$' + (v / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : v.toLocaleString('en-US');
  }
  /** Table chips -> lifetime units (hundredths), so chip tables and dollar tables add up. */
  cu(v) { return this.settings.cents ? v : v * 100; }
  seatOf(uid) { return this.seats.findIndex((s) => s && s.uid === uid); }
  nameAt(i) { return this.seats[i]?.name || 'Player'; }
  isOnline(uid) { for (const c of this.conns) if (c.uid === uid) return true; return false; }
  eligible() { const out = []; this.seats.forEach((s, i) => { if (s && !s.sittingOut && s.stack > 0) out.push(i); }); return out; }
  inHand(i) {
    const h = this.hand;
    return !!((h && h.stage !== 'done' && h.p.some((p) => p.seat === i)) || (this.pending && this.pending.elig.includes(i)));
  }
  stackOf(i) {
    const h = this.hand, s = this.seats[i];
    if (!s) return 0;
    const p = h && h.p.find((x) => x.seat === i && x.uid === s.uid);
    return p ? p.stack : s.stack;
  }
  say(m, k = 'hand') {
    const e = { id: this.logSeq++, ts: Date.now(), k, m, h: this.handNo };
    this.log.push(e);
    if (this.log.length > 600) this.log.splice(0, this.log.length - 600);
    this.newLog.push(e);
  }
  clearTimers() { for (const k of Object.keys(this.t)) clearTimeout(this.t[k]); this.t = {}; }

  snapshot() {
    return {
      id: this.id, name: this.name, ownerUid: this.ownerUid, settings: this.settings, ranked: this.ranked,
      seats: this.seats.map((s) => s && { uid: s.uid, name: s.name, pic: s.pic || null, stack: s.stack, sittingOut: !!s.sittingOut, banks: s.banks, pending: s.pending || 0 }),
      ledger: this.ledger, sessionId: this.sessionId, sessionStart: this.sessionStart, sessionSeeds: this.sessionSeeds,
      handNo: this.handNo, button: this.button, sinceBomb: this.sinceBomb, members: this.members,
      created: this.created, lastActive: this.lastActive, log: this.log.slice(-150),
    };
  }
  persist() {
    this.lastActive = Date.now();
    this.app.db.tables[this.id] = this.snapshot();
    this.app.save();
  }
  summary() {
    const S = this.settings;
    return {
      id: this.id, name: this.name, owner: this.ownerUid, ownerName: this.app.db.users[this.ownerUid]?.name || '',
      sb: S.sb, bb: S.bb, cents: S.cents, variant: S.variant, maxSeats: S.maxSeats,
      seated: this.seats.filter(Boolean).length, online: new Set([...this.conns].map((c) => c.uid)).size,
      running: this.running && !this.paused, last: this.lastActive, ranked: this.ranked,
    };
  }

  // ------------------------------------------------------------ connections

  join(c) {
    this.conns.add(c);
    if (!this.members[c.uid]) { this.members[c.uid] = Date.now(); this.persist(); }
    c.send({ t: 'init', log: this.log.slice(-250), chat: this.chat.slice(-100) });
    if (this.fair) c.send({ t: 'commit', no: this.fair.no, key: this.fair.key, commits: this.fair.sealed.commits, seedHash: this.fair.sealed.seedHash, replay: true });
    this.broadcast();
  }
  leaveConn(c) {
    this.conns.delete(c);
    this.broadcast();
  }
  sendAll(obj) {
    const s = JSON.stringify(obj);
    for (const c of this.conns) c.send(s);
  }

  broadcast() {
    const pub = this.publicView();
    const log = this.newLog; this.newLog = [];
    const ev = this.ev; this.ev = [];
    for (const c of this.conns) c.send(this.viewFor(c, pub, log, ev));
  }

  publicView() {
    const S = this.settings, h = this.hand;
    const seats = this.seats.map((s) => s && {
      uid: s.uid, name: s.name, pic: s.pic || null, stack: s.stack, out: !!s.sittingOut, sitNext: !!s.sitOutNext,
      conn: this.isOnline(s.uid), tb: s.banks, leaving: !!s.leaving, pend: s.pending || 0, straddle: !!s.straddle,
    });
    let hand = null;
    if (h) {
      const done = h.stage === 'done';
      for (const p of h.p) {
        const o = seats[p.seat];
        if (!o || o.uid !== p.uid) continue;
        Object.assign(o, { inHand: true, stack: p.stack, folded: p.folded, allIn: p.allIn, bet: p.bet, n: h.nHole, last: p.last, mucked: p.mucked, won: done ? p.won : 0, net: done ? p.stack - p.start : 0 });
      }
      hand = {
        no: h.no, variant: h.variant, phase: done ? 'done' : h.allInRunout ? 'runout' : h.street,
        button: h.button, sb: h.sbIdx >= 0 ? h.p[h.sbIdx].seat : -1, bb: h.bbIdx >= 0 ? h.p[h.bbIdx].seat : -1,
        boards: h.boards.map((b) => b.map(cardStr)), shared: h.shared, rit: h.rit, bomb: h.bomb, allIn: h.allInRunout,
        pot: h.potTotal(), pots: done ? h.pots : null, cur: h.cur,
        toAct: h.stage === 'betting' ? h.p[h.toAct].seat : -1,
        turn: this.turn && { seat: this.turn.seat, deadline: this.turn.deadline, total: this.turn.total, bank: this.turn.bank, left: this.turn.left || 0 },
        order: h.p.map((p) => p.seat), nHole: h.nHole,
        vote: this.vote, res: done ? h.result : null,
        rabbit: h.rabbit ? h.rabbit.map(cardStr) : null, canRabbit: S.rabbit && h.canRabbit(),
      };
    }
    const ledger = Object.entries(this.ledger).map(([uid, L]) => {
      // Stacks as of the last finished hand, so the ledger always sums to zero.
      const i = this.seatOf(uid);
      const stack = i >= 0 ? this.seats[i].stack : 0;
      return { uid, name: L.name, in: L.in, out: L.out, stack, net: L.out + stack - L.in, hands: L.hands || 0 };
    });
    return {
      seats, hand, ledger,
      table: { id: this.id, name: this.name, owner: this.ownerUid, running: this.running, paused: this.paused, short: !!this.shortPause, handNo: this.handNo, bombNext: this.bombNext, ending: !!this.endAfter, session: !!this.sessionId, shuffling: !!this.pending, ranked: this.ranked, rankedNext: this.rankedNext, modeVote: this.modeVote },
    };
  }

  /** Everything one viewer is allowed to see. Hole cards are added here, per viewer. */
  viewFor(c, pub, log, ev) {
    const h = this.hand;
    let seats = pub.seats, my = null, fair = null;
    if (h) {
      const full = (1 << h.nHole) - 1;
      const open = {};
      const opening = (q) => { const j = this.fair.pi[q]; open[q] = [this.fair.sealed.deck[j], this.fair.sealed.salts[j]]; };
      seats = pub.seats.map((o) => o && { ...o });
      h.p.forEach((p, i) => {
        const o = seats[p.seat];
        if (!o || !o.inHand) return;
        const mine = p.uid === c.uid;
        const mask = mine || p.show ? full : p.shown;
        o.cards = p.hole.map((cd, k) => ((mask >> k) & 1 ? cardStr(cd) : null));
        p.hole.forEach((_, k) => { if ((mask >> k) & 1) opening(p.holePos[k]); });
        if (p.show && !p.folded) o.desc = p.scores ? p.scores.map(describeScore).join(' / ') : h.holding(i);
        if (mine) {
          my = { desc: h.holding(i) };
          if (h.stage === 'betting' && h.toAct === i) Object.assign(my, h.legal(i));
        }
      });
      h.boardPos.forEach((pos) => pos.forEach(opening));
      if (h.rabbitPos) h.rabbitPos.forEach(opening);
      fair = { no: this.fair.no, key: this.fair.key, seeds: this.fair.seeds, open };
    }
    const isHost = c.uid === this.ownerUid;
    return JSON.stringify({
      t: 'state', now: Date.now(), table: pub.table, cfg: this.settings,
      me: { uid: c.uid, name: c.user.name, seat: this.seatOf(c.uid), host: isHost, req: this.reqs.find((r) => r.uid === c.uid) || null },
      seats, hand: pub.hand, my, fair, ledger: pub.ledger,
      reqs: isHost ? this.reqs : [],
      log: log.length ? log : undefined, ev: ev.length ? ev : undefined,
    });
  }

  // ------------------------------------------------------------ messages

  onMessage(c, m) {
    switch (m.t) {
      case 'seat': return this.reqSeat(c, m);
      case 'chips': return this.reqChips(c, m);
      case 'cancel': this.reqs = this.reqs.filter((r) => r.uid !== c.uid); return this.broadcast();
      case 'act': return this.onAct(c, m);
      case 'seed': return this.onSeed(c, m);
      case 'rit': return this.onRit(c, m);
      case 'show': return this.onShow(c, m);
      case 'rabbit': return this.onRabbit(c);
      case 'sitout': return this.onSitOut(c, !!m.v);
      case 'straddle': { const s = this.seats[this.seatOf(c.uid)]; if (s) { s.straddle = !!m.v; this.broadcast(); } return; }
      case 'leave': return this.onLeave(c);
      case 'chat': return this.onChat(c, m);
      case 'host': return this.onHost(c, m);
      case 'mode': return this.proposeMode(c, !!m.want);
      case 'modeVote': return this.onModeVote(c, !!m.yes);
      default:
    }
  }

  reqSeat(c, m) {
    const S = this.settings;
    if (this.seatOf(c.uid) >= 0) return c.err('You are already seated.');
    const i = Math.floor(Number(m.seat));
    if (!(i >= 0 && i < this.seats.length) || this.seats[i]) return c.err('That seat is taken.');
    const amount = Math.floor(Number(m.amount));
    if (!(amount >= S.minBuyIn && amount <= S.maxBuyIn)) return c.err(`Buy in for between ${this.fmt(S.minBuyIn)} and ${this.fmt(S.maxBuyIn)}.`);
    const name = cleanName(m.name) || c.user.name;
    if (c.uid === this.ownerUid || !S.approval) { this.sit(c.user, i, amount, name); return this.afterSeatChange(); }
    this.reqs = this.reqs.filter((r) => r.uid !== c.uid);
    this.reqs.push({ uid: c.uid, name, seat: i, amount, kind: 'seat' });
    this.ev.push({ k: 'req' });
    this.broadcast();
  }

  reqChips(c, m) {
    const S = this.settings, si = this.seatOf(c.uid);
    if (si < 0) return c.err('Take a seat first.');
    const amount = Math.floor(Number(m.amount));
    if (!(amount > 0)) return c.err('Enter an amount.');
    const s = this.seats[si];
    if (this.stackOf(si) + (s.pending || 0) + amount > S.maxBuyIn) return c.err(`Your stack can be at most ${this.fmt(S.maxBuyIn)} after adding chips.`);
    if (c.uid === this.ownerUid || !S.approval) { this.addChips(si, amount); return this.afterSeatChange(); }
    this.reqs = this.reqs.filter((r) => r.uid !== c.uid);
    this.reqs.push({ uid: c.uid, name: s.name, seat: si, amount, kind: 'chips' });
    this.ev.push({ k: 'req' });
    this.broadcast();
  }

  afterSeatChange() {
    this.persist();
    this.broadcast();
    this.maybeStart();
  }

  sit(user, i, amount, name) {
    this.seats[i] = { uid: user.id, name, pic: user.pic || null, stack: amount, sittingOut: false, banks: this.settings.timeBanks, pending: 0 };
    this.buyIn(user.id, name, amount);
    this.say(`${name} sits down with ${this.fmt(amount)}`, 'sys');
  }

  addChips(si, amount) {
    const s = this.seats[si];
    if (this.inHand(si)) {
      s.pending = (s.pending || 0) + amount;
      this.say(`${s.name} adds ${this.fmt(amount)} after this hand`, 'sys');
    } else {
      s.pending = amount;
      this.applyPending(s);
      this.say(`${s.name} adds ${this.fmt(amount)}`, 'sys');
    }
  }

  applyPending(s) {
    const d = s.pending || 0;
    s.pending = 0;
    if (d > 0) { s.stack += d; this.buyIn(s.uid, s.name, d); }
    else if (d < 0) { const take = Math.min(s.stack, -d); s.stack -= take; this.cashOut(s.uid, take); }
  }

  // Money in and out. The ledger is per session; user stats are lifetime.
  buyIn(uid, name, v) {
    if (!this.sessionId) { this.sessionId = crypto.randomBytes(4).toString('hex'); this.sessionStart = Date.now(); this.sessionSeeds = []; }
    const L = (this.ledger[uid] ||= { name, in: 0, out: 0, hands: 0 });
    L.name = name;
    L.in += v;
    const u = this.app.db.users[uid];
    if (u && this.ranked) { u.stats.buyIn += this.cu(v); u.stats.buyIns++; }
  }
  cashOut(uid, v) {
    const L = this.ledger[uid];
    if (L) L.out += v;
    const u = this.app.db.users[uid];
    if (u && this.ranked) u.stats.cashOut += this.cu(v);
  }

  // ------------------------------------------------------------ for the record, or just for fun

  /** Any seated player can ask to switch. It only happens if every seated player says yes. */
  proposeMode(c, want) {
    const seated = this.seats.filter(Boolean).map((s) => s.uid);
    const target = this.rankedNext ?? this.ranked;
    if (want === target) return;
    if (this.modeVote) return c.err('The table is already deciding that.');
    if (!seated.length) {
      if (c.uid !== this.ownerUid) return c.err('Only the host can change this while nobody is seated.');
      return this.setMode(want);
    }
    if (!seated.includes(c.uid)) return c.err('Take a seat first: only players at the table decide this.');
    const v = {};
    for (const uid of seated) v[uid] = uid === c.uid ? true : null;
    this.modeVote = { want, by: this.nameAt(this.seatOf(c.uid)), deadline: Date.now() + TIMING.modeVote, total: TIMING.modeVote, v };
    this.t.mode = setTimeout(() => this.endModeVote(false, 'Not everyone answered'), TIMING.modeVote);
    this.ev.push({ k: 'req' });
    this.tallyMode();
  }
  onModeVote(c, yes) {
    const mv = this.modeVote;
    if (!mv || !(c.uid in mv.v) || mv.v[c.uid] !== null) return;
    if (!yes) return this.endModeVote(false, `${this.nameAt(this.seatOf(c.uid))} said no`);
    mv.v[c.uid] = true;
    this.tallyMode();
  }
  /** Count the answers of the people still seated. */
  tallyMode() {
    const mv = this.modeVote;
    if (!mv) return;
    for (const uid of Object.keys(mv.v)) if (this.seatOf(uid) < 0) delete mv.v[uid];
    if (Object.values(mv.v).every((x) => x === true)) return this.endModeVote(true);
    this.broadcast();
  }
  endModeVote(ok, why) {
    clearTimeout(this.t.mode);
    const mv = this.modeVote;
    if (!mv) return;
    this.modeVote = null;
    if (ok) return this.setMode(mv.want);
    this.say(`${why}, so this game stays ${this.ranked ? 'on the record' : 'just for fun'}`, 'sys');
    this.broadcast();
  }
  setMode(want) {
    if (this.pending || this.hand) {
      this.rankedNext = want === this.ranked ? null : want;
      this.say(want ? 'Everyone agreed: from the next hand this game counts toward your records' : 'Everyone agreed: from the next hand this game is just for fun', 'sys');
      return this.broadcast();
    }
    this.applyMode(want);
    this.persist();
    this.broadcast();
  }
  /**
   * Flip the mode at a hand boundary. Lifetime money is tracked as buy-ins and cash-outs, so the chips
   * on the table "cash out" of the record when a game stops counting and "buy in" when it starts to.
   */
  applyMode(want) {
    this.rankedNext = null;
    if (want === this.ranked) return;
    for (const s of this.seats) {
      const st = s && this.app.db.users[s.uid]?.stats;
      if (!st) continue;
      if (want) st.buyIn += this.cu(s.stack); else st.cashOut += this.cu(s.stack);
    }
    this.ranked = want;
    this.say(want ? 'This game now counts toward lifetime records and head-to-head' : 'This game is now just for fun: nothing is recorded', 'sys');
  }

  standUp(i, quiet) {
    const s = this.seats[i];
    if (!s) return;
    this.applyPending(s);
    this.cashOut(s.uid, s.stack);
    if (!quiet) this.say(`${s.name} leaves with ${this.fmt(s.stack)}`, 'sys');
    this.seats[i] = null;
    this.reqs = this.reqs.filter((r) => r.uid !== s.uid);
    if (this.modeVote) this.tallyMode();
  }

  onLeave(c) { this.removeSeat(this.seatOf(c.uid)); }
  removeSeat(si, byHost) {
    const s = this.seats[si];
    if (!s) return;
    if (byHost) this.say(`The host removed ${s.name}`, 'sys');
    if (this.inHand(si)) {
      s.leaving = true;
      const h = this.hand;
      if (h && h.stage === 'betting' && h.p[h.toAct].seat === si && !this.paused) { clearTimeout(this.t.act); return this.autoAct(false); }
      return this.broadcast();
    }
    this.standUp(si);
    this.afterSeatChange();
  }

  onSitOut(c, v) {
    const si = this.seatOf(c.uid), s = this.seats[si];
    if (!s) return;
    if (v) { if (this.inHand(si)) s.sitOutNext = true; else s.sittingOut = true; }
    else { s.sittingOut = false; s.sitOutNext = false; s.timeouts = 0; }
    this.afterSeatChange();
  }

  onChat(c, m) {
    const now = Date.now();
    if (now - (c.lastChat || 0) < 350) return;
    c.lastChat = now;
    const text = cleanText(m.m);
    if (!text) return;
    const e = { ts: now, uid: c.uid, name: this.seats[this.seatOf(c.uid)]?.name || c.user.name, m: text };
    this.chat.push(e);
    if (this.chat.length > 200) this.chat.shift();
    this.sendAll({ t: 'chat', add: [e] });
  }

  onShow(c, m) {
    const h = this.hand;
    if (!h) return;
    const live = h.stage !== 'done';
    if (live && !this.settings.showLive) return c.err('The host has turned off showing cards during a hand.');
    const idx = h.p.findIndex((p) => p.uid === c.uid);
    if (idx < 0 || !h.showVoluntarily(idx, Math.floor(Number(m.mask)) || 0, live)) return;
    const p = h.p[idx];
    this.say(`${this.nameAt(p.seat)} shows ${pretty(p.hole.filter((_, k) => (p.shown >> k) & 1))}`);
    this.broadcast();
  }

  onRabbit(c) {
    const h = this.hand;
    if (!this.settings.rabbit || !h || !h.p.some((p) => p.uid === c.uid) || !h.doRabbit()) return;
    this.say(`${c.user.name} rabbit hunts: ${pretty(h.rabbit)}`);
    // keep the table as it is long enough to read the cards that would have come
    clearTimeout(this.t.next);
    this.t.next = setTimeout(() => this.cleanup(), TIMING.rabbitHold * TIMING.hold);
    this.broadcast();
  }

  onHost(c, m) {
    if (c.uid !== this.ownerUid) return c.err('Only the host can do that.');
    const users = this.app.db.users;
    switch (m.a) {
      case 'start':
        if (this.eligible().length < 2) return c.err('You need at least two players with chips to start.');
        this.running = true; this.paused = false; this.shortPause = false;
        this.say('The host started the game', 'sys');
        this.broadcast();
        return void this.maybeStart();
      case 'pause':
        if (this.paused && !this.shortPause) return;
        if (m.after && this.hand && this.hand.stage !== 'done') { // let this hand finish first
          this.pauseAfter = true;
          this.say('The game will pause after this hand', 'sys');
          return this.broadcast();
        }
        this.paused = true; this.shortPause = false;
        this.freeze();
        this.say('The host paused the game', 'sys');
        return this.broadcast();
      case 'resume':
        this.paused = false; this.running = true; this.shortPause = false; this.pauseAfter = false;
        this.say('The game resumes', 'sys');
        if (this.hand && this.hand.stage !== 'done') return this.thaw();
        this.broadcast();
        return void this.maybeStart();
      case 'approve': {
        const r = this.reqs.find((x) => x.uid === m.uid);
        if (!r) return;
        this.reqs = this.reqs.filter((x) => x !== r);
        const amount = m.amount !== undefined ? Math.floor(Number(m.amount)) : r.amount;
        if (!(amount > 0)) return c.err('Enter an amount.');
        if (r.kind === 'seat') {
          if (this.seatOf(r.uid) < 0 && users[r.uid]) {
            let i = r.seat;
            if (this.seats[i]) i = this.seats.findIndex((s) => !s);
            if (i < 0) return c.err('The table is full.');
            this.sit(users[r.uid], i, amount, r.name);
          }
        } else {
          const si = this.seatOf(r.uid);
          if (si >= 0) this.addChips(si, amount);
        }
        return this.afterSeatChange();
      }
      case 'deny':
        this.reqs = this.reqs.filter((x) => x.uid !== m.uid);
        return this.broadcast();
      case 'settings': {
        const next = sanitize(m.cfg || {}, this.settings);
        const chipsOut = this.seats.some(Boolean) || Object.keys(this.ledger).length > 0;
        // Switching units changes what every number means, so refuse the whole update rather than half of it.
        if (next.cents !== this.settings.cents && chipsOut) return c.err('End the session before switching between chips and dollars. Nothing was changed.');
        const lastUsed = this.seats.reduce((mx, s, i) => (s ? i : mx), -1);
        if (next.maxSeats <= lastUsed) { next.maxSeats = this.settings.maxSeats; c.err('Someone is sitting in a seat you are removing, so the seat count stays.'); }
        if (next.timeBanks !== this.settings.timeBanks) for (const s of this.seats) if (s) s.banks = next.timeBanks;
        this.settings = next;
        while (this.seats.length < next.maxSeats) this.seats.push(null);
        this.seats.length = next.maxSeats;
        this.reqs = this.reqs.filter((r) => r.seat < next.maxSeats);
        this.say('The host updated the game settings' + (this.hand ? ' (from the next hand)' : ''), 'sys');
        this.persist();
        return this.broadcast();
      }
      case 'stack': {
        const si = this.seatOf(m.uid), s = this.seats[si];
        const target = Math.floor(Number(m.v));
        if (!s || !(target >= 0)) return;
        const delta = target - (this.stackOf(si) + (s.pending || 0));
        if (!delta) return;
        const how = `${delta > 0 ? '+' : '−'}${this.fmt(Math.abs(delta))}`;
        if (this.inHand(si)) { s.pending = (s.pending || 0) + delta; this.say(`The host adjusts ${s.name}'s stack by ${how} after this hand`, 'sys'); }
        else { s.pending = delta; this.applyPending(s); this.say(`The host adjusted ${s.name}'s stack by ${how}`, 'sys'); }
        return this.afterSeatChange();
      }
      case 'kick': return this.removeSeat(this.seatOf(m.uid), true);
      case 'away': {
        const si = this.seatOf(m.uid), s = this.seats[si];
        if (!s) return;
        if (this.inHand(si)) s.sitOutNext = true; else s.sittingOut = true;
        return this.afterSeatChange();
      }
      case 'transfer':
        if (!users[m.uid] || !(this.members[m.uid] || this.seatOf(m.uid) >= 0)) return;
        this.ownerUid = m.uid;
        this.say(`${users[m.uid].name} is now the host`, 'sys');
        this.persist();
        return this.broadcast();
      case 'bomb':
        this.bombNext = !this.bombNext;
        if (this.bombNext) this.say('The next hand is a bomb pot', 'sys');
        return this.broadcast();
      case 'rename':
        this.name = cleanName(m.name) || this.name;
        this.persist();
        return this.broadcast();
      case 'end':
        if (this.pending || (this.hand && this.hand.stage !== 'done')) {
          this.endAfter = { audit: !!m.audit };
          this.say('The session ends after this hand', 'sys');
          return this.broadcast();
        }
        this.endAfter = { audit: !!m.audit };
        return this.cleanup();
      default:
    }
  }

  // ------------------------------------------------------------ the hand loop

  /** Seal a deck and ask the players to cut it. Returns true if a hand is on its way. */
  maybeStart() {
    if (!this.running || this.paused || this.hand || this.pending) return false;
    const elig = this.eligible();
    if (elig.length < 2) return false;

    const N = this.seats.length;
    const from = this.button >= 0 ? this.button : crypto.randomInt(N);
    for (let k = 1; k <= N; k++) { const i = (from + k) % N; if (elig.includes(i)) { this.button = i; break; } }
    this.handNo++;
    const seed = crypto.randomBytes(32); // OS entropy
    const sealed = sealDeck(seed);
    const key = `${this.id}:${this.sessionId}:${this.handNo}`;
    const wait = elig.filter((i) => this.isOnline(this.seats[i].uid));
    this.pending = { key, seed, sealed, seeds: new Map(), elig, wait };
    this.lastMove = Date.now();
    this.sendAll({ t: 'commit', no: this.handNo, key, commits: sealed.commits, seedHash: sealed.seedHash });
    this.t.seed = setTimeout(() => this.deal(), wait.length ? TIMING.seedWait : 0);
    return true;
  }

  onSeed(c, m) {
    const pd = this.pending;
    if (!pd || m.no !== this.handNo) return;
    const si = this.seatOf(c.uid);
    if (si < 0 || !pd.elig.includes(si) || pd.seeds.has(si)) return;
    if (typeof m.seed !== 'string' || !/^[0-9a-f]{32}$/.test(m.seed)) return;
    pd.seeds.set(si, m.seed);
    if (pd.wait.every((i) => pd.seeds.has(i))) { clearTimeout(this.t.seed); this.deal(); }
  }

  deal() {
    const pd = this.pending;
    if (!pd) return;
    this.pending = null;
    clearTimeout(this.t.seed);
    const S = this.settings;
    const players = pd.elig
      .filter((i) => { const s = this.seats[i]; return s && !s.sittingOut && s.stack > 0; })
      .map((i) => ({ seat: i, uid: this.seats[i].uid, stack: this.seats[i].stack, straddle: this.seats[i].straddle }));
    if (players.length < 2 || !this.running || this.paused) { this.handNo--; return this.broadcast(); }
    if (!players.some((p) => p.seat === this.button)) this.button = players[0].seat;

    const seeds = [...pd.seeds.entries()].sort((a, b) => a[0] - b[0]);
    const pi = cutPermutation(pd.key, seeds);
    const bomb = this.bombNext || (S.bombFreq > 0 && this.sinceBomb + 1 >= S.bombFreq);
    this.bombNext = false;
    const h = new Hand({
      no: this.handNo, variant: S.variant, sb: S.sb, bb: S.bb, ante: S.ante, anteType: S.anteType,
      straddle: S.straddle, rit: S.rit, autoMuck: S.autoMuck, bounty72: S.bounty72,
      bomb, bombAnte: S.bombAnte * S.bb, bombDouble: S.bombDouble,
      button: this.button, players, cardAt: (q) => pd.sealed.deck[pi[q]],
    });
    this.fair = { no: this.handNo, key: pd.key, seeds, pi, sealed: pd.sealed };
    this.sessionSeeds.push([this.handNo, toHex(pd.seed)]);
    this.hand = h;
    this.say(`Hand #${h.no} · ${S.variant === 'plo' ? 'Pot-Limit Omaha' : "No-Limit Hold'em"}${bomb ? ' · bomb pot' : ''} · dealer ${this.nameAt(h.button)}`, 'head');
    h.start();
    this.flushEvents();
    this.drive();
  }

  /** Turn engine events into log lines and into cues for the clients (sounds, animation). */
  flushEvents() {
    const h = this.hand;
    if (!h) return;
    const f = (v) => this.fmt(v);
    for (const e of h.events.splice(0)) {
      const who = e.seat !== undefined ? this.nameAt(e.seat) : '';
      switch (e.k) {
        case 'deal': this.ev.push({ k: 'deal' }); break;
        case 'ante': this.say(`${who} antes ${f(e.v)}`); break;
        case 'blind':
          this.say(e.kind === 'sb' ? `${who} posts the small blind ${f(e.v)}` : e.kind === 'bb' ? `${who} posts the big blind ${f(e.v)}`
            : e.kind === 'straddle' ? `${who} straddles ${f(e.v)}` : `${who} puts ${f(e.v)} in the bomb pot`);
          break;
        case 'act': {
          const t = e.a === 'fold' ? 'folds' : e.a === 'check' ? 'checks' : e.a === 'call' ? `calls ${f(e.v)}` : e.a === 'bet' ? `bets ${f(e.v)}` : `raises to ${f(e.v)}`;
          this.say(`${who} ${t}${e.allIn ? ' and is all in' : ''}`);
          this.ev.push({ k: 'act', seat: e.seat, a: e.a, allIn: e.allIn });
          break;
        }
        case 'refund': this.say(`Uncalled ${f(e.v)} returned to ${who}`); break;
        case 'board':
          this.say(`${cap(e.street)}${h.boards.length > 1 ? (e.b ? ' (second board)' : ' (first board)') : ''}: ${pretty(e.cards)}`, 'board');
          this.ev.push({ k: 'board' });
          break;
        case 'reveal':
        case 'show': this.say(`${who} shows ${pretty(e.cards)}${e.desc ? ` (${e.desc})` : ''}`); break;
        case 'muck': this.say(`${who} mucks`); break;
        case 'win': {
          const from = h.pots && h.pots.length > 1 ? (e.pot === 0 ? ' from the main pot' : ` from side pot ${e.pot}`) : '';
          const on = h.boards.length > 1 ? ` on board ${e.board + 1}` : '';
          this.say(`${who} wins ${f(e.v)}${from}${on}${e.desc ? ` with ${e.desc}` : ''}`, 'win');
          this.ev.push({ k: 'win', seat: e.seat });
          break;
        }
        case 'bounty': this.say(`${who} wins with 7-2 and collects ${f(e.v)} in bounties`, 'win'); break;
        case 'beat':
          this.say(`Bad beat: ${who}'s ${e.desc} loses to ${this.nameAt(e.by)}'s ${e.over}`, 'sys');
          this.ev.push({ k: 'beat', seat: e.seat, by: e.by, desc: e.desc, over: e.over });
          break;
        case 'rit': this.say(e.yes ? 'Running it twice' : 'Running it once', 'sys'); break;
        default:
      }
    }
  }

  /** Pause in the middle of a hand: stop every clock where it is. Nothing moves until the host resumes. */
  freeze() {
    const h = this.hand, now = Date.now();
    if (!h || h.stage === 'done') return;
    clearTimeout(this.t.act); clearTimeout(this.t.step); clearTimeout(this.t.vote);
    if (this.turn && this.turn.deadline) { this.turn.left = Math.max(1000, this.turn.deadline - now); this.turn.deadline = 0; }
    if (this.vote && this.vote.deadline) { this.vote.left = Math.max(1000, this.vote.deadline - now); this.vote.deadline = 0; }
  }
  /** Resume: every clock carries on with the time it had left. */
  thaw() {
    const h = this.hand, now = Date.now();
    this.lastMove = now;
    const tn = this.turn, v = this.vote;
    if (h.stage === 'betting' && tn && tn.left && !this.seats[tn.seat]?.leaving) {
      tn.deadline = now + tn.left; delete tn.left;
      this.t.act = setTimeout(() => this.clockExpired(), tn.deadline - now + 300);
      return this.broadcast();
    }
    if (v && v.left) {
      v.deadline = now + v.left; this.t.vote = setTimeout(() => this.endVote(false), v.left); delete v.left;
      return this.broadcast();
    }
    this.drive();
  }

  drive() {
    const h = this.hand;
    if (!h) return;
    this.lastMove = Date.now();
    clearTimeout(this.t.act);
    clearTimeout(this.t.step);
    if (h.stage === 'done') return this.finishHand();
    if (this.paused) { // frozen: the next clock starts when the host resumes
      this.turn = h.stage === 'betting' ? { seat: h.p[h.toAct].seat, deadline: 0, total: 0, bank: false } : null;
      return this.broadcast();
    }
    if (h.stage === 'betting') { this.armClock(); return this.broadcast(); }
    this.turn = null;
    if (h.awaitRit) return this.startVote();
    this.broadcast();
    this.t.step = setTimeout(() => { h.proceed(); this.flushEvents(); this.drive(); }, h.allInRunout ? TIMING.runout : TIMING.street);
  }

  armClock() {
    const h = this.hand, p = h.p[h.toAct], seat = this.seats[p.seat], S = this.settings;
    const idle = { seat: p.seat, deadline: 0, total: 0, bank: false };
    if (!seat || seat.uid !== p.uid || seat.leaving) { this.turn = idle; this.t.act = setTimeout(() => this.autoAct(false), TIMING.autoAct); return; }
    if (!S.decisionTime) { this.turn = idle; return; }
    const ms = S.decisionTime * 1000;
    this.turn = { seat: p.seat, deadline: Date.now() + ms, total: ms, bank: false };
    this.t.act = setTimeout(() => this.clockExpired(), ms + 300);
  }

  clockExpired() {
    const h = this.hand;
    if (!h || h.stage !== 'betting' || this.paused) return;
    const p = h.p[h.toAct], seat = this.seats[p.seat];
    if (seat && seat.banks > 0) {
      // Out of time: spend one time bank for a fixed extension. They chain until the player runs out.
      seat.banks--;
      this.say(`${seat.name} uses a time bank (${seat.banks} left)`, 'sys');
      const ms = this.settings.timeBank * 1000;
      this.turn = { seat: p.seat, deadline: Date.now() + ms, total: ms, bank: true, bankStart: Date.now() };
      this.t.act = setTimeout(() => this.clockExpired(), ms + 300);
      return this.broadcast();
    }
    if (seat) {
      seat.timeouts = (seat.timeouts || 0) + 1;
      if (seat.timeouts >= 2 && !seat.sitOutNext) { seat.sitOutNext = true; this.say(`${seat.name} is away and will sit out`, 'sys'); }
    }
    this.autoAct(true);
  }

  autoAct(timedOut) {
    const h = this.hand;
    if (!h || h.stage !== 'betting' || this.paused) return;
    const si = h.p[h.toAct].seat;
    if (timedOut) this.say(`${this.nameAt(si)} ran out of time`, 'sys');
    this.applyAct(si, h.legal(h.toAct).canCheck ? 'check' : 'fold', 0, false);
  }

  onAct(c, m) {
    const h = this.hand, si = this.seatOf(c.uid);
    if (!h || h.stage !== 'betting' || si < 0 || h.p[h.toAct].seat !== si || h.p[h.toAct].uid !== c.uid) return c.err('It is not your turn.');
    if (this.paused) return c.err('The game is paused.');
    const r = this.applyAct(si, String(m.a), m.v, true);
    if (r.err) c.err(r.err);
  }

  applyAct(si, a, v, manual) {
    const h = this.hand, seat = this.seats[si];
    const r = h.act(h.toAct, a, v);
    if (r.err) return r;
    if (manual && seat) {
      seat.timeouts = 0;
    }
    this.flushEvents();
    this.drive();
    return r;
  }

  startVote() {
    const h = this.hand, v = {};
    for (const p of h.p) if (!p.folded) v[p.seat] = null;
    this.vote = { deadline: Date.now() + TIMING.vote, total: TIMING.vote, v };
    this.broadcast();
    if (this.paused) return this.freeze();
    this.t.vote = setTimeout(() => this.endVote(false), TIMING.vote);
  }
  onRit(c, m) {
    const si = this.seatOf(c.uid);
    if (!this.vote || !(si in this.vote.v) || this.paused) return;
    this.vote.v[si] = !!m.yes;
    if (!m.yes) return this.endVote(false);
    if (Object.values(this.vote.v).every((x) => x === true)) return this.endVote(true);
    this.broadcast();
  }
  endVote(yes) {
    clearTimeout(this.t.vote);
    if (!this.vote || !this.hand) return;
    this.vote = null;
    this.hand.setRit(yes);
    this.flushEvents();
    this.drive();
  }

  finishHand() {
    const h = this.hand, db = this.app.db, S = this.settings;
    this.turn = null;
    this.vote = null;
    for (const p of h.p) {
      const s = this.seats[p.seat];
      if (s && s.uid === p.uid) {
        s.stack = p.stack;
        s.handsBank = (s.handsBank || 0) + 1;
        if (s.handsBank >= S.timeBankHands) { s.handsBank = 0; s.banks = S.timeBanks; }
      }
      const L = this.ledger[p.uid];
      if (L) {
        L.hands = (L.hands || 0) + 1;
        if (this.ranked) { L.rh = (L.rh || 0) + 1; L.rk = (L.rk || 0) + p.stack - p.start; }
      }
      const st = db.users[p.uid]?.stats;
      if (!st || !this.ranked) continue;
      st.hands++;
      if (!h.bomb) { st.vpipD++; if (p.vpip) st.vpip++; if (p.pfr) st.pfr++; }
      if (p.sd) { st.sd++; if (p.won > 0) st.sdWon++; }
      if (p.won > 0) { st.won++; st.bigPot = Math.max(st.bigPot, this.cu(p.won)); }
    }
    // Head-to-head: split each loser's loss among the winners in proportion to what they won.
    const H = (db.h2h ||= {});
    const nets = h.p.map((p) => ({ uid: p.uid, net: this.cu(p.stack - p.start) }));
    const gain = nets.reduce((t, x) => t + Math.max(0, x.net), 0);
    for (let i = 0; this.ranked && i < nets.length; i++) for (let j = i + 1; j < nets.length; j++) {
      const [a, b] = nets[i].uid < nets[j].uid ? [nets[i], nets[j]] : [nets[j], nets[i]];
      if (a.uid === b.uid) continue;
      const r = (H[a.uid + '|' + b.uid] ||= { net: 0, hands: 0, w: 0, l: 0 });
      r.hands++;
      if (a.net > 0 && b.net < 0) { r.net += Math.round((a.net * -b.net) / gain); r.w++; }
      else if (a.net < 0 && b.net > 0) { r.net -= Math.round((b.net * -a.net) / gain); r.l++; }
    }
    // Deck audit: tally every card that actually left the deck.
    const A = db.audit;
    for (const p of h.p) {
      for (const c of p.hole) A.cards[c]++;
      if (h.variant === 'nlh') {
        const [a, b] = p.hole;
        A.nlh++;
        if (a >> 2 === b >> 2) { A.pairs++; if (a >> 2 === 12) A.aces++; }
        if ((a & 3) === (b & 3)) A.suited++;
      }
    }
    const seen = new Set();
    h.boardPos.forEach((pos, b) => pos.forEach((q, i) => { if (!seen.has(q)) { seen.add(q); A.cards[h.boards[b][i]]++; } }));
    this.sinceBomb = h.bomb ? 0 : this.sinceBomb + 1;

    this.persist();
    this.broadcast();
    const hold = h.result.fold ? Math.min(TIMING.foldHold, S.showdownTime * 1000) : S.showdownTime * 1000 + (h.boards.length > 1 ? 1500 : 0);
    this.t.next = setTimeout(() => this.cleanup(), hold * TIMING.hold);
  }

  /** Between hands: apply everything that was waiting, then deal again. */
  cleanup() {
    clearTimeout(this.t.next);
    this.hand = null; this.fair = null; this.vote = null; this.turn = null;
    if (this.rankedNext !== null) this.applyMode(this.rankedNext);
    for (let i = 0; i < this.seats.length; i++) {
      const s = this.seats[i];
      if (!s) continue;
      this.applyPending(s);
      if (s.leaving) { this.standUp(i); continue; }
      if (s.sitOutNext) { s.sittingOut = true; s.sitOutNext = false; }
    }
    if (this.endAfter) { const a = this.endAfter; this.endAfter = null; return this.endSession(a.audit); }
    if (this.pauseAfter) { this.pauseAfter = false; this.paused = true; this.shortPause = false; this.say('The game is paused', 'sys'); }
    // Someone busted and the next hand cannot be dealt: wait for the host instead of dealing the moment
    // chips arrive, so stacks can be topped up or edited in peace.
    if (this.running && !this.paused && this.eligible().length < 2) {
      this.paused = true; this.shortPause = true;
      this.say('Not enough players with chips for another hand. The host resumes the game when everyone is ready.', 'sys');
    }
    this.persist();
    this.broadcast();
    this.maybeStart();
  }

  /** Cash everyone out, file the session under each player's lifetime stats, clear the ledger. */
  endSession(audit) {
    this.clearTimers();
    this.hand = null; this.fair = null; this.pending = null; this.vote = null; this.turn = null;
    this.modeVote = null;
    if (this.rankedNext !== null) this.applyMode(this.rankedNext);
    for (let i = 0; i < this.seats.length; i++) if (this.seats[i]) this.standUp(i, true);
    const db = this.app.db;
    // net = the whole night; rnet/rhands = only the hands that counted toward records.
    const players = Object.entries(this.ledger).map(([uid, L]) => ({
      uid, name: L.name, in: this.cu(L.in), out: this.cu(L.out), net: this.cu(L.out - L.in), hands: L.hands || 0,
      rnet: this.cu(L.rk || 0), rhands: L.rh || 0,
    }));
    if (players.length) {
      const all = players.reduce((t, p) => t + p.hands, 0), rec = players.reduce((t, p) => t + p.rhands, 0);
      const counted = !all ? (this.ranked ? 'all' : 'none') : rec === all ? 'all' : rec ? 'some' : 'none';
      db.sessions.push({ id: this.sessionId, table: this.id, name: this.name, start: this.sessionStart, end: Date.now(), counted, players });
      if (db.sessions.length > 400) db.sessions.splice(0, db.sessions.length - 400);
      for (const p of players) {
        const st = db.users[p.uid]?.stats;
        if (!st || !p.rhands) continue;
        st.sessions++;
        if (p.rnet > 0) st.sessionsWon++;
        st.best = Math.max(st.best, p.rnet);
        st.worst = Math.min(st.worst, p.rnet);
      }
    }
    if (audit && this.sessionSeeds.length) {
      this.sendAll({ t: 'audit', hands: this.sessionSeeds });
      this.say('The host published the deck seed of every hand in this session for a full audit', 'sys');
    }
    this.ledger = {};
    this.sessionId = null; this.sessionStart = null; this.sessionSeeds = [];
    this.running = false; this.paused = false; this.reqs = [];
    this.say('Session ended. Everyone is cashed out and the results are saved.', 'sys');
    this.persist();
    this.broadcast();
  }

  /** Called once a minute: housekeeping that should never be needed, but keeps a table from getting stuck. */
  tick() {
    const S = this.settings, now = Date.now();
    // A hand with a running clock that has not moved for far longer than any decision can take
    // means something went wrong. Cancel it: stacks only change when a hand finishes, so every bet is back.
    const stalled = this.hand && this.hand.stage !== 'done' && !this.paused && S.decisionTime > 0 && now - (this.lastMove || now) > (S.decisionTime + S.timeBank * S.timeBanks + 90) * 1000;
    const stuckShuffle = this.pending && now - (this.lastMove || now) > 30000;
    if (stalled || stuckShuffle) {
      this.say('That hand stalled and was cancelled. All bets were returned.', 'sys');
      this.clearTimers();
      this.pending = null;
      this.modeVote = null;
      return this.cleanup();
    }
    // Close out a session nobody came back to.
    if (this.sessionId && !this.hand && !this.pending && now - this.lastActive > 12 * 3600e3) this.endSession(false);
  }
}
