import { evalAmount } from './calc';

/* Keypad logic for the Calculator (no React, so it can be unit-tested). */

const OPS = '+-*/';
/** For showing an expression: 120*2 → 120 × 2. */
export const prettyExpr = (s: string) => s.replace(/\*/g, ' × ').replace(/\//g, ' ÷ ').replace(/(\d|\))-/g, '$1 − ').replace(/\+/g, ' + ');

/** Next expression after a key press: keeps it valid-ish (one operator in a row, one dot per number). */
export function pressKey(expr: string, k: string): string {
  if (k === 'C') return '';
  if (k === 'back') return expr.slice(0, -1);
  if (k === '=') {
    const v = evalAmount(expr);
    return v == null ? expr : String(v);
  }
  const last = expr.slice(-1);
  if (OPS.includes(k)) {
    if (!expr) return k === '-' ? '-' : '';
    if (OPS.includes(last)) return expr.slice(0, -1) + k;
    return expr + k;
  }
  if (k === '.') {
    const num = expr.split(/[+\-*/()]/).pop() ?? '';
    if (num.includes('.')) return expr;
    return expr + (num ? '.' : '0.');
  }
  if (expr.length >= 40) return expr;
  return expr + k;
}
