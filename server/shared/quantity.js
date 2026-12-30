/**
 * Quantidades e custo médio. Código puro (sem node:*): usado pelo servidor e pela página.
 *
 * Quantidades são guardadas em milésimos (inteiros): 1,5 kg = 1500. Assim somar e subtrair
 * entradas e saídas nunca acumula erro de ponto flutuante. Unidades contáveis (un, cx, pct…)
 * só aceitam números inteiros.
 */

/** Mesmas unidades do catálogo de produtos (#33). */
export const UNITS = { un: 'unidade', kg: 'quilo', g: 'grama', l: 'litro', ml: 'mililitro', m: 'metro', cx: 'caixa', pct: 'pacote', par: 'par' };
export const FRACTIONAL = new Set(['kg', 'l', 'm']);
export const MAX_QTY = 1_000_000_000_000; // 1 bilhão de unidades, em milésimos

export class QuantityError extends Error {}

/**
 * "12" | "1,5" | "1.250,75" | 3 | 2.5 → milésimos.
 * @param {string|number} input
 * @param {string} unit
 * @param {{ allowZero?: boolean }} [options]
 */
export function parseQuantity(input, unit, { allowZero = false } = {}) {
  let n;
  if (typeof input === 'number') n = input;
  else {
    let s = String(input ?? '').trim().replace(/\s/g, '');
    if (!s) throw new QuantityError('Informe a quantidade.');
    if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else if (/^\d+,\d+$/.test(s)) s = s.replace(',', '.');
    else if (!/^\d+(\.\d+)?$/.test(s)) throw new QuantityError(s.startsWith('-') ? 'Use um número positivo.' : 'Use um número como 12 ou 1,5.');
    n = Number(s);
  }
  if (!Number.isFinite(n) || n < 0) throw new QuantityError('Use um número positivo.');
  const milli = Math.round(n * 1000);
  if (Math.abs(n * 1000 - milli) > 1e-6) throw new QuantityError('No máximo 3 casas decimais.');
  if (!FRACTIONAL.has(unit) && milli % 1000 !== 0) throw new QuantityError(`${UNITS[unit] ?? unit}: só números inteiros.`);
  if (milli === 0 && !allowZero) throw new QuantityError('A quantidade precisa ser maior que zero.');
  if (milli > MAX_QTY) throw new QuantityError('Quantidade alta demais.');
  return milli;
}

/** 1500, "kg" → "1,5" · 12000, "un" → "12" */
export function formatQuantity(milli, unit) {
  return (milli / 1000).toLocaleString('pt-BR', { maximumFractionDigits: FRACTIONAL.has(unit) ? 3 : 0 });
}
export const withUnit = (milli, unit) => `${formatQuantity(milli, unit)} ${unit}`;

/** Valor (centavos) de uma quantidade a um custo unitário (centavos por unidade). */
export const valueOf = (milli, unitCostCents) => Math.round((milli * unitCostCents) / 1000);

/** Custo médio (centavos por unidade) de um saldo. */
export const averageCost = (balance, value) => (balance > 0 ? Math.round((value * 1000) / balance) : 0);

/**
 * Situação do item pelo saldo, estoque mínimo e máximo.
 * @returns {'out'|'low'|'ok'|'over'}
 */
export function stockStatus(balance, min, max = null) {
  if (balance <= 0) return 'out';
  if (min > 0 && balance <= min) return 'low';
  if (max !== null && max !== undefined && max > 0 && balance > max) return 'over';
  return 'ok';
}

/** Quanto comprar para voltar ao máximo (ou ao dobro do mínimo, sem máximo). Arredonda para cima em unidades inteiras. */
export function reorderSuggestion(balance, min, max, unit) {
  const target = max ?? min * 2;
  const missing = Math.max(0, target - balance);
  return FRACTIONAL.has(unit) ? missing : Math.ceil(missing / 1000) * 1000;
}

/**
 * Saldo médio no período, ponderado pelo tempo: cada saldo vale pelo tempo em que ficou parado.
 * @param {number} opening saldo no início do período
 * @param {{ at: number, balanceAfter: number }[]} changes movimentos dentro do período, em ordem
 * @param {number} from início (ms)
 * @param {number} to fim (ms)
 */
export function timeWeightedAverage(opening, changes, from, to) {
  if (to <= from) return opening;
  let area = 0;
  let current = opening;
  let cursor = from;
  for (const c of changes) {
    const at = Math.min(Math.max(c.at, from), to);
    area += current * (at - cursor);
    cursor = at;
    current = c.balanceAfter;
  }
  area += current * (to - cursor);
  return area / (to - from);
}
