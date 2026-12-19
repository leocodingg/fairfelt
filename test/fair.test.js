import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { sha256, hmac, toHex, utf8 } from '../shared/sha256.js';
import { sealDeck, cutPermutation, commitment, dealPositions, stream, uniform, permutation } from '../shared/fair.js';
import { chi2p, chi2Uniform } from '../shared/stats.js';

test('sha256 and hmac match Node crypto on random inputs', () => {
  for (let i = 0; i < 1500; i++) {
    const msg = crypto.randomBytes(i % 300);
    assert.equal(toHex(sha256(msg)), crypto.createHash('sha256').update(msg).digest('hex'));
    const key = crypto.randomBytes((i * 7) % 150);
    assert.equal(toHex(hmac(key, msg)), crypto.createHmac('sha256', key).update(msg).digest('hex'));
  }
  assert.equal(toHex(sha256(utf8('abc'))), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('a sealed deck is a full deck and every seal opens only to its own card', () => {
  const { deck, salts, commits, seedHash } = sealDeck(crypto.randomBytes(32));
  assert.deepEqual([...deck].sort((a, b) => a - b), Array.from({ length: 52 }, (_, i) => i));
  assert.equal(new Set(commits).size, 52);
  assert.equal(seedHash.length, 64);
  for (let j = 0; j < 52; j++) {
    assert.equal(commitment(j, deck[j], salts[j]), commits[j]);
    assert.notEqual(commitment(j, (deck[j] + 1) % 52, salts[j]), commits[j]); // a swapped card is caught
    assert.notEqual(commitment((j + 1) % 52, deck[j], salts[j]), commits[j]); // so is a moved one
  }
});

test('the same seed always seals the same deck; a different seed does not', () => {
  const seed = crypto.randomBytes(32);
  assert.deepEqual(sealDeck(seed).commits, sealDeck(seed).commits);
  assert.notDeepEqual(sealDeck(seed).deck, sealDeck(crypto.randomBytes(32)).deck);
});

test('the cut is a permutation that changes when any one player seed changes', () => {
  const seeds = [[0, 'aa'.repeat(16)], [3, 'bb'.repeat(16)], [5, 'cc'.repeat(16)]];
  const a = cutPermutation('t:s:1', seeds);
  assert.deepEqual([...a].sort((x, y) => x - y), Array.from({ length: 52 }, (_, i) => i));
  assert.deepEqual(a, cutPermutation('t:s:1', seeds));
  const b = cutPermutation('t:s:1', [[0, 'aa'.repeat(16)], [3, 'bb'.repeat(15) + 'bc'], [5, 'cc'.repeat(16)]]);
  assert.notDeepEqual(a, b);
  assert.notDeepEqual(a, cutPermutation('t:s:2', seeds));
});

test('deal positions never collide', () => {
  for (const [n, h] of [[2, 2], [10, 2], [6, 4], [10, 4]]) {
    const d = dealPositions(n, h);
    const used = new Set();
    for (let i = 0; i < n; i++) for (let k = 0; k < h; k++) used.add(d.hole(i, k));
    for (let i = 0; i < 5; i++) used.add(d.board(0, i));
    for (let i = 0; i < 5; i++) used.add(d.board(1, i, 0));
    assert.equal(used.size, n * h + 10);
    assert.ok(Math.max(...used) < 52);
    // a second run-out after the flop shares the flop and takes the next two cards
    assert.equal(d.board(1, 2, 3), d.board(0, 2));
    assert.equal(d.board(1, 3, 3), n * h + 5);
  }
});

test('uniform() has no modulo bias and the full pipeline deals every card to every position evenly', () => {
  const next = stream(crypto.randomBytes(32), 'x');
  const draws = new Array(52).fill(0);
  for (let i = 0; i < 260000; i++) draws[uniform(next, 52)]++;
  assert.ok(chi2Uniform(draws).p > 1e-4, 'uniform draw distribution');

  // position x card over many sealed + cut deals
  const N = 6000;
  const grid = Array.from({ length: 52 }, () => new Array(52).fill(0));
  for (let i = 0; i < N; i++) {
    const { deck } = sealDeck(crypto.randomBytes(32));
    const cut = cutPermutation('k:' + i, [[0, crypto.randomBytes(16).toString('hex')], [1, crypto.randomBytes(16).toString('hex')]]);
    for (let q = 0; q < 52; q++) grid[q][deck[cut[q]]]++;
  }
  let x = 0;
  const exp = N / 52;
  for (const row of grid) for (const v of row) x += ((v - exp) ** 2) / exp;
  const p = chi2p(x, 51 * 51);
  assert.ok(p > 1e-4, `position x card chi-square p=${p}`);
});

test('a stacked deck cannot target a player once the cut is applied', () => {
  // Worst case: the "server" always seals the same ordered deck. After the players' cut,
  // seat 0's first card must still be uniform over all 52 cards.
  const stacked = Array.from({ length: 52 }, (_, i) => i);
  const first = new Array(52).fill(0);
  for (let i = 0; i < 20800; i++) {
    const cut = cutPermutation('rig:' + i, [[0, crypto.randomBytes(16).toString('hex')]]);
    first[stacked[cut[0]]]++;
  }
  assert.ok(chi2Uniform(first).p > 1e-4);
});

test('chi-square tail matches known values', () => {
  assert.ok(Math.abs(chi2p(3.841, 1) - 0.05) < 1e-3);
  assert.ok(Math.abs(chi2p(68.669, 51) - 0.05) < 1e-3);
  assert.ok(Math.abs(chi2p(51, 51) - 0.4735) < 5e-3);
  assert.equal(permutation(stream(new Uint8Array(32), 'p'), 5).length, 5);
});
