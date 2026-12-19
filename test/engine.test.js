import test from 'node:test';
import assert from 'node:assert/strict';
import { Hand } from '../server/engine.js';
import { eval5, bestHand, describeScore, cardIndex } from '../shared/cards.js';

const C = (s) => s.split(' ').map(cardIndex);

/** Build a hand from explicit hole cards and board (deck order follows the deal rule). */
function rigged(opts, holes, board, board2 = []) {
  const n = holes.length, h = holes[0].length;
  const deck = new Array(52).fill(-1);
  holes.forEach((cs, i) => cs.forEach((c, k) => { deck[i + k * n] = c; }));
  board.forEach((c, i) => { deck[n * h + i] = c; });
  board2.forEach((c, i) => { deck[n * h + 5 + i] = c; });
  const used = new Set(deck.filter((c) => c >= 0));
  let fill = 0;
  for (let q = 0; q < 52; q++) if (deck[q] < 0) { while (used.has(fill)) fill++; deck[q] = fill; used.add(fill); }
  return new Hand({ no: 1, variant: 'nlh', sb: 5, bb: 10, ...opts, cardAt: (q) => deck[q] });
}
const players = (stacks, extra = {}) => stacks.map((stack, seat) => ({ seat, uid: 'u' + seat, stack, ...extra }));
const bySeat = (h, seat) => h.p.findIndex((p) => p.seat === seat);
const act = (h, seat, a, v) => { const r = h.act(bySeat(h, seat), a, v); assert.ok(r.ok, `${a} by seat ${seat}: ${r.err}`); };
const run = (h) => { let g = 0; while (h.stage === 'roundEnd' && g++ < 40) { if (h.awaitRit) h.setRit(false); h.proceed(); } };

test('hand ranking order and descriptions', () => {
  const order = [
    'As Kd 9c 7h 3s', '2c 2d 9c 7h 3s', 'Ks Kd 9c 9h 3s', '7s 7d 7c Kh 3s', 'As 2d 3c 4h 5s',
    '6s 2d 3c 4h 5s', 'As Js 9s 7s 3s', 'Ks Kd Kc 9h 9s', '2s 2d 2c 2h 3s', 'As 2s 3s 4s 5s', 'As Ks Qs Js Ts',
  ].map((s) => eval5(C(s)));
  for (let i = 1; i < order.length; i++) assert.ok(order[i] > order[i - 1], `rank ${i}`);
  assert.equal(describeScore(order[10]), 'Royal flush');
  assert.equal(describeScore(order[4]), 'Straight, Five high');
  assert.equal(describeScore(order[7]), 'Full house, Kings full of Nines');
  assert.equal(describeScore(eval5(C('Ks Kd 9c 9h 3s'))), 'Two pair, Kings and Nines');
  // kickers decide
  assert.ok(eval5(C('As Ad Kc 7h 3s')) > eval5(C('Ah Ac Qc 7d 3d')));
  assert.equal(eval5(C('As Ad Kc 7h 3s')), eval5(C('Ah Ac Kd 7d 3d')));
});

test('omaha uses exactly two hole cards', () => {
  // Four spades on board, one spade in hand: not a flush in Omaha, a flush in Hold'em.
  const board = C('2s 5s 9s Ks 3d');
  assert.ok(describeScore(bestHand('nlh', C('As Qd'), board).score).startsWith('Flush'));
  assert.ok(!describeScore(bestHand('plo', C('As Qd Jc Th'), board).score).startsWith('Flush'));
  assert.ok(describeScore(bestHand('plo', C('As Qs Jc Th'), board).score).startsWith('Flush'));
});

test('heads-up: dealer posts the small blind and acts first before the flop, last after', () => {
  const h = rigged({ players: players([1000, 1000]), button: 0 }, [C('Ah Ad'), C('7c 2d')], C('Ks 9s 4d 3c 2h'));
  h.start();
  assert.equal(h.p[h.sbIdx].seat, 0);
  assert.equal(h.p[h.toAct].seat, 0);
  act(h, 0, 'call'); act(h, 1, 'check');
  run(h);
  assert.equal(h.street, 'flop');
  assert.equal(h.p[h.toAct].seat, 1);
});

test('big blind gets the option; an uncalled bet comes back', () => {
  const h = rigged({ players: players([1000, 1000, 1000]), button: 0 }, [C('Ah Ad'), C('7c 2d'), C('Ks Qs')], C('Kd 9s 4d 3c 2h'));
  h.start(); // seats: 1 = SB, 2 = BB, 0 = dealer / first to act
  act(h, 0, 'call'); act(h, 1, 'call');
  assert.equal(h.p[h.toAct].seat, 2);
  assert.ok(h.legal(h.toAct).canCheck && h.legal(h.toAct).canRaise);
  act(h, 2, 'raise', 60); act(h, 0, 'fold'); act(h, 1, 'fold');
  assert.equal(h.stage, 'done');
  const bb = h.p[bySeat(h, 2)];
  assert.equal(bb.stack, 1000 + 10 + 10); // wins the two limps; its own raise is returned
  assert.equal(h.p.reduce((s, p) => s + p.stack, 0), 3000);
});

test('a short all-in raise does not reopen the betting, a full one does', () => {
  const h = rigged({ players: [{ seat: 0, uid: 'a', stack: 1000 }, { seat: 1, uid: 'b', stack: 40 + 5 }, { seat: 2, uid: 'c', stack: 1000 }], button: 2, sb: 5, bb: 10 },
    [C('Ah Ad'), C('7c 2d'), C('Ks Qs')], C('Kd 9s 4d 3c 2h'));
  h.start(); // seat 0 = SB, seat 1 = BB, seat 2 = dealer, first to act
  act(h, 2, 'raise', 30); // full raise, size 20
  act(h, 0, 'call');
  act(h, 1, 'allin'); // to 45: a raise of 15, less than 20
  const L = h.legal(bySeat(h, 2));
  assert.equal(L.toCall, 15);
  assert.equal(L.canRaise, false);
  act(h, 2, 'call');
  // seat 0 also already acted at 30
  assert.equal(h.legal(bySeat(h, 0)).canRaise, false);
});

test('side pots: short stack wins the main pot only', () => {
  const h = rigged({ players: players([100, 500, 500]), button: 2 }, [C('Ah Ad'), C('Kc Kd'), C('7s 2s')], C('Qd 9s 4d 3c 8h'));
  h.start(); // seat0 SB(5) AA, seat1 BB(10) KK, seat2 dealer 72
  act(h, 2, 'raise', 300);
  act(h, 0, 'allin'); // 100 total
  act(h, 1, 'call'); // 300
  run(h);
  act(h, 1, 'check'); act(h, 2, 'check'); run(h);
  act(h, 1, 'check'); act(h, 2, 'check'); run(h);
  act(h, 1, 'check'); act(h, 2, 'check'); run(h);
  assert.equal(h.stage, 'done');
  assert.equal(h.p[bySeat(h, 0)].stack, 300); // main pot 100 x 3
  assert.equal(h.p[bySeat(h, 1)].stack, 500 - 300 + 400); // side pot 200 x 2
  assert.equal(h.p[bySeat(h, 2)].stack, 200);
  assert.equal(h.pots.length, 2);
});

test('split pot: odd chip goes to the first player left of the dealer', () => {
  const h = rigged({ players: players([1000, 1000, 1000]), button: 2, sb: 5, bb: 10 }, [C('Ah Kd'), C('As Kc'), C('7s 2s')], C('Qd Js Td 3c 8h'));
  h.start();
  act(h, 2, 'call'); act(h, 0, 'call'); act(h, 1, 'check'); run(h);
  act(h, 0, 'bet', 15); act(h, 1, 'call'); act(h, 2, 'fold'); run(h);
  while (h.stage !== 'done') { act(h, 0, 'check'); act(h, 1, 'check'); run(h); }
  assert.equal(h.p[bySeat(h, 0)].stack, 1000 + 5); // pot 60 = 30/30 ... 10 dead from seat 2
  assert.equal(h.p[bySeat(h, 1)].stack, 1000 + 5);
  // now an odd pot: 3-way limp, one folds on the flop to nothing -> 30 split 15/15; make it odd with an ante
  const g = rigged({ players: players([1000, 1000, 1000]), button: 2, sb: 5, bb: 10, ante: 1 }, [C('Ah Kd'), C('As Kc'), C('7s 2s')], C('Qd Js Td 3c 8h'));
  g.start();
  act(g, 2, 'fold'); act(g, 0, 'call'); act(g, 1, 'check'); run(g);
  while (g.stage !== 'done') { act(g, 0, 'check'); act(g, 1, 'check'); run(g); }
  assert.equal(g.p[bySeat(g, 0)].stack, 1000 - 11 + 12); // 23 chips: 12 to the first seat left of the dealer
  assert.equal(g.p[bySeat(g, 1)].stack, 1000 - 11 + 11);
});

test('run it twice splits the pot across two boards', () => {
  const h = rigged({ players: players([500, 500]), button: 0, rit: 'always' }, [C('Ah Ad'), C('Kc Kd')], C('Qd 9s 4d 3c 8h'), C('Ks 2c'));
  h.start();
  act(h, 0, 'allin'); act(h, 1, 'call');
  run(h);
  assert.equal(h.stage, 'done');
  assert.equal(h.boards.length, 2);
  assert.equal(h.boards[0].length, 5); assert.equal(h.boards[1].length, 5);
  assert.equal(h.p.reduce((s, p) => s + p.stack, 0), 1000);
});

test('run it twice after the flop keeps the flop and deals two different turns and rivers', () => {
  const h = rigged({ players: players([500, 500]), button: 0, rit: 'always' }, [C('Ah Ad'), C('Kc Kd')], C('Qd 9s 4d 3c 8h'), C('Ks 2c'));
  h.start();
  act(h, 0, 'call'); act(h, 1, 'check'); run(h);
  act(h, 1, 'allin'); act(h, 0, 'call'); run(h);
  assert.deepEqual(h.boards[1].slice(0, 3), h.boards[0].slice(0, 3));
  assert.deepEqual(h.boards[1].slice(3), C('Ks 2c'));
  assert.equal(h.p[bySeat(h, 0)].stack, 500); // aces win run one, kings make a set on run two
  assert.equal(h.p[bySeat(h, 1)].stack, 500);
});

test('7-2 bounty is paid by everyone dealt in', () => {
  const h = rigged({ players: players([1000, 1000, 1000]), button: 2, bounty72: 50 }, [C('7h 2d'), C('Kc Kd'), C('As Qs')], C('Qd 9s 4d 3c 8h'));
  h.start();
  act(h, 2, 'fold'); act(h, 0, 'raise', 40); act(h, 1, 'fold');
  assert.equal(h.stage, 'done');
  assert.equal(h.p[bySeat(h, 0)].stack, 1000 + 10 + 100);
  assert.ok(h.p[bySeat(h, 0)].show);
});

test('pot limit caps the raise at the size of the pot', () => {
  const h = rigged({ variant: 'plo', players: players([1000, 1000, 1000]), button: 0, sb: 5, bb: 10 },
    [C('Ah Ad 5c 6c'), C('Kc Kd 8s 9s'), C('As Qs Jh Th')], C('Qd 9d 4d 3c 8h'));
  h.start();
  const L = h.legal(h.toAct);
  assert.equal(L.max, 35); // call 10, then raise by the pot of 25
  assert.equal(L.min, 20);
});

test('bad beat: trips shown down and beaten is flagged; a card can be exposed mid-hand only by a live hand', () => {
  const h = rigged({ players: players([1000, 1000, 1000]), button: 2, autoMuck: false }, [C('Jh Jd'), C('As Ks'), C('7c 2d')], C('Jc 9s 4s 3d 2s'));
  h.start(); // seat 0 flops trip jacks, seat 1 rivers the flush
  assert.equal(h.showVoluntarily(bySeat(h, 0), 1, false), false, 'not allowed mid-hand unless the table permits it');
  assert.equal(h.showVoluntarily(bySeat(h, 0), 1, true), true);
  assert.equal(h.p[bySeat(h, 0)].shown, 1);
  act(h, 2, 'fold');
  assert.equal(h.showVoluntarily(bySeat(h, 2), 1, true), false, 'a folded hand stays dead');
  act(h, 0, 'call'); act(h, 1, 'check'); run(h);
  while (h.stage !== 'done') { act(h, 0, 'check'); act(h, 1, 'check'); run(h); }
  assert.deepEqual({ seat: h.result.beat.seat, by: h.result.beat.by }, { seat: 0, by: 1 });
  assert.equal(h.result.beat.desc, 'Three of a kind, Jacks');
  assert.ok(h.result.beat.over.startsWith('Flush'));
});

// ------------------------------------------------------------------ fuzz

function rng32(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

test('fuzz: 6000 random hands keep every chip accounted for and always finish', () => {
  const rnd = rng32(20261218);
  const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  let showdowns = 0, rits = 0, sidePots = 0, bombs = 0;
  for (let t = 0; t < 6000; t++) {
    const n = ri(2, 10);
    const variant = rnd() < 0.3 ? 'plo' : 'nlh';
    const bb = [2, 10, 20, 100][ri(0, 3)];
    const seatsAll = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].sort(() => rnd() - 0.5).slice(0, n);
    const ps = seatsAll.map((seat) => ({ seat, uid: 'u' + seat, stack: ri(1, rnd() < 0.3 ? bb * 3 : bb * 150), straddle: rnd() < 0.3 }));
    const deck = Array.from({ length: 52 }, (_, i) => i);
    for (let i = 51; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [deck[i], deck[j]] = [deck[j], deck[i]]; }
    const bomb = rnd() < 0.1;
    const h = new Hand({
      no: t, variant, sb: Math.floor(bb / 2), bb,
      ante: rnd() < 0.3 ? ri(1, bb) : 0, anteType: rnd() < 0.5 ? 'bb' : 'all',
      straddle: rnd() < 0.5, rit: ['no', 'ask', 'always'][ri(0, 2)], autoMuck: rnd() < 0.7,
      bounty72: rnd() < 0.2 ? bb : 0, bomb, bombAnte: bb * ri(1, 5), bombDouble: rnd() < 0.5,
      button: seatsAll[ri(0, n - 1)], players: ps, cardAt: (q) => { assert.ok(q >= 0 && q < 52, 'deck position ' + q); return deck[q]; },
    });
    const total = ps.reduce((s, p) => s + p.stack, 0);
    h.start();
    if (bomb) bombs++;
    let guard = 0;
    while (h.stage !== 'done') {
      assert.ok(guard++ < 2000, 'hand did not finish');
      if (h.stage === 'roundEnd') {
        if (h.awaitRit) h.setRit(rnd() < 0.6);
        h.proceed();
        continue;
      }
      const i = h.toAct;
      assert.ok(i >= 0 && !h.p[i].folded && !h.p[i].allIn, 'actor is live');
      const L = h.legal(i);
      assert.ok(L.toCall >= 0 && L.min <= L.max, 'legal ranges');
      const x = rnd();
      let r;
      if (L.canRaise && x < 0.25) r = h.act(i, 'raise', ri(L.min, L.max));
      else if (L.canRaise && x < 0.30) r = h.act(i, 'allin');
      else if (x < 0.78) r = h.act(i, L.canCheck ? 'check' : 'call');
      else r = h.act(i, 'fold');
      assert.ok(r.ok, r.err);
      // chips on the table always equal chips that left the stacks
      if (h.stage !== 'done') assert.equal(h.p.reduce((s, p) => s + p.stack, 0) + h.potTotal(), total);
    }
    assert.equal(h.p.reduce((s, p) => s + p.stack, 0), total, 'chips conserved');
    for (const p of h.p) assert.ok(p.stack >= 0 && Number.isInteger(p.stack));
    assert.equal(h.result.wins.reduce((s, w) => s + w.v, 0), h.pots.reduce((s, x) => s + x.v, 0));
    if (!h.result.fold) {
      showdowns++;
      if (h.pots.length > 1) sidePots++;
      if (h.rit) rits++;
      for (const b of h.boards) assert.equal(b.length, 5);
      assert.equal(new Set(h.boards.flat().concat(h.p.flatMap((p) => p.hole))).size,
        new Set(h.boardPos.flat()).size + h.n * h.nHole, 'no card dealt twice');
    }
    if (h.canRabbit()) { assert.ok(h.doRabbit()); assert.equal(h.boards[0].length + h.rabbit.length, 5); }
  }
  assert.ok(showdowns > 1000 && rits > 50 && sidePots > 100 && bombs > 100, `coverage ${showdowns}/${rits}/${sidePots}/${bombs}`);
});
