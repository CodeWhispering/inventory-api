/**
 * Validação do cadastro do item de estoque. Código puro (sem node:*).
 * SKU segue a mesma regra do catálogo de produtos (#33), para os dois conversarem.
 */
import { QuantityError, UNITS, parseQuantity } from './quantity.js';
import { cleanLine } from './text.js';

export const SKU = /^[A-Z0-9][A-Z0-9._-]{1,31}$/;
export const normalizeSku = (sku) => String(sku ?? '').trim().toUpperCase().replace(/\s+/g, '-');
export const LIMITS = { name: 120, location: 40, barcode: 14 };

export class ValidationError extends Error {
  constructor(fields) {
    super('Confira os campos destacados.');
    this.fields = fields;
  }
}

/**
 * @param {object} input
 * @param {{ partial?: boolean, current?: { unit: string, minStock: number, maxStock: number|null } }} [options]
 * @returns {object} campos normalizados (quantidades em milésimos)
 */
export function validateItem(input, { partial = false, current = null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError({ body: 'Envie um objeto JSON.' });
  const allowed = ['sku', 'name', 'unit', 'barcode', 'minStock', 'maxStock', 'location', 'active'];
  const unknown = Object.keys(input).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new ValidationError({ body: `Campos desconhecidos: ${unknown.join(', ')}.` });
  const has = (k) => Object.hasOwn(input, k);
  const out = {};
  const errors = {};

  if (!partial || has('sku')) {
    const sku = normalizeSku(input.sku);
    if (!sku) errors.sku = 'Informe o SKU.';
    else if (!SKU.test(sku)) errors.sku = 'SKU: letras, números, ponto, hífen ou sublinhado (2 a 32).';
    else out.sku = sku;
  }
  if (!partial || has('name')) {
    const name = cleanLine(input.name ?? '');
    if (name.length < 2) errors.name = 'Informe o nome.';
    else if (name.length > LIMITS.name) errors.name = `No máximo ${LIMITS.name} caracteres.`;
    else out.name = name;
  }
  if (!partial || has('unit')) {
    const unit = String(input.unit ?? 'un').trim().toLowerCase();
    if (!Object.hasOwn(UNITS, unit)) errors.unit = `Unidade: ${Object.keys(UNITS).join(', ')}.`;
    else out.unit = unit;
  }
  if (has('barcode')) {
    const b = String(input.barcode ?? '').replace(/\s/g, '');
    if (b && !/^\d{8,14}$/.test(b)) errors.barcode = 'Código de barras: 8 a 14 dígitos.';
    else out.barcode = b || null;
  }
  if (has('location')) {
    const loc = cleanLine(input.location ?? '');
    if (loc.length > LIMITS.location) errors.location = `No máximo ${LIMITS.location} caracteres.`;
    else out.location = loc;
  }
  if (has('active')) {
    if (typeof input.active !== 'boolean') errors.active = 'Use true ou false.';
    else out.active = input.active;
  }

  const unit = out.unit ?? current?.unit ?? 'un';
  const qty = (key, { nullable }) => {
    const v = input[key];
    if (v === null || v === undefined || v === '') {
      if (nullable) return null;
      return 0;
    }
    try {
      return parseQuantity(v, unit, { allowZero: true });
    } catch (error) {
      if (!(error instanceof QuantityError)) throw error;
      errors[key] = error.message;
      return undefined;
    }
  };
  if (!partial || has('minStock')) out.minStock = qty('minStock', { nullable: false });
  if (!partial || has('maxStock')) out.maxStock = qty('maxStock', { nullable: true }) || null; // 0 = sem máximo
  const min = out.minStock ?? current?.minStock ?? 0;
  const max = Object.hasOwn(out, 'maxStock') ? out.maxStock : current?.maxStock ?? null;
  if (!errors.minStock && !errors.maxStock && max !== null && max !== undefined && max > 0 && max <= min) errors.maxStock = 'O máximo precisa ser maior que o mínimo.';

  if (Object.keys(errors).length) throw new ValidationError(errors);
  return out;
}
