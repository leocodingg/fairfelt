// Win chances for an all-in: how often each hand ends up best once the board is complete.
// Ties count as an equal share. Few cards to come (flop, turn): every possible run-out is counted, so
// the numbers are exact. Many to come (before the flop): a large fixed sample of run-outs, drawn from
// a generator seeded by the cards themselves, so every player's screen shows the same numbers.
// This only describes the deal. It never touches it.
import { eval5 } from './cards.js';

const B = [0, 0, 0, 0, 0];
const ALL = [0, 0, 0, 0, 0, 0, 0];

/** Best score for one hand on a complete five-card board. */
function score(plo, hole, board) {
  let best = -1;
  if (plo) {
    for (let a = 0; a < hole.length; a++) for (let b = a + 1; b < hole.length; b++) {
      B[0] = hole[a]; B[1] = hole[b];
      for (let x = 0; x < 3; x++) for (let y = x + 1; y < 4; y++) for (let z = y + 1; z < 5; z++) {
        B[2] = board[x]; B[3] = board[y]; B[4] = board[z];
        const s = eval5(B);
        if (s > best) best = s;
      }
    }
    return best;
  }
  ALL[0] = hole[0]; ALL[1] = hole[1];
  for (let i = 0; i < 5; i++) ALL[2 + i] = board[i];
  return eval7(ALL);
}

const CNT = new Int8Array(13), SUIT = new Int32Array(4);
const bits = (m) => { let n = 0; while (m) { m &= m - 1; n++; } return n; };
const top = (m, k) => { let n = bits(m); while (n-- > k) m &= m - 1; return m; }; // keep the k highest ranks
const straight = (m) => { for (let h = 12; h >= 4; h--) if (((m >> (h - 4)) & 31) === 31) return h; return (m & 0x100F) === 0x100F ? 3 : -1; };

/**
 * Rank the best five of seven cards in one pass. Only the order of the results matters (higher is
 * better, equal is a tie); the test suite checks that order against eval5 on a million random hands.
 */
export function eval7(c) {
  CNT.fill(0); SUIT.fill(0);
  let rm = 0;
  for (let i = 0; i < 7; i++) { const r = c[i] >> 2; CNT[r]++; SUIT[c[i] & 3] |= 1 << r; rm |= 1 << r; }
  for (let s = 0; s < 4; s++) if (bits(SUIT[s]) >= 5) { // with seven cards a flush rules out quads and full houses
    const st = straight(SUIT[s]);
    return st >= 0 ? (8 << 26) | st : (5 << 26) | top(SUIT[s], 5);
  }
  let quad = -1, t1 = -1, t2 = -1, p1 = -1, p2 = -1;
  for (let r = 12; r >= 0; r--) {
    const n = CNT[r];
    if (n === 4) quad = r;
    else if (n === 3) { if (t1 < 0) t1 = r; else if (t2 < 0) t2 = r; }
    else if (n === 2) { if (p1 < 0) p1 = r; else if (p2 < 0) p2 = r; }
  }
  if (quad >= 0) return (7 << 26) | (quad << 13) | top(rm & ~(1 << quad), 1);
  if (t1 >= 0 && (t2 >= 0 || p1 >= 0)) return (6 << 26) | (t1 << 13) | Math.max(t2, p1);
  const st = straight(rm);
  if (st >= 0) return (4 << 26) | st;
  if (t1 >= 0) return (3 << 26) | (t1 << 13) | top(rm & ~(1 << t1), 2);
  if (p2 >= 0) return (2 << 26) | ((p1 * 13 + p2) << 13) | top(rm & ~(1 << p1) & ~(1 << p2), 1);
  if (p1 >= 0) return (1 << 26) | (p1 << 13) | top(rm & ~(1 << p1), 3);
  return top(rm, 5);
}

function mulberry32(a) {
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const choose = (n, k) => { let r = 1; for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1); return Math.round(r); };

/**
 * @param variant 'nlh' or 'plo'
 * @param holes   one array of card numbers (0..51) per player still in the hand
 * @param board   the cards dealt so far (0 to 5)
 * @param dead    other cards known to be gone (optional)
 * @returns {{ eq: number[], exact: boolean, runs: number }} eq sums to 1
 */
export function equity(variant, holes, board, dead = [], samples = 30000) {
  const plo = variant === 'plo', n = holes.length, need = 5 - board.length;
  const used = new Set([...board, ...dead, ...holes.flat()]);
  const deck = [];
  for (let c = 0; c < 52; c++) if (!used.has(c)) deck.push(c);
  const wins = new Array(n).fill(0), full = board.slice(), sc = new Array(n);
  const tally = () => {
    let top = -1, cnt = 0;
    for (let p = 0; p < n; p++) { const s = sc[p] = score(plo, holes[p], full); if (s > top) { top = s; cnt = 1; } else if (s === top) cnt++; }
    for (let p = 0; p < n; p++) if (sc[p] === top) wins[p] += 1 / cnt;
  };
  let runs = 0;
  const exact = choose(deck.length, need) <= 5000;
  if (exact) {
    const rec = (from, at) => {
      if (at === 5) { tally(); runs++; return; }
      for (let i = from; i < deck.length; i++) { full[at] = deck[i]; rec(i + 1, at + 1); }
    };
    rec(0, board.length);
  } else {
    let seed = 0x9E3779B9;
    for (const c of [...holes.flat(), 99, ...board]) seed = Math.imul(seed ^ (c + 1), 0x85EBCA6B) ^ (seed >>> 13);
    const rnd = mulberry32(seed), m = deck.length;
    for (; runs < samples; runs++) {
      for (let k = 0; k < need; k++) { // partial Fisher-Yates: the first `need` cards of a fresh shuffle
        const j = k + Math.floor(rnd() * (m - k));
        const t = deck[k]; deck[k] = deck[j]; deck[j] = t;
        full[board.length + k] = deck[k];
      }
      tally();
    }
  }
  return { eq: wins.map((w) => w / runs), exact, runs };
}
