/**
 * Controle de estoque por movimentações. O saldo nunca é editado: ele é a soma das entradas,
 * saídas, ajustes de contagem e estornos. Cada movimento guarda o saldo e o valor do estoque
 * depois dele (custo médio ponderado), o que dá a ficha do item (kardex) sem recalcular nada.
 * Movimentos não são apagados nem alterados; um erro se corrige com estorno.
 */
import { createHash } from 'node:crypto';
import { openDatabase, transaction } from './db.js';
import { HttpError } from './http.js';
import { ValidationError, normalizeSku, validateItem } from './shared/item.js';
import { MoneyError, parseMoney } from './shared/money.js';
import { QuantityError, averageCost, parseQuantity, reorderSuggestion, stockStatus, timeWeightedAverage, valueOf, withUnit } from './shared/quantity.js';
import { cleanLine, fold } from './shared/text.js';

export const REASONS = {
  in: { compra: 'Compra', devolucao: 'Devolução de cliente', producao: 'Produção', outra: 'Outra entrada' },
  out: { venda: 'Venda', consumo: 'Uso interno', perda: 'Perda ou avaria', devolucao: 'Devolução ao fornecedor', outra: 'Outra saída' },
};
export const SORTS = {
  name: 's.name_key, s.id',
  sku: 's.sku',
  balance_asc: 's.balance, s.name_key',
  value_desc: 's.value DESC, s.name_key',
  status: "CASE s.status WHEN 'out' THEN 0 WHEN 'low' THEN 1 WHEN 'over' THEN 2 ELSE 3 END, s.name_key",
};
export const STATUSES = ['out', 'low', 'ok', 'over'];
const DAY = 86_400_000;
export const MAX_COUNT_LINES = 2000;

const MIGRATIONS = [
  `CREATE TABLE items (
     id INTEGER PRIMARY KEY,
     sku TEXT NOT NULL UNIQUE,
     name TEXT NOT NULL,
     name_key TEXT NOT NULL,
     unit TEXT NOT NULL,
     barcode TEXT,
     min_stock INTEGER NOT NULL DEFAULT 0 CHECK (min_stock >= 0),
     max_stock INTEGER CHECK (max_stock > 0),
     location TEXT NOT NULL DEFAULT '',
     active INTEGER NOT NULL DEFAULT 1,
     source TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'catalog')),
     catalog_id INTEGER,
     catalog_missing INTEGER NOT NULL DEFAULT 0,
     search TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE counts (
     id INTEGER PRIMARY KEY,
     note TEXT NOT NULL DEFAULT '',
     lines INTEGER NOT NULL,
     adjusted INTEGER NOT NULL,
     value_delta INTEGER NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE TABLE movements (
     id INTEGER PRIMARY KEY,
     item_id INTEGER NOT NULL REFERENCES items (id) ON DELETE RESTRICT,
     kind TEXT NOT NULL CHECK (kind IN ('in', 'out', 'adjust', 'reversal')),
     flow TEXT NOT NULL CHECK (flow IN ('in', 'out', 'adjust')),
     reason TEXT NOT NULL,
     quantity INTEGER NOT NULL CHECK (quantity <> 0),
     unit_cost INTEGER NOT NULL,
     value_delta INTEGER NOT NULL,
     balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
     value_after INTEGER NOT NULL CHECK (value_after >= 0),
     document TEXT NOT NULL DEFAULT '',
     note TEXT NOT NULL DEFAULT '',
     reversal_of INTEGER UNIQUE REFERENCES movements (id),
     count_id INTEGER REFERENCES counts (id),
     idem_key TEXT UNIQUE,
     idem_hash TEXT,
     at TEXT NOT NULL,
     at_ms INTEGER NOT NULL
   );
   CREATE INDEX movements_item ON movements (item_id, id);
   CREATE INDEX movements_time ON movements (at_ms);
   CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
];

const fieldsError = (error) => {
  if (error instanceof ValidationError) return new HttpError(422, 'validation_failed', error.message, error.fields);
  return error;
};
const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
const hashBody = (body) => createHash('sha256').update(JSON.stringify(body, Object.keys(body ?? {}).sort())).digest('hex');

/**
 * @param {string} file caminho do banco ou ":memory:"
 * @param {{ now?: () => Date }} [options]
 */
export function createStock(file, { now = () => new Date() } = {}) {
  const db = openDatabase(file, MIGRATIONS);
  const run = (fn) => {
    try {
      return transaction(db, fn);
    } catch (error) {
      throw fieldsError(error);
    }
  };

  // ------------------------------------------------------------------ itens

  const STOCK_CTE = `WITH s AS (
    SELECT i.*, COALESCE(m.balance_after, 0) AS balance, COALESCE(m.value_after, 0) AS value, m.at AS last_at,
      CASE WHEN COALESCE(m.balance_after, 0) <= 0 THEN 'out'
           WHEN i.min_stock > 0 AND m.balance_after <= i.min_stock THEN 'low'
           WHEN i.max_stock IS NOT NULL AND m.balance_after > i.max_stock THEN 'over'
           ELSE 'ok' END AS status
    FROM items i LEFT JOIN movements m ON m.id = (SELECT MAX(id) FROM movements WHERE item_id = i.id))`;

  function present(r) {
    return {
      id: r.id,
      sku: r.sku,
      name: r.name,
      unit: r.unit,
      barcode: r.barcode,
      minStock: r.min_stock,
      maxStock: r.max_stock,
      location: r.location,
      active: Boolean(r.active),
      source: r.source,
      catalogId: r.catalog_id,
      catalogMissing: Boolean(r.catalog_missing),
      balance: r.balance ?? 0,
      value: r.value ?? 0,
      averageCost: averageCost(r.balance ?? 0, r.value ?? 0),
      status: r.status ?? stockStatus(r.balance ?? 0, r.min_stock, r.max_stock),
      lastMovementAt: r.last_at ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  const itemRow = (id) => db.prepare(`${STOCK_CTE} SELECT * FROM s WHERE id = ?`).get(id);
  function getItem(id) {
    const r = itemRow(id);
    if (!r) throw new HttpError(404, 'not_found', 'Item não encontrado.');
    return present(r);
  }
  function findBySku(sku) {
    const r = db.prepare(`${STOCK_CTE} SELECT * FROM s WHERE sku = ?`).get(normalizeSku(sku));
    return r ? present(r) : null;
  }
  const searchText = (i) => fold([i.sku, i.name, i.barcode ?? '', i.location].join(' '));
  const lastMovement = (itemId) => db.prepare('SELECT * FROM movements WHERE item_id = ? ORDER BY id DESC LIMIT 1').get(itemId);
  const hasMovements = (itemId) => Boolean(db.prepare('SELECT 1 FROM movements WHERE item_id = ? LIMIT 1').get(itemId));

  function insertItem(v, { source = 'local', catalogId = null } = {}) {
    if (db.prepare('SELECT 1 FROM items WHERE sku = ?').get(v.sku)) throw new HttpError(409, 'duplicate', `Já existe um item com o SKU ${v.sku}.`, { sku: `Já existe um item com o SKU ${v.sku}.` });
    const at = now().toISOString();
    const r = db
      .prepare(
        `INSERT INTO items (sku, name, name_key, unit, barcode, min_stock, max_stock, location, active, source, catalog_id, search, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(v.sku, v.name, fold(v.name), v.unit, v.barcode ?? null, v.minStock ?? 0, v.maxStock ?? null, v.location ?? '', v.active === false ? 0 : 1, source, catalogId, searchText({ ...v, location: v.location ?? '' }), at, at);
    return Number(r.lastInsertRowid);
  }

  function updateItemRow(id, patch) {
    const row = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
    const next = {
      sku: row.sku,
      name: patch.name ?? row.name,
      unit: patch.unit ?? row.unit,
      barcode: Object.hasOwn(patch, 'barcode') ? patch.barcode : row.barcode,
      minStock: patch.minStock ?? row.min_stock,
      maxStock: Object.hasOwn(patch, 'maxStock') ? patch.maxStock : row.max_stock,
      location: patch.location ?? row.location,
      active: Object.hasOwn(patch, 'active') ? patch.active : Boolean(row.active),
    };
    db.prepare(
      `UPDATE items SET name = ?, name_key = ?, unit = ?, barcode = ?, min_stock = ?, max_stock = ?, location = ?, active = ?, search = ?,
       source = COALESCE(?, source), catalog_id = COALESCE(?, catalog_id), catalog_missing = COALESCE(?, catalog_missing), updated_at = ? WHERE id = ?`,
    ).run(next.name, fold(next.name), next.unit, next.barcode, next.minStock, next.maxStock, next.location, next.active ? 1 : 0, searchText(next), patch.source ?? null, patch.catalogId ?? null, patch.catalogMissing === undefined ? null : patch.catalogMissing ? 1 : 0, now().toISOString(), id);
  }

  // ------------------------------------------------------------------ movimentos

  function presentMovement(m) {
    return {
      id: m.id,
      itemId: m.item_id,
      sku: m.sku,
      name: m.name,
      unit: m.unit,
      kind: m.kind,
      flow: m.flow,
      reason: m.reason,
      quantity: m.quantity,
      unitCost: m.unit_cost,
      valueDelta: m.value_delta,
      balanceAfter: m.balance_after,
      valueAfter: m.value_after,
      averageCostAfter: averageCost(m.balance_after, m.value_after),
      document: m.document,
      note: m.note,
      reversalOf: m.reversal_of,
      reversedBy: m.reversed_by ?? null,
      countId: m.count_id,
      at: m.at,
    };
  }
  const MOVEMENT_SELECT = `SELECT m.*, i.sku, i.name, i.unit, (SELECT r.id FROM movements r WHERE r.reversal_of = m.id) AS reversed_by
    FROM movements m JOIN items i ON i.id = m.item_id`;
  const movementById = (id) => {
    const m = db.prepare(`${MOVEMENT_SELECT} WHERE m.id = ?`).get(id);
    if (!m) throw new HttpError(404, 'not_found', 'Movimento não encontrado.');
    return presentMovement(m);
  };

  /** Grava um movimento a partir do saldo atual. `quantity` é o delta com sinal (milésimos). */
  function record(itemId, { kind, flow, reason, quantity, unitCost = null, valueDelta = null, document = '', note = '', reversalOf = null, countId = null, idemKey = null, idemHash = null }) {
    const last = lastMovement(itemId);
    const balance = last?.balance_after ?? 0;
    const value = last?.value_after ?? 0;
    const avg = averageCost(balance, value);
    const balanceAfter = balance + quantity;
    if (balanceAfter < 0) {
      const item = db.prepare('SELECT unit FROM items WHERE id = ?').get(itemId);
      throw new HttpError(409, 'insufficient_stock', `Saldo insuficiente: há ${withUnit(balance, item.unit)} e a saída é de ${withUnit(-quantity, item.unit)}.`, { balance, requested: -quantity });
    }
    let cost = unitCost;
    let delta = valueDelta;
    if (delta === null) {
      if (quantity > 0) {
        // Entrada sem custo informado (devolução, sobra na contagem): entra pelo custo médio atual,
        // ou pelo da última entrada se o saldo estava zerado.
        cost ??= avg || (db.prepare("SELECT unit_cost FROM movements WHERE item_id = ? AND flow = 'in' AND kind = 'in' ORDER BY id DESC LIMIT 1").get(itemId)?.unit_cost ?? 0);
        delta = valueOf(quantity, cost);
      } else {
        cost = avg;
        // Proporcional ao valor do saldo: o custo médio do que fica não muda com o arredondamento.
        delta = balanceAfter === 0 ? -value : -Math.round((value * -quantity) / balance);
      }
    }
    cost ??= avg;
    let valueAfter = Math.max(0, value + delta);
    if (balanceAfter === 0) valueAfter = 0;
    delta = valueAfter - value;
    const at = now();
    const r = db
      .prepare(
        `INSERT INTO movements (item_id, kind, flow, reason, quantity, unit_cost, value_delta, balance_after, value_after, document, note, reversal_of, count_id, idem_key, idem_hash, at, at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(itemId, kind, flow, reason, quantity, cost, delta, balanceAfter, valueAfter, document, note, reversalOf, countId, idemKey, idemHash, at.toISOString(), at.getTime());
    return Number(r.lastInsertRowid);
  }

  /** Lê e valida o corpo de uma entrada ou saída. */
  function readMovement(input, unit) {
    const errors = {};
    const out = {};
    const kind = input.type;
    if (kind !== 'in' && kind !== 'out') errors.type = 'Tipo: "in" (entrada) ou "out" (saída).';
    const reasons = REASONS[kind] ?? {};
    out.reason = String(input.reason ?? (kind === 'in' ? 'compra' : 'venda'));
    if (kind && reasons && !Object.hasOwn(reasons, out.reason) && !errors.type) errors.reason = `Motivo: ${Object.keys(reasons).join(', ')}.`;
    try {
      out.quantity = parseQuantity(input.quantity, unit);
    } catch (error) {
      if (!(error instanceof QuantityError)) throw error;
      errors.quantity = error.message;
    }
    if (kind === 'in' && input.unitCost !== undefined && input.unitCost !== null && input.unitCost !== '') {
      try {
        out.unitCost = parseMoney(input.unitCost);
      } catch (error) {
        if (!(error instanceof MoneyError)) throw error;
        errors.unitCost = error.message;
      }
    } else if (kind === 'in' && out.reason === 'compra') errors.unitCost = 'Informe o custo unitário da compra.';
    if (kind === 'out' && input.unitCost !== undefined && input.unitCost !== null) errors.unitCost = 'A saída usa o custo médio; não envie unitCost.';
    out.document = cleanLine(input.document ?? '').slice(0, 60);
    out.note = cleanLine(input.note ?? '').slice(0, 200);
    out.kind = kind;
    if (Object.keys(errors).length) throw new ValidationError(errors);
    return out;
  }

  function where(f) {
    const w = [];
    const a = [];
    if (f.q) {
      w.push("s.search LIKE ? ESCAPE '\\'");
      a.push(`%${likeEscape(fold(f.q))}%`);
    }
    if (f.status) {
      w.push('s.status = ?');
      a.push(f.status);
    }
    if (f.location !== undefined) {
      w.push('s.location = ?');
      a.push(f.location);
    }
    if (f.active !== undefined) {
      w.push('s.active = ?');
      a.push(f.active ? 1 : 0);
    }
    return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', args: a };
  }

  // ------------------------------------------------------------------ API pública

  return {
    db,

    createItem(input, { source = 'local', catalogId = null } = {}) {
      return run(() => getItem(insertItem(validateItem(input), { source, catalogId })));
    },

    updateItem(id, input) {
      return run(() => {
        const current = getItem(id);
        const v = validateItem(input, { partial: true, current });
        if (v.sku && v.sku !== current.sku) throw new ValidationError({ sku: 'O SKU não muda: ele liga o item aos movimentos e ao catálogo.' });
        if (current.source === 'catalog') {
          for (const k of ['name', 'unit', 'barcode']) if (Object.hasOwn(v, k) && v[k] !== current[k]) throw new ValidationError({ [k]: 'Este item vem do catálogo de produtos: altere lá e sincronize.' });
        }
        if (v.unit && v.unit !== current.unit && hasMovements(id)) throw new ValidationError({ unit: 'O item já tem movimentos: a unidade não pode mudar.' });
        updateItemRow(id, v);
        return getItem(id);
      });
    },

    getItem,
    findBySku,

    listItems({ sort = 'name', page = 1, pageSize = 50, ...filters } = {}) {
      const f = where(filters);
      const total = db.prepare(`${STOCK_CTE} SELECT COUNT(*) AS n FROM s ${f.sql}`).get(...f.args).n;
      const items = db
        .prepare(`${STOCK_CTE} SELECT * FROM s ${f.sql} ORDER BY ${SORTS[sort]} LIMIT ? OFFSET ?`)
        .all(...f.args, pageSize, (page - 1) * pageSize)
        .map(present);
      const locations = db.prepare("SELECT location AS name, COUNT(*) AS count FROM items WHERE location <> '' GROUP BY location ORDER BY location").all();
      return { items, total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)), locations };
    },

    allItems(filters = {}) {
      const f = where(filters);
      return db.prepare(`${STOCK_CTE} SELECT * FROM s ${f.sql} ORDER BY s.name_key, s.id`).all(...f.args).map(present);
    },

    /**
     * Entrada ou saída. Com `idempotencyKey`, repetir a mesma chamada (rede caiu, o cliente
     * tentou de novo) devolve o movimento já gravado em vez de lançar duas vezes.
     * @returns {{ movement: object, item: object, replayed: boolean }}
     */
    move(itemId, input, { idempotencyKey = null } = {}) {
      return run(() => {
        const hash = idempotencyKey ? hashBody({ itemId, ...input }) : null;
        if (idempotencyKey) {
          const prior = db.prepare('SELECT id, idem_hash FROM movements WHERE idem_key = ?').get(idempotencyKey);
          if (prior) {
            if (prior.idem_hash !== hash) throw new HttpError(422, 'idempotency_mismatch', 'Esta Idempotency-Key já foi usada com outro conteúdo.');
            const movement = movementById(prior.id);
            return { movement, item: getItem(movement.itemId), replayed: true };
          }
        }
        const item = getItem(itemId);
        const v = readMovement(input ?? {}, item.unit);
        if (!item.active) throw new HttpError(409, 'inactive_item', `${item.name} está inativo. Reative o item para movimentar.`);
        const id = record(item.id, {
          kind: v.kind,
          flow: v.kind,
          reason: v.reason,
          quantity: v.kind === 'in' ? v.quantity : -v.quantity,
          unitCost: v.kind === 'in' ? v.unitCost ?? null : null,
          document: v.document,
          note: v.note,
          idemKey: idempotencyKey,
          idemHash: hash,
        });
        return { movement: movementById(id), item: getItem(item.id), replayed: false };
      });
    },

    /** Estorno: lança o movimento oposto. Cada movimento só pode ser estornado uma vez. */
    reverse(movementId, { note = '' } = {}) {
      return run(() => {
        const m = db.prepare('SELECT * FROM movements WHERE id = ?').get(movementId);
        if (!m) throw new HttpError(404, 'not_found', 'Movimento não encontrado.');
        if (m.kind === 'reversal') throw new HttpError(409, 'not_reversible', 'Um estorno não pode ser estornado. Lance um movimento novo.');
        if (db.prepare('SELECT 1 FROM movements WHERE reversal_of = ?').get(m.id)) throw new HttpError(409, 'already_reversed', 'Este movimento já foi estornado.');
        const id = record(m.item_id, { kind: 'reversal', flow: m.flow, reason: 'estorno', quantity: -m.quantity, unitCost: m.unit_cost, valueDelta: -m.value_delta, note: cleanLine(note).slice(0, 200) || `Estorno do movimento #${m.id}`, reversalOf: m.id, document: m.document });
        return { movement: movementById(id), item: getItem(m.item_id) };
      });
    },

    getMovement: movementById,

    listMovements({ itemId, kind, q, from, to, page = 1, pageSize = 50 } = {}) {
      const w = [];
      const a = [];
      if (itemId) (w.push('m.item_id = ?'), a.push(itemId));
      if (kind) (w.push('m.kind = ?'), a.push(kind));
      if (q) (w.push("i.search LIKE ? ESCAPE '\\'"), a.push(`%${likeEscape(fold(q))}%`));
      if (from !== undefined) (w.push('m.at_ms >= ?'), a.push(from));
      if (to !== undefined) (w.push('m.at_ms < ?'), a.push(to));
      const sql = w.length ? `WHERE ${w.join(' AND ')}` : '';
      const total = db.prepare(`SELECT COUNT(*) AS n FROM movements m JOIN items i ON i.id = m.item_id ${sql}`).get(...a).n;
      const items = db.prepare(`${MOVEMENT_SELECT} ${sql} ORDER BY m.id DESC LIMIT ? OFFSET ?`).all(...a, pageSize, (page - 1) * pageSize).map(presentMovement);
      return { items, total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)) };
    },

    /** Todos os movimentos de um período, do mais antigo ao mais novo (planilha). */
    allMovements({ from, to } = {}) {
      const w = [];
      const a = [];
      if (from !== undefined) (w.push('m.at_ms >= ?'), a.push(from));
      if (to !== undefined) (w.push('m.at_ms < ?'), a.push(to));
      return db.prepare(`${MOVEMENT_SELECT} ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY m.id`).all(...a).map(presentMovement);
    },

    /**
     * Inventário (contagem física): para cada item, a diferença entre o contado e o saldo vira
     * um ajuste. Com dryRun, só mostra as diferenças.
     * @param {{ lines: { itemId?: number, sku?: string, counted: string|number }[], note?: string, dryRun?: boolean }} input
     */
    count({ lines, note = '', dryRun = false }) {
      if (!Array.isArray(lines) || !lines.length) throw new HttpError(422, 'validation_failed', 'Confira os campos destacados.', { lines: 'Envie a lista de itens contados.' });
      if (lines.length > MAX_COUNT_LINES) throw new HttpError(413, 'too_many_lines', `No máximo ${MAX_COUNT_LINES} itens por contagem.`);
      const DRY = Symbol('dry');
      let report;
      try {
        run(() => {
          const errors = [];
          const seen = new Set();
          const resolved = lines.map((line, index) => {
            const item = line?.itemId ? (db.prepare('SELECT id FROM items WHERE id = ?').get(line.itemId) ? getItem(line.itemId) : null) : line?.sku ? findBySku(line.sku) : null;
            if (!item) return errors.push({ index, message: `Item não encontrado (${line?.sku ?? line?.itemId ?? 'sem SKU'}).` }) && null;
            if (seen.has(item.id)) return errors.push({ index, sku: item.sku, message: `${item.sku} aparece duas vezes na contagem.` }) && null;
            seen.add(item.id);
            try {
              return { item, counted: parseQuantity(line.counted, item.unit, { allowZero: true }) };
            } catch (error) {
              if (!(error instanceof QuantityError)) throw error;
              return errors.push({ index, sku: item.sku, message: `${item.sku}: ${error.message}` }) && null;
            }
          });
          if (errors.length) throw new HttpError(422, 'validation_failed', 'Há linhas com problema na contagem.', { lines: errors });
          const at = now().toISOString();
          const countId = dryRun ? null : Number(db.prepare('INSERT INTO counts (note, lines, adjusted, value_delta, created_at) VALUES (?, ?, 0, 0, ?)').run(cleanLine(note).slice(0, 200), resolved.length, at).lastInsertRowid);
          const out = [];
          for (const { item, counted } of resolved) {
            const diff = counted - item.balance;
            let valueDelta = 0;
            if (diff !== 0) {
              const id = record(item.id, { kind: 'adjust', flow: 'adjust', reason: 'contagem', quantity: diff, note: cleanLine(note).slice(0, 200), countId });
              valueDelta = db.prepare('SELECT value_delta FROM movements WHERE id = ?').get(id).value_delta;
            }
            out.push({ itemId: item.id, sku: item.sku, name: item.name, unit: item.unit, before: item.balance, counted, diff, valueDelta });
          }
          const adjusted = out.filter((l) => l.diff !== 0).length;
          const valueDelta = out.reduce((s, l) => s + l.valueDelta, 0);
          if (countId) db.prepare('UPDATE counts SET adjusted = ?, value_delta = ? WHERE id = ?').run(adjusted, valueDelta, countId);
          report = { countId, dryRun, lines: out, adjusted, unchanged: out.length - adjusted, valueDelta };
          if (dryRun) throw DRY;
        });
      } catch (error) {
        if (error !== DRY) throw error;
      }
      return report;
    },

    /** Itens zerados ou abaixo do mínimo, com sugestão de compra. */
    alerts() {
      return db
        .prepare(`${STOCK_CTE} SELECT * FROM s WHERE s.active = 1 AND s.status IN ('out', 'low') AND (s.min_stock > 0 OR s.last_at IS NOT NULL) ORDER BY CASE s.status WHEN 'out' THEN 0 ELSE 1 END, s.name_key`)
        .all()
        .map(present)
        .map((i) => ({ ...i, suggestedOrder: reorderSuggestion(i.balance, i.minStock, i.maxStock, i.unit) }));
    },

    /**
     * Giro do estoque no período [from, to).
     * - consumo: saídas (vendas, uso, perdas…) menos os estornos delas;
     * - saldo médio: ponderado pelo tempo;
     * - giro = consumo ÷ saldo médio; cobertura = saldo final ÷ consumo médio por dia.
     */
    turnover({ from, to }) {
      const days = (to - from) / DAY;
      const items = db.prepare(`${STOCK_CTE} SELECT * FROM s WHERE s.active = 1 OR s.last_at IS NOT NULL ORDER BY s.name_key`).all().map(present);
      const opening = db.prepare('SELECT balance_after, value_after FROM movements WHERE item_id = ? AND at_ms < ? ORDER BY id DESC LIMIT 1');
      const inside = db.prepare('SELECT at_ms, flow, quantity, value_delta, balance_after, value_after FROM movements WHERE item_id = ? AND at_ms >= ? AND at_ms < ? ORDER BY id');
      let cogs = 0;
      let avgValueTotal = 0;
      const rows = [];
      for (const item of items) {
        const o = opening.get(item.id, from);
        const moves = inside.all(item.id, from, to);
        const open = o?.balance_after ?? 0;
        const openValue = o?.value_after ?? 0;
        if (!o && !moves.length) continue;
        const close = moves.at(-1)?.balance_after ?? open;
        const consumption = -moves.filter((m) => m.flow === 'out').reduce((s, m) => s + m.quantity, 0);
        const received = moves.filter((m) => m.flow === 'in').reduce((s, m) => s + m.quantity, 0);
        const adjusted = moves.filter((m) => m.flow === 'adjust').reduce((s, m) => s + m.quantity, 0);
        const cost = -moves.filter((m) => m.flow === 'out').reduce((s, m) => s + m.value_delta, 0);
        const avg = timeWeightedAverage(open, moves.map((m) => ({ at: m.at_ms, balanceAfter: m.balance_after })), from, to);
        const avgValue = timeWeightedAverage(openValue, moves.map((m) => ({ at: m.at_ms, balanceAfter: m.value_after })), from, to);
        cogs += cost;
        avgValueTotal += avgValue;
        const daily = consumption / days;
        rows.push({
          itemId: item.id,
          sku: item.sku,
          name: item.name,
          unit: item.unit,
          opening: open,
          received,
          consumption,
          adjusted,
          closing: close,
          averageStock: Math.round(avg),
          turnover: avg > 0 ? consumption / avg : null,
          coverageDays: consumption > 0 ? close / daily : null,
          costOfGoods: cost,
          idle: consumption === 0 && close > 0,
          lastMovementAt: item.lastMovementAt,
        });
      }
      rows.sort((a, b) => (b.turnover ?? -1) - (a.turnover ?? -1) || a.name.localeCompare(b.name, 'pt-BR'));
      return {
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        days,
        items: rows,
        totals: { costOfGoods: cogs, averageValue: Math.round(avgValueTotal), turnover: avgValueTotal > 0 ? cogs / avgValueTotal : null, idle: rows.filter((r) => r.idle).length },
      };
    },

    /**
     * Sincroniza os itens com o catálogo de produtos. Cria os que faltam, atualiza nome, unidade
     * e código de barras, e marca os que sumiram do catálogo (sem apagar: eles têm histórico).
     * Mínimo, máximo e local continuam sendo do estoque.
     * @param {{ catalogId: number, sku: string, name: string, unit: string, barcode: string|null, active: boolean }[]} products
     */
    syncFromCatalog(products, { source }) {
      return run(() => {
        const report = { created: 0, updated: 0, unchanged: 0, linked: 0, missing: 0, conflicts: [] };
        const seen = new Set();
        for (const p of products) {
          let v;
          try {
            v = validateItem({ sku: p.sku, name: p.name, unit: p.unit, barcode: p.barcode });
          } catch (error) {
            if (!(error instanceof ValidationError)) throw error;
            report.conflicts.push({ sku: p.sku, message: Object.values(error.fields)[0] });
            continue;
          }
          seen.add(v.sku);
          const row = db.prepare('SELECT * FROM items WHERE sku = ?').get(v.sku);
          if (!row) {
            insertItem({ ...v, active: p.active }, { source: 'catalog', catalogId: p.catalogId });
            report.created += 1;
            continue;
          }
          const patch = {};
          if (row.name !== v.name) patch.name = v.name;
          if (row.barcode !== v.barcode) patch.barcode = v.barcode;
          if (row.unit !== v.unit) {
            if (hasMovements(row.id)) report.conflicts.push({ sku: v.sku, message: `Unidade mudou no catálogo (${row.unit} → ${v.unit}), mas o item já tem movimentos em ${row.unit}. Mantida.` });
            else patch.unit = v.unit;
          }
          const relink = row.source !== 'catalog' || row.catalog_id !== p.catalogId || row.catalog_missing;
          if (relink) Object.assign(patch, { source: 'catalog', catalogId: p.catalogId, catalogMissing: false });
          if (row.source === 'local') report.linked += 1;
          if (!Object.keys(patch).length) {
            report.unchanged += 1;
            continue;
          }
          updateItemRow(row.id, patch);
          if (row.source !== 'local') report.updated += 1;
        }
        for (const row of db.prepare("SELECT id, sku, catalog_missing FROM items WHERE source = 'catalog'").all()) {
          if (seen.has(row.sku)) continue;
          report.missing += 1;
          if (!row.catalog_missing) updateItemRow(row.id, { catalogMissing: true });
        }
        const info = { ...report, at: now().toISOString(), source, products: products.length };
        db.prepare("INSERT INTO meta (key, value) VALUES ('lastSync', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(JSON.stringify(info));
        return info;
      });
    },

    lastSync() {
      const r = db.prepare("SELECT value FROM meta WHERE key = 'lastSync'").get();
      return r ? JSON.parse(r.value) : null;
    },

    stats() {
      const r = db.prepare(`${STOCK_CTE} SELECT COUNT(*) AS items, COALESCE(SUM(value), 0) AS value,
        SUM(status = 'out' AND active = 1 AND (min_stock > 0 OR last_at IS NOT NULL)) AS out_count, SUM(status = 'low' AND active = 1) AS low FROM s`).get();
      const movements = db.prepare('SELECT COUNT(*) AS n FROM movements').get().n;
      return { items: r.items, value: r.value, out: r.out_count ?? 0, low: r.low ?? 0, movements };
    },

    close() {
      db.close();
    },
  };
}
