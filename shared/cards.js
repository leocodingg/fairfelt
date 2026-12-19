// Cards are integers 0..51: rank = c >> 2 (0 = Two ... 12 = Ace), suit = c & 3 (c d h s).

export const RANKS = '23456789TJQKA';
export const SUITS = 'cdhs';
export const cardStr = (c) => RANKS[c >> 2] + SUITS[c & 3];
export const cardIndex = (s) => RANKS.indexOf(s[0]) * 4 + SUITS.indexOf(s[1]);

const ONE = ['Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Jack', 'Queen', 'King', 'Ace'];
const MANY = ['Twos', 'Threes', 'Fours', 'Fives', 'Sixes', 'Sevens', 'Eights', 'Nines', 'Tens', 'Jacks', 'Queens', 'Kings', 'Aces'];
const P5 = 13 ** 5;

/** Score a 5-card hand. Higher is better; equal scores tie. */
export function eval5(cs) {
  const r = [cs[0] >> 2, cs[1] >> 2, cs[2] >> 2, cs[3] >> 2, cs[4] >> 2].sort((a, b) => b - a);
  const s0 = cs[0] & 3;
  const flush = (cs[1] & 3) === s0 && (cs[2] & 3) === s0 && (cs[3] & 3) === s0 && (cs[4] & 3) === s0;
  const count = new Array(13).fill(0);
  for (const x of r) count[x]++;
  const groups = [];
  for (let x = 12; x >= 0; x--) if (count[x]) groups.push([count[x], x]);
  groups.sort((a, b) => b[0] - a[0] || b[1] - a[1]);

  let straight = -1;
  if (groups.length === 5) {
    if (r[0] - r[4] === 4) straight = r[0];
    else if (r[0] === 12 && r[1] === 3) straight = 3; // A-2-3-4-5
  }

  let cat, tb;
  if (straight >= 0 && flush) { cat = 8; tb = [straight]; }
  else if (groups[0][0] === 4) { cat = 7; tb = [groups[0][1], groups[1][1]]; }
  else if (groups[0][0] === 3 && groups[1][0] === 2) { cat = 6; tb = [groups[0][1], groups[1][1]]; }
  else if (flush) { cat = 5; tb = r; }
  else if (straight >= 0) { cat = 4; tb = [straight]; }
  else if (groups[0][0] === 3) { cat = 3; tb = [groups[0][1], groups[1][1], groups[2][1]]; }
  else if (groups[0][0] === 2 && groups[1][0] === 2) { cat = 2; tb = [groups[0][1], groups[1][1], groups[2][1]]; }
  else if (groups[0][0] === 2) { cat = 1; tb = [groups[0][1], groups[1][1], groups[2][1], groups[3][1]]; }
  else { cat = 0; tb = r; }

  let score = cat;
  for (let i = 0; i < 5; i++) score = score * 13 + (tb[i] ?? 0);
  return score;
}

const COMBOS = {};
for (const n of [5, 6, 7]) {
  const list = [];
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++)
    for (let d = c + 1; d < n; d++) for (let e = d + 1; e < n; e++) list.push([a, b, c, d, e]);
  COMBOS[n] = list;
}

/**
 * Best 5-card hand. Hold'em: any 5 of hole + board.
 * Omaha: exactly 2 hole cards and exactly 3 board cards.
 */
export function bestHand(variant, hole, board) {
  let best = -1, cards = null;
  if (variant === 'plo') {
    if (board.length < 3) return { score: -1, cards: [] };
    for (let a = 0; a < hole.length; a++) for (let b = a + 1; b < hole.length; b++)
      for (let x = 0; x < board.length; x++) for (let y = x + 1; y < board.length; y++)
        for (let z = y + 1; z < board.length; z++) {
          const cs = [hole[a], hole[b], board[x], board[y], board[z]];
          const s = eval5(cs);
          if (s > best) { best = s; cards = cs; }
        }
  } else {
    const all = hole.concat(board);
    if (all.length < 5) return { score: -1, cards: [] };
    for (const ix of COMBOS[all.length]) {
      const cs = [all[ix[0]], all[ix[1]], all[ix[2]], all[ix[3]], all[ix[4]]];
      const s = eval5(cs);
      if (s > best) { best = s; cards = cs; }
    }
  }
  return { score: best, cards };
}

export function describeScore(score) {
  if (score < 0) return '';
  const cat = Math.floor(score / P5);
  let rest = score % P5;
  const tb = [];
  for (let i = 4; i >= 0; i--) { tb[i] = rest % 13; rest = Math.floor(rest / 13); }
  switch (cat) {
    case 8: return tb[0] === 12 ? 'Royal flush' : `Straight flush, ${ONE[tb[0]]} high`;
    case 7: return `Four of a kind, ${MANY[tb[0]]}`;
    case 6: return `Full house, ${MANY[tb[0]]} full of ${MANY[tb[1]]}`;
    case 5: return `Flush, ${ONE[tb[0]]} high`;
    case 4: return `Straight, ${ONE[tb[0]]} high`;
    case 3: return `Three of a kind, ${MANY[tb[0]]}`;
    case 2: return `Two pair, ${MANY[tb[0]]} and ${MANY[tb[1]]}`;
    case 1: return `Pair of ${MANY[tb[0]]}`;
    default: return `${ONE[tb[0]]} high`;
  }
}

/** What a player holds right now, for the "your hand" hint. */
export function describeHolding(variant, hole, board) {
  const { score } = bestHand(variant, hole, board);
  if (score >= 0) return describeScore(score);
  if (variant === 'plo') return '';
  const [a, b] = [hole[0] >> 2, hole[1] >> 2];
  return a === b ? `Pair of ${MANY[a]}` : `${ONE[Math.max(a, b)]} high`;
}
