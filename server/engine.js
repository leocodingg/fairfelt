// One hand of poker as a pure state machine: no timers, no sockets, no randomness.
// Cards come from `cardAt(position)`, which the table wires to the sealed deck.
//
// Life cycle:  new Hand(opts) -> start() -> [ act() ... | proceed() ... ] -> stage === 'done'
//   stage 'betting'   waiting for this.p[this.toAct] to act
//   stage 'roundEnd'  the table calls proceed() (after a short pause for the UI)
//   stage 'done'      this.result holds the payouts; stacks are final

import { bestHand, describeScore, describeHolding } from '../shared/cards.js';

const P5 = 13 ** 5; // score / P5 = hand category (3 = three of a kind)

export class Hand {
  constructor(o) {
    this.no = o.no;
    this.variant = o.variant === 'plo' ? 'plo' : 'nlh';
    this.nHole = this.variant === 'plo' ? 4 : 2;
    this.potLimit = this.variant === 'plo';
    this.sbAmt = o.sb;
    this.bbAmt = o.bb;
    this.ante = o.ante || 0;
    this.anteType = o.anteType === 'bb' ? 'bb' : 'all';
    this.allowStraddle = !!o.straddle;
    this.ritMode = o.rit || 'no'; // 'no' | 'ask' | 'always'
    this.autoMuck = o.autoMuck !== false;
    this.bounty72 = o.bounty72 || 0;
    this.bomb = !!o.bomb;
    this.bombAnte = o.bombAnte || 0;
    this.cardAt = o.cardAt;

    // Players in dealing order: first seat to the dealer's left ... dealer last.
    const seats = [...o.players].sort((a, b) => a.seat - b.seat);
    let bi = seats.findIndex((s) => s.seat === o.button);
    if (bi < 0) bi = seats.length - 1;
    const order = seats.slice(bi + 1).concat(seats.slice(0, bi + 1));
    this.p = order.map((s) => ({
      seat: s.seat, uid: s.uid, stack: s.stack, start: s.stack, straddle: !!s.straddle,
      hole: [], holePos: [], bet: 0, total: 0,
      folded: false, allIn: false, acted: false, level: 0,
      vpip: false, pfr: false, sd: false,
      show: false, shown: 0, mucked: false, won: 0, last: null, scores: null,
    }));
    this.n = this.p.length;
    this.button = this.p[this.n - 1].seat;

    this.boards = [[]];
    this.boardPos = [[]];
    this.shared = 0; // cards the second board has in common with the first
    this.rit = false;
    if (this.bomb && o.bombDouble) { this.boards.push([]); this.boardPos.push([]); }

    this.dead = 0; // antes: in the pot, but not part of anyone's matched bet
    this.street = 'preflop';
    this.stage = 'betting';
    this.toAct = -1;
    this.cur = 0; // bet to match on this street
    this.minRaise = this.bbAmt; // size of the last full bet or raise
    this.aggressor = -1;
    this.settled = false;
    this.allInRunout = false;
    this.awaitRit = false;
    this.sbIdx = this.bbIdx = this.straddleIdx = -1;
    this.events = [];
    this.result = null;
    this.pots = null;
    this.rabbit = null;
    this.rabbitPos = null;
  }

  // ---------------------------------------------------------------- dealing

  start() {
    const P = this.p, n = this.n;
    for (let k = 0; k < this.nHole; k++) {
      for (let i = 0; i < n; i++) {
        const q = i + k * n;
        P[i].hole.push(this.cardAt(q));
        P[i].holePos.push(q);
      }
    }
    this.base = n * this.nHole;
    this.events.push({ k: 'deal' });

    if (this.bomb) {
      // Bomb pot: everyone puts in the same amount and the hand starts on the flop.
      for (const p of P) this.events.push({ k: 'blind', kind: 'bomb', seat: p.seat, v: this.pay(p, this.bombAnte, 'live') });
      this.street = 'flop';
      this.dealAll();
      this.beginRound();
      return;
    }

    this.sbIdx = n === 2 ? 1 : 0; // heads-up: the dealer is the small blind
    this.bbIdx = n === 2 ? 0 : 1;
    if (this.ante > 0 && this.anteType === 'all') {
      for (const p of P) { const v = this.pay(p, this.ante, 'dead'); if (v) this.events.push({ k: 'ante', seat: p.seat, v }); }
    }
    const sb = P[this.sbIdx], bb = P[this.bbIdx];
    this.events.push({ k: 'blind', kind: 'sb', seat: sb.seat, v: this.pay(sb, this.sbAmt, 'bet') });
    this.events.push({ k: 'blind', kind: 'bb', seat: bb.seat, v: this.pay(bb, this.bbAmt, 'bet') });
    if (this.ante > 0 && this.anteType === 'bb') {
      const v = this.pay(bb, this.ante, 'dead');
      if (v) this.events.push({ k: 'ante', seat: bb.seat, v });
    }
    this.cur = this.bbAmt;
    this.minRaise = this.bbAmt;

    let first = n === 2 ? this.sbIdx : 2 % n;
    if (this.allowStraddle && n >= 3) {
      const u = P[2 % n];
      if (u.straddle && u.stack >= this.bbAmt * 2) {
        this.events.push({ k: 'blind', kind: 'straddle', seat: u.seat, v: this.pay(u, this.bbAmt * 2, 'bet') });
        this.cur = this.bbAmt * 2;
        this.minRaise = this.bbAmt * 2;
        this.straddleIdx = 2 % n;
        first = 3 % n;
      }
    }
    this.stage = 'betting';
    this.toAct = this.nextFrom(first);
    if (this.toAct < 0) this.stage = 'roundEnd';
  }

  dealBoard(b) {
    const B = this.boards[b];
    const count = B.length === 0 ? 3 : 1;
    const fresh = [];
    for (let i = 0; i < count; i++) {
      const idx = B.length;
      const q = b === 0 || idx < this.shared ? this.base + idx : this.base + 5 + (idx - this.shared);
      const c = this.cardAt(q);
      B.push(c);
      this.boardPos[b].push(q);
      fresh.push(c);
    }
    this.events.push({ k: 'board', b, cards: fresh, street: B.length === 3 ? 'flop' : B.length === 4 ? 'turn' : 'river' });
  }

  dealAll() {
    for (let b = 0; b < this.boards.length; b++) if (this.boards[b].length < 5) this.dealBoard(b);
  }

  // ---------------------------------------------------------------- betting

  pay(p, amount, kind) {
    const v = Math.min(p.stack, amount);
    p.stack -= v;
    if (kind === 'dead') this.dead += v;
    else { p.total += v; if (kind === 'bet') p.bet += v; }
    if (p.stack === 0) p.allIn = true;
    return v;
  }

  potTotal() {
    let t = this.dead;
    for (const p of this.p) t += p.total;
    return t;
  }

  /** The bet this player actually has to match (a short all-in can't force more than it holds). */
  target(p) {
    const others = this.p.filter((q) => q !== p && !q.folded);
    if (others.some((q) => !q.allIn)) return this.cur;
    return Math.min(this.cur, Math.max(0, ...others.map((q) => q.bet)));
  }

  needsAction(p) {
    if (p.folded || p.allIn) return false;
    if (p.bet < this.target(p)) return true;
    if (p.acted) return false;
    // Nothing to call and hasn't acted: only worth asking if someone could respond.
    return this.p.some((q) => q !== p && !q.folded && !q.allIn);
  }

  nextFrom(start) {
    for (let k = 0; k < this.n; k++) {
      const i = (start + k) % this.n;
      if (this.needsAction(this.p[i])) return i;
    }
    return -1;
  }

  beginRound() {
    for (const p of this.p) { p.bet = 0; p.acted = false; p.level = 0; if (!p.folded) p.last = null; }
    this.cur = 0;
    this.minRaise = this.bbAmt;
    this.aggressor = -1;
    this.settled = false;
    this.stage = 'betting';
    this.toAct = this.nextFrom(0);
    if (this.toAct < 0) this.stage = 'roundEnd';
  }

  /** What the player at index idx may do right now. Raise amounts are "raise to" totals for the street. */
  legal(idx) {
    const p = this.p[idx];
    const need = Math.max(0, this.target(p) - p.bet);
    const toCall = Math.min(need, p.stack);
    const allInTo = p.bet + p.stack;
    const othersCanAct = this.p.some((q) => q !== p && !q.folded && !q.allIn);
    // A player who already acted may only re-raise if the bet grew by a full raise since.
    const reopened = !p.acted || this.cur - p.level >= this.minRaise;
    const canRaise = allInTo > this.cur && othersCanAct && reopened;
    const pot = this.potTotal();
    const min = Math.min(this.cur + this.minRaise, allInTo);
    let max = allInTo;
    if (this.potLimit) max = Math.max(min, Math.min(allInTo, this.cur + pot + need));
    return { toCall, need, canCheck: need === 0, canRaise, min, max, pot, cur: this.cur };
  }

  act(idx, a, amount) {
    if (this.stage !== 'betting' || idx !== this.toAct) return { err: 'It is not your turn.' };
    const p = this.p[idx];
    const L = this.legal(idx);
    const pre = this.street === 'preflop';
    if (a === 'bet') a = 'raise';
    if (a === 'allin') { amount = p.bet + p.stack; a = L.canRaise && amount > this.cur ? 'raise' : 'call'; }
    if (a === 'call' && L.toCall === 0) a = 'check';

    if (a === 'fold') {
      p.folded = true;
      p.last = { a: 'fold' };
    } else if (a === 'check') {
      if (!L.canCheck) return { err: 'You cannot check here.' };
      p.last = { a: 'check' };
    } else if (a === 'call') {
      this.pay(p, L.toCall, 'bet');
      p.last = { a: 'call', v: p.bet };
      if (pre) p.vpip = true;
    } else if (a === 'raise') {
      if (!L.canRaise) return { err: 'You cannot raise here.' };
      amount = Math.floor(Number(amount));
      if (!Number.isFinite(amount)) return { err: 'Enter an amount.' };
      if (amount > L.max) amount = L.max;
      if (amount < L.min) return { err: `The minimum is ${L.min}.` };
      const opening = this.cur === 0;
      const size = amount - this.cur;
      this.pay(p, amount - p.bet, 'bet');
      if (size >= this.minRaise) this.minRaise = size; // a short all-in does not change the raise size
      this.cur = amount;
      this.aggressor = idx;
      p.last = { a: opening ? 'bet' : 'raise', v: amount };
      if (pre) { p.vpip = true; p.pfr = true; }
    } else {
      return { err: 'Unknown action.' };
    }
    if (p.allIn && a !== 'fold') p.last.allIn = true;
    p.acted = true;
    p.level = this.cur;
    this.events.push({ k: 'act', seat: p.seat, a: p.last.a, v: p.last.v, allIn: !!p.last.allIn });

    const live = this.p.filter((q) => !q.folded);
    if (live.length === 1) { this.finishFold(live[0]); return { ok: true }; }
    const nx = this.nextFrom((idx + 1) % this.n);
    if (nx >= 0) this.toAct = nx;
    else { this.toAct = -1; this.stage = 'roundEnd'; }
    return { ok: true };
  }

  /** End of a betting round: hand back any bet nobody could match, then sweep bets into the pot. */
  settle() {
    let top = null, max = 0, second = 0;
    for (const p of this.p) {
      if (p.bet > max) { second = max; max = p.bet; top = p; }
      else if (p.bet > second) second = p.bet;
    }
    if (top && max > second) {
      const r = max - second;
      top.stack += r; top.bet -= r; top.total -= r;
      if (top.stack > 0) top.allIn = false;
      this.events.push({ k: 'refund', seat: top.seat, v: r });
    }
    for (const p of this.p) p.bet = 0;
    this.settled = true;
  }

  /** Called by the table whenever stage === 'roundEnd'. Each call advances one visible step. */
  proceed() {
    if (this.stage !== 'roundEnd') return;
    if (!this.settled) this.settle();
    if (this.boards.every((b) => b.length === 5)) return this.showdown();

    const live = this.p.filter((p) => !p.folded);
    const actors = live.filter((p) => !p.allIn).length;
    if (actors <= 1) {
      if (!this.allInRunout) {
        // No more betting is possible: table the hands, then run out the board.
        this.allInRunout = true;
        for (const p of live) { p.show = true; this.events.push({ k: 'reveal', seat: p.seat, cards: p.hole }); }
        if (this.boards.length === 1 && this.ritMode !== 'no') {
          if (this.ritMode === 'always') this.setRit(true);
          else this.awaitRit = true;
        }
        return;
      }
      if (this.awaitRit) return;
      if (this.rit) this.dealBoard(this.boards[0].length < 5 ? 0 : 1); // first run fully, then the second
      else this.dealAll();
      return;
    }
    this.dealAll();
    this.street = this.boards[0].length === 3 ? 'flop' : this.boards[0].length === 4 ? 'turn' : 'river';
    this.beginRound();
  }

  setRit(yes) {
    this.awaitRit = false;
    if (yes && this.boards.length === 1 && this.boards[0].length < 5) {
      this.rit = true;
      this.shared = this.boards[0].length;
      this.boards.push([...this.boards[0]]);
      this.boardPos.push([...this.boardPos[0]]);
    }
    this.events.push({ k: 'rit', yes: this.rit });
  }

  // ---------------------------------------------------------------- payouts

  /** Main pot and side pots from each player's total contribution. */
  computePots() {
    const live = [];
    this.p.forEach((p, i) => { if (!p.folded) live.push(i); });
    const levels = [...new Set(live.map((i) => this.p[i].total))].sort((a, b) => a - b);
    const pots = [];
    let prev = 0, first = true;
    for (const L of levels) {
      let v = 0;
      for (const p of this.p) v += Math.min(p.total, L) - Math.min(p.total, prev);
      if (first) { v += this.dead; first = false; }
      const e = live.filter((i) => this.p[i].total >= L);
      if (v > 0) {
        const last = pots[pots.length - 1];
        if (last && last.e.length === e.length) last.v += v;
        else pots.push({ v, e });
      }
      prev = L;
    }
    let extra = 0;
    for (const p of this.p) extra += Math.max(0, p.total - prev);
    if (extra) {
      if (pots.length) pots[pots.length - 1].v += extra;
      else pots.push({ v: extra, e: live });
    }
    return pots;
  }

  finishFold(w) {
    this.settle();
    const total = this.potTotal();
    w.stack += total;
    w.won = total;
    this.toAct = -1;
    this.pots = [{ v: total, e: [w.seat] }];
    this.result = { fold: true, wins: [{ seat: w.seat, v: total, pot: 0, board: 0, desc: '' }] };
    this.events.push({ k: 'win', seat: w.seat, v: total, pot: 0, board: 0, desc: '' });
    this.payBounty();
    this.stage = 'done';
  }

  showdown() {
    const nb = this.boards.length;
    const live = this.p.filter((p) => !p.folded);
    for (const p of live) {
      p.sd = true;
      p.scores = this.boards.map((b) => bestHand(this.variant, p.hole, b).score);
    }
    const pots = this.computePots();
    const wins = [];
    pots.forEach((pot, pi) => {
      for (let b = 0; b < nb; b++) {
        const share = Math.floor(pot.v / nb) + (b < pot.v % nb ? 1 : 0); // odd chip to the first board
        if (!share) continue;
        const el = pot.e.map((i) => this.p[i]);
        const best = Math.max(...el.map((p) => p.scores[b]));
        const ws = el.filter((p) => p.scores[b] === best); // already in order from the dealer's left
        const each = Math.floor(share / ws.length);
        let rem = share - each * ws.length;
        for (const w of ws) {
          const v = each + (rem-- > 0 ? 1 : 0);
          w.won += v;
          wins.push({ seat: w.seat, v, pot: pi, board: b, desc: describeScore(best) });
        }
      }
    });

    // Who has to show: on an all-in run-out everyone already has. Otherwise the last
    // aggressor shows first, and later players may muck a hand that cannot win.
    if (!this.allInRunout) {
      const showAll = !this.autoMuck || nb > 1;
      const first = this.aggressor >= 0 && !this.p[this.aggressor].folded ? this.aggressor : this.p.findIndex((p) => !p.folded);
      let bestShown = -1, opened = false;
      for (let k = 0; k < this.n; k++) {
        const p = this.p[(first + k) % this.n];
        if (p.folded) continue;
        if (showAll || !opened || p.won > 0 || p.scores[0] >= bestShown) {
          p.show = true; opened = true;
          bestShown = Math.max(bestShown, p.scores[0]);
          this.events.push({ k: 'show', seat: p.seat, cards: p.hole, desc: describeScore(p.scores[0]) });
        } else {
          p.mucked = true;
          this.events.push({ k: 'muck', seat: p.seat });
        }
      }
    }
    for (const p of live) p.stack += p.won;
    for (const w of wins) this.events.push({ k: 'win', ...w });
    this.toAct = -1;
    this.pots = pots.map((pot) => ({ v: pot.v, e: pot.e.map((i) => this.p[i].seat) }));
    this.result = { fold: false, wins };
    // Bad beat: someone tabled three of a kind or better and still won nothing.
    let beat = null;
    for (const p of live) {
      if (p.won > 0 || !p.show) continue;
      const best = Math.max(...p.scores);
      if (Math.floor(best / P5) >= 3 && (!beat || best > beat.score)) beat = { seat: p.seat, score: best };
    }
    const winner = wins.find((w) => w.pot === 0);
    if (beat && winner) {
      this.result.beat = { seat: beat.seat, by: winner.seat, desc: describeScore(beat.score), over: winner.desc };
      this.events.push({ k: 'beat', ...this.result.beat });
    }
    this.payBounty();
    this.stage = 'done';
  }

  /** 7-2 game: win the main pot holding seven-deuce and everyone dealt in pays you. */
  payBounty() {
    if (!this.bounty72 || this.variant !== 'nlh') return;
    for (const w of this.p) {
      if (w.folded || !this.result.wins.some((x) => x.seat === w.seat && x.pot === 0)) continue;
      const r = [w.hole[0] >> 2, w.hole[1] >> 2].sort((a, b) => a - b);
      if (r[0] !== 0 || r[1] !== 5) continue;
      if (!w.show) { w.show = true; w.mucked = false; this.events.push({ k: 'show', seat: w.seat, cards: w.hole, desc: '' }); }
      let got = 0;
      for (const o of this.p) {
        if (o === w) continue;
        const v = Math.min(o.stack, this.bounty72);
        o.stack -= v; got += v;
      }
      w.stack += got;
      this.result.bounty = { seat: w.seat, v: got };
      this.events.push({ k: 'bounty', seat: w.seat, v: got });
    }
  }

  // ---------------------------------------------------------------- after the hand

  canRabbit() {
    return this.stage === 'done' && !this.rabbit && !!this.result?.fold && this.boards.length === 1 && this.boards[0].length < 5;
  }

  doRabbit() {
    if (!this.canRabbit()) return false;
    this.rabbit = []; this.rabbitPos = [];
    for (let i = this.boards[0].length; i < 5; i++) {
      const q = this.base + i;
      this.rabbit.push(this.cardAt(q));
      this.rabbitPos.push(q);
    }
    return true;
  }

  /** A player turns over some of their own cards: after the hand, or during it if the table allows. mask bit k = hole card k. */
  showVoluntarily(idx, mask, duringHand) {
    const p = this.p[idx];
    if (this.stage !== 'done' && (!duringHand || p.folded)) return false; // mid-hand: only a live hand can be exposed
    const before = p.shown;
    p.shown |= mask & ((1 << this.nHole) - 1);
    return p.shown !== before;
  }

  holding(idx) {
    const p = this.p[idx];
    return p.folded ? '' : describeHolding(this.variant, p.hole, this.boards[0]);
  }
}
