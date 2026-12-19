// The player's side of the fair-deal protocol: what a browser checks, hand by hand.
// The table UI and the automated tests both use this exact class.

import { cutPermutation, commitment, dealPositions, sealDeck, commitsDigest } from './fair.js';
import { cardStr } from './cards.js';
import { fromHex } from './sha256.js';

export class HandProof {
  /** commit = the server's {no, key, commits, seedHash} message; mySeed = the seed this browser sent, if any. */
  constructor(commit, mySeed) {
    this.no = commit.no;
    this.key = commit.key;
    this.commits = commit.commits;
    this.seedHash = commit.seedHash;
    this.digest = commitsDigest(commit.commits);
    this.witnessed = !commit.replay; // false if we joined mid-hand and only saw the seals afterwards
    this.mySeed = mySeed || null;
    this.cut = null;
    this.seeds = null;
    this.seedIn = null; // true = our seed is part of the cut; null = we did not send one
    this.checked = new Map();
    this.where = new Map();
    this.ok = 0;
    this.bad = [];
  }

  /** Feed every table state for this hand. Each newly visible card is checked once. */
  update(state) {
    const f = state.fair, h = state.hand;
    if (!f || !h || f.no !== this.no) return;
    if (!this.cut) {
      if (f.key !== this.key) this.bad.push({ why: 'The hand id changed after the deck was sealed.' });
      this.seeds = f.seeds;
      this.cut = cutPermutation(this.key, f.seeds);
      // Only players dealt into the hand take part in the cut.
      const dealtIn = h.order.includes(state.me.seat);
      this.seedIn = this.mySeed && dealtIn ? f.seeds.some(([seat, hex]) => seat === state.me.seat && hex === this.mySeed) : null;
    }
    const pos = dealPositions(h.order.length, h.nHole);
    const visible = [];
    h.order.forEach((seat, i) => {
      const cs = state.seats[seat]?.cards;
      if (cs) cs.forEach((cd, k) => { if (cd) visible.push([pos.hole(i, k), cd]); });
    });
    h.boards.forEach((B, b) => B.forEach((cd, i) => visible.push([pos.board(b, i, h.shared), cd])));
    if (h.rabbit) h.rabbit.forEach((cd, i) => visible.push([pos.board(0, h.boards[0].length + i), cd]));

    for (const [q, cd] of visible) {
      const id = q + ':' + cd;
      if (this.checked.has(id)) continue;
      const o = f.open[q];
      const slot = this.cut[q];
      let ok = !!o && cardStr(o[0]) === cd && commitment(slot, o[0], o[1]) === this.commits[slot];
      // the same card must never turn up in two places
      if (this.where.has(cd) && this.where.get(cd) !== q) ok = false;
      this.where.set(cd, q);
      this.checked.set(id, ok);
      if (ok) this.ok++;
      else this.bad.push({ q, card: cd, why: `Card ${cd} at deal position ${q} does not match its seal.` });
    }
  }

  get status() { return this.bad.length ? 'bad' : this.ok ? 'ok' : 'pending'; }

  /** What we keep after the hand, for the session tally and the optional end-of-session audit. */
  summary() {
    return { no: this.no, status: this.status, cards: this.ok, bad: this.bad.length, witnessed: this.witnessed, seedIn: this.seedIn, seedHash: this.seedHash, digest: this.digest };
  }
}

/**
 * End-of-session audit: given a revealed server seed, confirm it is the seed that was
 * committed to before the hand and that it reproduces the exact 52 seals we were shown.
 */
export function auditSeed(record, seedHex) {
  const sealed = sealDeck(fromHex(seedHex));
  return sealed.seedHash === record.seedHash && commitsDigest(sealed.commits) === record.digest;
}
