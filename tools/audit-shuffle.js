// Statistical audit of the whole dealing pipeline, exactly as the table uses it:
// OS entropy -> sealed deck -> players' cut -> deal order.
//
//   npm run audit            50,000 deals (about a minute)
//   npm run audit 500000     as many as you like
//
// It asks three questions a rigged or sloppy shuffle would fail:
//   1. Does every card land in every deal position equally often?      (52 x 52 chi-square)
//   2. Is every one of the 1,326 starting hands equally likely?         (1,326-bin chi-square)
//   3. Do pairs, suited hands and aces show up at the textbook rates?   (z-scores)
// A p-value is the chance a perfectly fair deck would look at least this uneven.
// Anything above 0.001 is unremarkable; tiny values on repeated runs would mean bias.

import crypto from 'node:crypto';
import { sealDeck, cutPermutation } from '../shared/fair.js';
import { chi2p } from '../shared/stats.js';

const N = Math.max(1000, Number(process.argv[2]) || 50000);
const grid = Array.from({ length: 52 }, () => new Uint32Array(52));
const combos = new Uint32Array(1326);
const comboIndex = (a, b) => { const lo = Math.min(a, b), hi = Math.max(a, b); return (hi * (hi - 1)) / 2 + lo; };
let pairs = 0, suited = 0, aces = 0, hands = 0;

const t0 = Date.now();
for (let i = 0; i < N; i++) {
  const { deck } = sealDeck(crypto.randomBytes(32));
  const seeds = [];
  for (let s = 0; s < 6; s++) seeds.push([s, crypto.randomBytes(16).toString('hex')]);
  const cut = cutPermutation('audit:t:' + i, seeds);
  const order = cut.map((slot) => deck[slot]);
  for (let q = 0; q < 52; q++) grid[q][order[q]]++;
  // six-handed Hold'em: seat k holds deal positions k and k + 6
  for (let k = 0; k < 6; k++) {
    const a = order[k], b = order[k + 6];
    if (k === 0) combos[comboIndex(a, b)]++;
    hands++;
    if (a >> 2 === b >> 2) { pairs++; if (a >> 2 === 12) aces++; }
    if ((a & 3) === (b & 3)) suited++;
  }
}

let x1 = 0;
for (const row of grid) for (const v of row) x1 += ((v - N / 52) ** 2) / (N / 52);
let x2 = 0;
for (const v of combos) x2 += ((v - N / 1326) ** 2) / (N / 1326);
const p1 = chi2p(x1, 51 * 51), p2 = chi2p(x2, 1325);
const z = (seen, p) => (seen - hands * p) / Math.sqrt(hands * p * (1 - p));
const rate = (label, seen, p) => console.log(`  ${label.padEnd(14)} ${((100 * seen) / hands).toFixed(3)}%   expected ${(100 * p).toFixed(3)}%   z = ${z(seen, p).toFixed(2)}`);

console.log(`\n${N.toLocaleString()} deals through seal -> cut -> deal (${((Date.now() - t0) / 1000).toFixed(1)}s)\n`);
console.log(`  card x position   chi-square ${x1.toFixed(1)} on 2601 df   p = ${p1.toFixed(4)}`);
console.log(`  starting hands    chi-square ${x2.toFixed(1)} on 1325 df   p = ${p2.toFixed(4)}\n`);
rate('pocket pairs', pairs, 3 / 51);
rate('suited', suited, 12 / 51);
rate('pocket aces', aces, 6 / 1326);
const zs = [z(pairs, 3 / 51), z(suited, 12 / 51), z(aces, 6 / 1326)];
const ok = p1 > 0.001 && p2 > 0.001 && zs.every((v) => Math.abs(v) < 3.3);
console.log(`\n${ok ? 'PASS: consistent with a uniformly random deal.' : 'LOOK CLOSER: at least one statistic is unusual. Run it again; a fair deck fails this about 1 run in 300.'}\n`);
process.exit(ok ? 0 : 1);
