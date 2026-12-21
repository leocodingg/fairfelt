import test from 'node:test';
import assert from 'node:assert/strict';
import { equity, eval7 } from '../shared/equity.js';
import { bestHand, cardIndex } from '../shared/cards.js';

const C = (s) => s.split(' ').map(cardIndex);
const near = (x, want, tol, what) => assert.ok(Math.abs(x - want) <= tol, `${what}: got ${(x * 100).toFixed(2)}%, expected about ${(want * 100).toFixed(1)}%`);

test('the fast seven-card ranking orders hands exactly like the reference evaluator', () => {
  for (let t = 0; t < 150000; t++) {
    const d = [...Array(52).keys()];
    for (let i = 0; i < 9; i++) { const j = i + Math.floor(Math.random() * (52 - i)); [d[i], d[j]] = [d[j], d[i]]; }
    const board = d.slice(0, 5), a = d.slice(5, 7), b = d.slice(7, 9);
    const ref = Math.sign(bestHand('nlh', a, board).score - bestHand('nlh', b, board).score);
    const got = Math.sign(eval7([...a, ...board]) - eval7([...b, ...board]));
    if (ref !== got) assert.fail(`order differs for ${a} vs ${b} on ${board}`);
  }
});

test('win chances: exact once the flop is out, and matching the textbook numbers before it', () => {
  // exact counts
  let r = equity('nlh', [C('9s 9h'), C('Ad Kd')], C('9d 4d 2c'));
  assert.equal(r.exact, true); assert.equal(r.runs, 990);
  // the flush draw wins with 7 clean diamonds unless the board pairs; count it the slow way
  let win = 0, n = 0;
  const used = new Set([...C('9s 9h Ad Kd 9d 4d 2c')]);
  const deck = [...Array(52).keys()].filter((c) => !used.has(c));
  for (let i = 0; i < deck.length; i++) for (let j = i + 1; j < deck.length; j++) {
    const board = [...C('9d 4d 2c'), deck[i], deck[j]];
    const a = bestHand('nlh', C('9s 9h'), board).score, b = bestHand('nlh', C('Ad Kd'), board).score;
    win += a > b ? 1 : a === b ? 0.5 : 0; n++;
  }
  assert.equal(r.eq[0], win / n, 'flop equity equals a brute-force count with the reference evaluator');
  near(r.eq[0] + r.eq[1], 1, 1e-12, 'chances add up to 100%');

  r = equity('nlh', [C('9s 9h'), C('Ad Kd')], C('9d 4d 2c Js'));
  assert.equal(r.runs, 44);
  // on the turn the draw needs a diamond that does not pair the board: 7 of 44 cards
  assert.equal(r.eq[1], 7 / 44);

  r = equity('nlh', [C('9s 9h'), C('Ad Kd')], C('9d 4d 2c Js 3d'));
  assert.deepEqual(r.eq, [0, 1]);

  // before the flop: sampled, but close to the known figures
  near(equity('nlh', [C('As Ah'), C('Kd Kc')], []).eq[0], 0.82, 0.012, 'aces against kings');
  near(equity('nlh', [C('As Ks'), C('Qd Qh')], []).eq[0], 0.46, 0.012, 'ace-king suited against queens');
  near(equity('nlh', [C('7h 2d'), C('As Ac')], []).eq[0], 0.12, 0.012, 'seven-deuce against aces');
  const three = equity('nlh', [C('As Ks'), C('Qd Qh'), C('7c 6c')], []).eq;
  near(three[0] + three[1] + three[2], 1, 1e-9, 'three players add up to 100%');
  // the same two cards in other suits: a tie almost every time
  near(equity('nlh', [C('As Kh'), C('Ad Kc')], []).eq[0], 0.5, 0.01, 'identical hands');
  // every screen must show the same number
  assert.deepEqual(equity('nlh', [C('Js Jh'), C('Ad Qd')], []), equity('nlh', [C('Js Jh'), C('Ad Qd')], []));

  // Omaha uses exactly two hole cards: a board flush does not help someone holding one spade
  r = equity('plo', [C('As Kd Qc Jh'), C('2s 3s 7d 8c')], C('9s 6s 4s Kc Td'));
  assert.deepEqual(r.eq, [0, 1]);
  r = equity('plo', [C('As Ah Kd Kc'), C('9s 8s 7h 6h')], C('5s 4d 2c'));
  assert.equal(r.exact, true);
  near(r.eq[0] + r.eq[1], 1, 1e-12, 'Omaha adds up to 100%');
});
