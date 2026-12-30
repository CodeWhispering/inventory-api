/**
 * Planilhas do estoque (CSV com ";" e BOM, abrem direto no Excel em português):
 * saldos, movimentos e a folha de contagem (exporta, preenche a coluna "Contado", importa).
 */
import { csvCell, parseCsv } from './csv-core.js';
import { formatDecimal } from './shared/money.js';
import { formatQuantity } from './shared/quantity.js';
import { fold } from './shared/text.js';

export const STATUS_LABEL = { out: 'zerado', low: 'abaixo do mínimo', ok: 'ok', over: 'acima do máximo' };
export const KIND_LABEL = { in: 'entrada', out: 'saída', adjust: 'ajuste de contagem', reversal: 'estorno' };

// Números (inclusive negativos) vão sem a proteção contra fórmula do csvCell, que prefixaria "'" no "-"
// e faria o Excel tratar a célula como texto. Só dígitos, ponto, vírgula e sinal: nada que vire fórmula.
const cell = (c) => (typeof c === 'string' && /^-?\d[\d.]*(,\d+)?$/.test(c) ? c : csvCell(c));
const sheet = (header, rows) => `\uFEFF${[header, ...rows].map((r) => r.map(cell).join(';')).join('\r\n')}\r\n`;
const qty = (milli, unit) => (milli === null || milli === undefined ? '' : formatQuantity(milli, unit).replace(/\./g, ''));
const brDate = (iso, utcOffsetMinutes) => {
  const d = new Date(Date.parse(iso) + utcOffsetMinutes * 60_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};

export function stockToCsv(items, { utcOffsetMinutes = -180 } = {}) {
  return sheet(
    ['SKU', 'Item', 'Unidade', 'Local', 'Saldo', 'Mínimo', 'Máximo', 'Situação', 'Custo médio', 'Valor em estoque', 'Última movimentação'],
    items.map((i) => [i.sku, i.name, i.unit, i.location, qty(i.balance, i.unit), qty(i.minStock, i.unit), qty(i.maxStock, i.unit), STATUS_LABEL[i.status], formatDecimal(i.averageCost), formatDecimal(i.value), i.lastMovementAt ? brDate(i.lastMovementAt, utcOffsetMinutes) : '']),
  );
}

export function movementsToCsv(movements, { utcOffsetMinutes = -180 } = {}) {
  return sheet(
    ['Data', 'Movimento', 'SKU', 'Item', 'Tipo', 'Motivo', 'Quantidade', 'Unidade', 'Custo unitário', 'Valor', 'Saldo depois', 'Documento', 'Observação', 'Estorno de'],
    movements.map((m) => [brDate(m.at, utcOffsetMinutes), m.id, m.sku, m.name, KIND_LABEL[m.kind], m.reason, (m.quantity < 0 ? '-' : '') + qty(Math.abs(m.quantity), m.unit), m.unit, formatDecimal(m.unitCost), formatDecimal(m.valueDelta), qty(m.balanceAfter, m.unit), m.document, m.note, m.reversalOf ?? '']),
  );
}

/** Folha para a contagem física: a coluna "Contado" vem vazia para preencher. */
export function countSheetCsv(items) {
  return sheet(
    ['SKU', 'Item', 'Local', 'Unidade', 'Saldo no sistema', 'Contado'],
    items.map((i) => [i.sku, i.name, i.location, i.unit, qty(i.balance, i.unit), '']),
  );
}

/**
 * Lê a folha de contagem preenchida. Linhas com "Contado" vazio ficam de fora (item não contado).
 * @returns {{ lines: { sku: string, counted: string, line: number }[], skipped: number, error?: string }}
 */
export function parseCountSheet(text) {
  const table = parseCsv(text).filter((r) => r.some((c) => c.trim() !== ''));
  if (!table.length) return { lines: [], skipped: 0, error: 'Arquivo vazio.' };
  const header = table[0].map((h) => fold(h));
  const sku = header.findIndex((h) => ['sku', 'codigo', 'cod'].includes(h));
  const counted = header.findIndex((h) => ['contado', 'contagem', 'quantidade contada', 'qtd contada'].includes(h));
  if (sku === -1 || counted === -1) return { lines: [], skipped: 0, error: 'A planilha precisa das colunas SKU e Contado (use a folha de contagem exportada).' };
  const lines = [];
  let skipped = 0;
  table.slice(1).forEach((cells, i) => {
    const value = (cells[counted] ?? '').trim();
    if (!value) return void (skipped += 1);
    lines.push({ sku: (cells[sku] ?? '').trim(), counted: value, line: i + 2 });
  });
  return { lines, skipped };
}
