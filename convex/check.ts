// Rule-based answer checking. No AI. Equal forms such as 1/2, 0.5, 2/4 and 50%
// count as the same answer. Returns null when the answer can't be compared by
// rule (a written explanation), so the caller can decide what to do.

type Num = { n: bigint; d: bigint }; // exact rational, d > 0

function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) [a, b] = [b, a % b];
  return a;
}

function make(n: bigint, d: bigint): Num | null {
  if (d === 0n) return null;
  if (d < 0n) [n, d] = [-n, -d];
  const g = gcd(n, d) || 1n;
  return { n: n / g, d: d / g };
}

function parseDecimal(s: string): Num | null {
  const m = /^([+-]?)(\d*)(?:\.(\d+))?$/.exec(s);
  if (!m || (m[2] === "" && m[3] === undefined)) return null;
  const frac = m[3] ?? "";
  const n = BigInt((m[2] || "0") + frac) * (m[1] === "-" ? -1n : 1n);
  return make(n, 10n ** BigInt(frac.length));
}

// Parses "3", "-2.5", "3/4", "1 1/2", "50%", "$4.50". Units and labels that
// follow a number, like "12 cm" or "4 apples", are dropped.
export function parseNumber(raw: string): Num | null {
  let s = raw.trim().toLowerCase().replace(/,/g, "").replace(/\s+/g, " ");
  s = s.replace(/^\$/, "").replace(/^(x|y|n|a|b)\s*=\s*/, "");
  const percent = s.endsWith("%");
  if (percent) s = s.slice(0, -1).trim();
  s = s.replace(/\s*[a-z][a-z .]*$/, "").trim(); // trailing units

  let value: Num | null = null;
  const mixed = /^([+-]?)(\d+) (\d+)\/(\d+)$/.exec(s);
  const fraction = /^([+-]?\d*\.?\d+)\/([+-]?\d*\.?\d+)$/.exec(s);
  if (mixed) {
    const sign = mixed[1] === "-" ? -1n : 1n;
    const whole = BigInt(mixed[2]);
    const d = BigInt(mixed[4]);
    value = make(sign * (whole * d + BigInt(mixed[3])), d);
  } else if (fraction) {
    const top = parseDecimal(fraction[1]);
    const bottom = parseDecimal(fraction[2]);
    if (top && bottom && bottom.n !== 0n) value = make(top.n * bottom.d, top.d * bottom.n);
  } else {
    value = parseDecimal(s);
  }
  if (value && percent) value = make(value.n, value.d * 100n);
  return value;
}

// A ratio answer such as "3:4" or "3 to 4".
function parseRatio(raw: string): [Num, Num] | null {
  const m = /^\s*([^:]+?)\s*(?::| to )\s*([^:]+?)\s*$/i.exec(raw);
  if (!m) return null;
  const a = parseNumber(m[1]);
  const b = parseNumber(m[2]);
  return a && b ? [a, b] : null;
}

const same = (a: Num, b: Num) => a.n === b.n && a.d === b.d;

export function checkByRule(given: string, key: string): "correct" | "incorrect" | null {
  if (!given.trim()) return null;
  const keyRatio = parseRatio(key);
  if (keyRatio) {
    const g = parseRatio(given);
    if (!g) return parseNumber(given) ? "incorrect" : null;
    // 3:4 and 6:8 are equivalent ratios
    return keyRatio[0].n * keyRatio[1].d * g[1].n * g[0].d ===
      g[0].n * g[1].d * keyRatio[1].n * keyRatio[0].d
      ? "correct"
      : "incorrect";
  }
  const k = parseNumber(key);
  if (!k) {
    const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ").replace(/[.]$/, "");
    if (norm(given) === norm(key)) return "correct";
    return null;
  }
  const g = parseNumber(given);
  if (!g) return null;
  return same(g, k) ? "correct" : "incorrect";
}
