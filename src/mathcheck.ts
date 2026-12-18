// Deterministic verification of numeric claims in scripts.
// A tiny recursive-descent evaluator (no eval): + - * / ^, × ÷ ·, √ / sqrt(), cbrt(),
// parentheses, decimals, unary minus, percent (50% = 0.5) and factorial (n!).
import fs from 'node:fs';

export interface Claim { claim: string; expr: string; expected: number | string; tolerance?: number }
export interface ClaimResult { claim: string; expr: string; expected: number; actual: number | null; ok: boolean; error?: string }

export function evaluate(input: string): number {
  const src = input.replace(/×|·/g, '*').replace(/÷/g, '/').replace(/−/g, '-').replace(/\s+/g, '');
  let i = 0;
  const peek = () => src[i];
  const fail = (m: string): never => { throw new Error(`${m} at position ${i} in "${input}"`); };

  function expr(): number {
    let v = term();
    while (peek() === '+' || peek() === '-') { const op = src[i++]; const r = term(); v = op === '+' ? v + r : v - r; }
    return v;
  }
  function term(): number {
    let v = unary();
    while (peek() === '*' || peek() === '/') {
      const op = src[i++]; const r = unary();
      if (op === '/' && r === 0) fail('division by zero');
      v = op === '*' ? v * r : v / r;
    }
    return v;
  }
  function unary(): number {
    if (peek() === '-') { i++; return -unary(); }
    if (peek() === '+') { i++; return unary(); }
    return power();
  }
  function power(): number {
    const base = postfix();
    if (peek() === '^') { i++; return base ** unary(); }
    return base;
  }
  function postfix(): number {
    let v = atom();
    for (;;) {
      if (peek() === '!') {
        i++;
        if (!Number.isInteger(v) || v < 0 || v > 170) fail('factorial needs an integer 0-170');
        let f = 1; for (let k = 2; k <= v; k++) f *= k; v = f;
      } else if (peek() === '%') { i++; v = v / 100; } else break;
    }
    return v;
  }
  function atom(): number {
    if (peek() === '(') { i++; const v = expr(); if (src[i++] !== ')') fail('missing )'); return v; }
    if (peek() === '√') { i++; const v = postfix(); if (v < 0) fail('square root of a negative'); return Math.sqrt(v); }
    const fn = src.slice(i).match(/^(sqrt|cbrt|abs)\(/);
    if (fn) {
      i += fn[1].length + 1; const v = expr(); if (src[i++] !== ')') fail('missing )');
      if (fn[1] === 'sqrt') { if (v < 0) fail('square root of a negative'); return Math.sqrt(v); }
      return fn[1] === 'cbrt' ? Math.cbrt(v) : Math.abs(v);
    }
    const num = src.slice(i).match(/^(\d+(\.\d*)?|\.\d+)/);
    if (!num) fail('expected a number');
    i += num![0].length;
    return Number(num![0]);
  }
  const v = expr();
  if (i !== src.length) fail('unexpected character');
  if (!Number.isFinite(v)) fail('result is not finite');
  return v;
}

export function checkClaims(claims: Claim[]): ClaimResult[] {
  return claims.map((c) => {
    const expected = typeof c.expected === 'number' ? c.expected : evaluateSafe(String(c.expected));
    try {
      const actual = evaluate(c.expr);
      const tol = c.tolerance ?? 1e-9 * Math.max(1, Math.abs(expected ?? 0));
      const ok = expected !== null && Math.abs(actual - expected) <= tol;
      return { claim: c.claim, expr: c.expr, expected: expected ?? NaN, actual, ok, error: expected === null ? 'expected is not a number' : undefined };
    } catch (e) {
      return { claim: c.claim, expr: c.expr, expected: expected ?? NaN, actual: null, ok: false, error: (e as Error).message };
    }
  });
}

function evaluateSafe(s: string): number | null { try { return evaluate(s); } catch { return null; } }

export function checkClaimsFile(file: string): { results: ClaimResult[]; failed: ClaimResult[] } {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list: Claim[] = Array.isArray(raw) ? raw : raw.claims;
  if (!Array.isArray(list)) throw new Error('claims.json must be an array or { "claims": [...] }');
  const results = checkClaims(list);
  return { results, failed: results.filter((r) => !r.ok) };
}
