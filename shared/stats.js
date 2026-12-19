// Chi-square tail probability, used by the deck audit (in the lobby and in tools/).

function lnGamma(z) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = z, tmp = z + 5.5;
  tmp -= (z + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / z);
}

/** Regularized upper incomplete gamma Q(a, x). */
function gammaQ(a, x) {
  if (x <= 0) return 1;
  const lead = Math.exp(-x + a * Math.log(x) - lnGamma(a));
  if (x < a + 1) {
    let ap = a, del = 1 / a, sum = del;
    for (let n = 0; n < 20000; n++) {
      ap++; del *= x / ap; sum += del;
      if (Math.abs(del) < Math.abs(sum) * 1e-15) break;
    }
    return Math.min(1, Math.max(0, 1 - sum * lead));
  }
  const TINY = 1e-300;
  let b = x + 1 - a, c = 1 / TINY, d = 1 / b, h = d;
  for (let i = 1; i < 20000; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b; if (Math.abs(d) < TINY) d = TINY;
    c = b + an / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-15) break;
  }
  return Math.min(1, Math.max(0, lead * h));
}

/** P(X >= x) for a chi-square variable with k degrees of freedom. */
export const chi2p = (x, k) => gammaQ(k / 2, x / 2);

/** Chi-square statistic of observed counts against a uniform expectation. */
export function chi2Uniform(counts) {
  const n = counts.reduce((s, v) => s + v, 0);
  if (!n) return { x: 0, p: 1, n: 0 };
  const exp = n / counts.length;
  let x = 0;
  for (const v of counts) x += ((v - exp) ** 2) / exp;
  return { x, p: chi2p(x, counts.length - 1), n };
}
