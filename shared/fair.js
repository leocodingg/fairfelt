// The fair-deal protocol. Used by the server to deal and by every browser to check.
//
//   1. SEAL   The server shuffles a deck with its own secret 256-bit seed and
//             publishes 52 commitments, one per deck slot:
//                 commit[j] = SHA256("j:card:salt")
//             A commitment pins the card in slot j without revealing it.
//   2. CUT    Only after the seals are out, every seated player's browser sends
//             fresh randomness. Those seeds define a public permutation ("the cut")
//             that decides which sealed slot is dealt at which position.
//   3. DEAL   The card at deal position q is the sealed slot cut[q]. Positions are
//             fixed by rule (hole cards round-robin from the dealer's left, then
//             the board), so nothing can depend on the betting.
//   4. CHECK  Whenever a card becomes visible to you, the server hands over its
//             salt and your browser recomputes the commitment.
//
// Because the deck was sealed before the cut existed, and the cut depends on
// randomness the server could not know when it sealed, neither side can steer
// who gets what: any fixed deck composed with an independent uniform cut is a
// uniformly random deal. Folded hands stay private; only shown cards are opened.

import { sha256, hmac, toHex, utf8 } from './sha256.js';

/** Deterministic stream of 32-bit words: HMAC-SHA256(key, label || counter). */
export function stream(key, label) {
  const tag = utf8(label);
  let counter = 0, block = null, pos = 32;
  return () => {
    if (pos + 4 > 32) {
      const msg = new Uint8Array(tag.length + 4);
      msg.set(tag);
      new DataView(msg.buffer).setUint32(tag.length, counter++);
      block = hmac(key, msg);
      pos = 0;
    }
    const v = ((block[pos] << 24) | (block[pos + 1] << 16) | (block[pos + 2] << 8) | block[pos + 3]) >>> 0;
    pos += 4;
    return v;
  };
}

/** Unbiased integer in [0, n): rejection sampling, so there is no modulo bias. */
export function uniform(next, n) {
  const limit = Math.floor(0x100000000 / n) * n;
  for (;;) {
    const v = next();
    if (v < limit) return v % n;
  }
}

/** Fisher-Yates shuffle of 0..n-1 driven by the stream. */
export function permutation(next, n = 52) {
  const a = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = uniform(next, i + 1);
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

export const commitment = (slot, card, salt) => toHex(sha256(utf8(`${slot}:${card}:${salt}`)));

/** Step 1: shuffle and seal a deck from a secret seed (Uint8Array of 32 bytes). */
export function sealDeck(seed) {
  const deck = permutation(stream(seed, 'deck'));
  const salts = deck.map((_, j) => toHex(hmac(seed, utf8('salt:' + j)).subarray(0, 16)));
  const commits = deck.map((card, j) => commitment(j, card, salts[j]));
  return { deck, salts, commits, seedHash: toHex(sha256(seed)) };
}

/** Step 2: the public cut. seeds = [[seatIndex, hex], ...] sorted by seat. */
export function cutPermutation(handKey, seeds) {
  const material = utf8('cut|' + handKey + '|' + seeds.map(([seat, hex]) => seat + ':' + hex).join(','));
  return permutation(stream(sha256(material), 'cut'));
}

/** Step 3: where each card of a hand sits in the deal order. */
export function dealPositions(nPlayers, nHole) {
  const base = nPlayers * nHole;
  return {
    hole: (orderIndex, k) => orderIndex + k * nPlayers,
    // board 0 is the main board; board 1 is a second run-out / second board.
    // `shared` = how many cards board 1 has in common with board 0.
    board: (b, i, shared = 0) => (b === 0 || i < shared ? base + i : base + 5 + (i - shared)),
  };
}

/** One digest for all 52 seals, used by the optional end-of-session audit. */
export const commitsDigest = (commits) => toHex(sha256(utf8(commits.join(''))));
