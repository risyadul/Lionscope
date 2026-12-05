/**
 * Seeded deterministic PRNG (xoshiro128** seeded via splitmix32) for repeatable
 * launch-order shuffles, bootstrap resampling, and permutation tests.
 */

function normalizeSeed(seed) {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return seed >>> 0;
  }
  const text = String(seed ?? 0);
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

function splitmix32(state) {
  let a = state >>> 0;
  return () => {
    a = (a + 0x9e3779b9) >>> 0;
    let t = a ^ (a >>> 16);
    t = Math.imul(t, 0x21f0aaad) >>> 0;
    t = t ^ (t >>> 15);
    t = Math.imul(t, 0x735a2d97) >>> 0;
    return (t ^ (t >>> 15)) >>> 0;
  };
}

function rotl(x, k) {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

export function createRng(seed = 20261204) {
  const init = splitmix32(normalizeSeed(seed));
  let s0 = init();
  let s1 = init();
  let s2 = init();
  let s3 = init();
  if ((s0 | s1 | s2 | s3) === 0) s0 = 1;

  function nextUint32() {
    const result = Math.imul(rotl(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (s1 << 9) >>> 0;
    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = rotl(s3, 11);
    return result;
  }

  function next() {
    return nextUint32() / 0x100000000;
  }

  function nextInt(bound) {
    if (!Number.isInteger(bound) || bound <= 0) {
      throw new RangeError(`bound must be a positive integer, got ${bound}`);
    }
    if (bound === 1) return 0;
    const limit = 0x100000000 - (0x100000000 % bound);
    let r = nextUint32();
    while (r >= limit) {
      r = nextUint32();
    }
    return r % bound;
  }

  function sampleWithReplacement(items, k = items.length) {
    const out = new Array(k);
    const n = items.length;
    for (let i = 0; i < k; i++) {
      out[i] = items[nextInt(n)];
    }
    return out;
  }

  function shuffle(items) {
    for (let i = items.length - 1; i > 0; i--) {
      const j = nextInt(i + 1);
      const tmp = items[i];
      items[i] = items[j];
      items[j] = tmp;
    }
    return items;
  }

  return { nextUint32, next, nextInt, sampleWithReplacement, shuffle };
}
