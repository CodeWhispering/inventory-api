import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createInventoryServer, parseUtcOffset } from '../server/app.js';
import { createCatalogClient } from '../server/catalog-client.js';
import { createStock } from '../server/stock.js';
import { product, startFakeCatalog } from './helpers/fake-catalog.js';

const KEY = 'chave-de-teste-123456';

async function start({ apiKey = KEY, catalogUrl = null, timeoutMs = 2000 } = {}) {
  const clock = { now: new Date('2026-11-01T12:00:00Z') };
  const stock = createStock(':memory:', { now: () => clock.now });
  const catalog = catalogUrl ? createCatalogClient({ baseUrl: catalogUrl, timeoutMs }) : null;
  const server = createInventoryServer({ stock, catalog, apiKey, utcOffsetMinutes: -180, now: () => clock.now, rateLimit: { limit: 10_000, windowMs: 60_000 } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { body, type, key = apiKey, headers = {} } = {}) => {
    const h = { ...headers };
    if (key) h['X-Api-Key'] = key;
    if (body !== undefined) h['Content-Type'] = type ?? 'application/json';
    const res = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text();
    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // CSV
    }
    return { status: res.status, headers: res.headers, body: parsed };
  };
  const at = (iso) => (clock.now = new Date(iso));
  const move = (body, opts) => call('POST', '/api/movements', { body, ...opts });
  return { stock, server, call, clock, at, move, close: () => new Promise((r) => server.close(r)) };
}

describe('itens', () => {
  let app;
  beforeAll(async () => (app = await start()));
  afterAll(() => app.close());

  it('cadastro com validação, SKU único e chave obrigatória', async () => {
    const created = await app.call('POST', '/api/items', { body: { sku: 'cafe 500', name: 'Café 500 g', minStock: '10', maxStock: '60', location: 'Corredor 2' } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ sku: 'CAFE-500', balance: 0, minStock: 10_000, maxStock: 60_000, status: 'out', source: 'local' });
    expect((await app.call('POST', '/api/items', { body: { sku: 'CAFE-500', name: 'Outro' } })).status).toBe(409);
    const bad = await app.call('POST', '/api/items', { body: { sku: 'x', name: '', unit: 'caixote' } });
    expect(bad.status).toBe(422);
    expect(Object.keys(bad.body.error.details).sort()).toEqual(['name', 'sku', 'unit']);
    expect((await app.call('POST', '/api/items', { key: '', body: { sku: 'AB', name: 'Ab' } })).body.error.code).toBe('missing_key');
    expect((await app.call('POST', '/api/items', { key: 'errada', body: { sku: 'AB', name: 'Ab' } })).body.error.code).toBe('invalid_key');
    expect((await app.call('GET', '/api/items/sku/cafe-500', { key: '' })).body.id).toBe(created.body.id);
  });

  it('a unidade não muda depois do primeiro movimento; o SKU nunca muda', async () => {
    const item = (await app.call('POST', '/api/items', { body: { sku: 'FARINHA', name: 'Farinha a granel', unit: 'un' } })).body;
    expect((await app.call('PATCH', `/api/items/${item.id}`, { body: { unit: 'kg', minStock: '2,5' } })).body).toMatchObject({ unit: 'kg', minStock: 2500 });
    await app.move({ itemId: item.id, type: 'in', quantity: '10,5', unitCost: '4,00' });
    expect((await app.call('PATCH', `/api/items/${item.id}`, { body: { unit: 'un' } })).body.error.details.unit).toMatch(/já tem movimentos/);
    expect((await app.call('PATCH', `/api/items/${item.id}`, { body: { sku: 'OUTRO' } })).body.error.details.sku).toMatch(/não muda/);
    expect((await app.call('PATCH', `/api/items/${item.id}`, { body: { location: 'Depósito', maxStock: '50' } })).body).toMatchObject({ location: 'Depósito', maxStock: 50_000, balance: 10_500 });
  });
});

describe('movimentos e custo médio', () => {
  let app;
  let cafe;
  beforeAll(async () => {
    app = await start();
    cafe = (await app.call('POST', '/api/items', { body: { sku: 'CAFE-500', name: 'Café 500 g', minStock: '10' } })).body;
  });
  afterAll(() => app.close());

  it('compra exige custo; o custo médio pondera as entradas', async () => {
    const noCost = await app.move({ itemId: cafe.id, type: 'in', quantity: 40 });
    expect(noCost.body.error.details).toEqual({ unitCost: 'Informe o custo unitário da compra.' });
    const first = await app.move({ itemId: cafe.id, type: 'in', quantity: '40', unitCost: '11,20', document: 'NF 1203' });
    expect(first.status).toBe(201);
    expect(first.headers.get('location')).toBe(`/api/movements/${first.body.movement.id}`);
    expect(first.body.item).toMatchObject({ balance: 40_000, value: 44_800, averageCost: 1120, status: 'ok' });
    app.at('2026-11-05T12:00:00Z');
    const second = await app.move({ sku: 'cafe-500', type: 'in', quantity: 20, unitCost: 1250 });
    // (40 × 11,20 + 20 × 12,50) ÷ 60 = 11,63
    expect(second.body.item).toMatchObject({ balance: 60_000, value: 69_800, averageCost: 1163 });
  });

  it('saída sai pelo custo médio, e o médio do que sobra não muda', async () => {
    app.at('2026-11-10T12:00:00Z');
    const out = await app.move({ itemId: cafe.id, type: 'out', quantity: 35, reason: 'venda', document: 'Pedido 88' });
    expect(out.body.movement).toMatchObject({ kind: 'out', quantity: -35_000, unitCost: 1163, balanceAfter: 25_000, averageCostAfter: 1163 });
    expect(out.body.movement.valueDelta).toBe(-40_717); // 35/60 do valor, sem arredondar o custo médio antes
    expect((await app.move({ itemId: cafe.id, type: 'out', quantity: 1, unitCost: 100 })).body.error.details.unitCost).toMatch(/custo médio/);
    expect((await app.move({ itemId: cafe.id, type: 'out', quantity: '1,5' })).body.error.details.quantity).toBe('unidade: só números inteiros.');
    expect((await app.move({ itemId: cafe.id, type: 'out', quantity: 1, reason: 'roubo' })).body.error.details.reason).toMatch(/venda, consumo/);
  });

  it('não deixa o saldo ficar negativo', async () => {
    const r = await app.move({ itemId: cafe.id, type: 'out', quantity: 30 });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'insufficient_stock', message: 'Saldo insuficiente: há 25 un e a saída é de 30 un.', details: { balance: 25_000, requested: 30_000 } });
    const all = await app.move({ itemId: cafe.id, type: 'out', quantity: 25, reason: 'perda' });
    expect(all.body.item).toMatchObject({ balance: 0, value: 0, status: 'out' }); // zerou: valor zera junto, sem centavo perdido
  });

  it('Idempotency-Key: a mesma chamada repetida não lança duas vezes', async () => {
    const headers = { 'Idempotency-Key': 'pedido-991-linha-1' };
    const a = await app.move({ itemId: cafe.id, type: 'in', quantity: 12, unitCost: '12,00' }, { headers });
    const b = await app.move({ itemId: cafe.id, type: 'in', quantity: 12, unitCost: '12,00' }, { headers });
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.headers.get('idempotent-replayed')).toBe('true');
    expect(b.body.movement.id).toBe(a.body.movement.id);
    expect(b.body.item.balance).toBe(12_000);
    expect((await app.move({ itemId: cafe.id, type: 'in', quantity: 13, unitCost: '12,00' }, { headers })).body.error.code).toBe('idempotency_mismatch');
    expect((await app.move({ itemId: cafe.id, type: 'in', quantity: 1, unitCost: 1 }, { headers: { 'Idempotency-Key': 'curta' } })).status).toBe(400);
  });

  it('item inativo não movimenta; SKU desconhecido sem catálogo dá 404', async () => {
    await app.call('PATCH', `/api/items/${cafe.id}`, { body: { active: false } });
    expect((await app.move({ itemId: cafe.id, type: 'out', quantity: 1 })).body.error.code).toBe('inactive_item');
    await app.call('PATCH', `/api/items/${cafe.id}`, { body: { active: true } });
    expect((await app.move({ sku: 'NAO-EXISTE', type: 'out', quantity: 1 })).status).toBe(404);
    expect((await app.move({ type: 'out', quantity: 1 })).body.error.details.item).toMatch(/itemId ou sku/);
  });
});

describe('estorno e ficha do item', () => {
  let app;
  let item;
  beforeAll(async () => {
    app = await start();
    item = (await app.call('POST', '/api/items', { body: { sku: 'ARROZ', name: 'Arroz a granel', unit: 'kg' } })).body;
  });
  afterAll(() => app.close());

  it('estorna uma vez; não estorna estorno; entrada já consumida não volta', async () => {
    const entry = (await app.move({ itemId: item.id, type: 'in', quantity: '20', unitCost: '6,40' })).body.movement;
    const out = (await app.move({ itemId: item.id, type: 'out', quantity: '12,5' })).body.movement;
    const rev = await app.call('POST', `/api/movements/${out.id}/reverse`, { body: { note: 'Venda cancelada' } });
    expect(rev.status).toBe(201);
    expect(rev.body.movement).toMatchObject({ kind: 'reversal', flow: 'out', reason: 'estorno', quantity: 12_500, reversalOf: out.id, note: 'Venda cancelada', balanceAfter: 20_000 });
    expect(rev.body.item).toMatchObject({ balance: 20_000, value: 12_800 });
    expect((await app.call('POST', `/api/movements/${out.id}/reverse`)).body.error.code).toBe('already_reversed');
    expect((await app.call('POST', `/api/movements/${rev.body.movement.id}/reverse`)).body.error.code).toBe('not_reversible');
    await app.move({ itemId: item.id, type: 'out', quantity: '15' });
    const blocked = await app.call('POST', `/api/movements/${entry.id}/reverse`);
    expect(blocked.body.error.code).toBe('insufficient_stock');
    expect((await app.call('GET', `/api/movements/${out.id}`)).body.reversedBy).toBe(rev.body.movement.id);
  });

  it('ficha: do mais novo ao mais antigo, com saldo depois de cada movimento', async () => {
    const k = (await app.call('GET', `/api/items/${item.id}/movements`)).body;
    expect(k.items.map((m) => [m.kind, m.quantity, m.balanceAfter])).toEqual([
      ['out', -15_000, 5000],
      ['reversal', 12_500, 20_000],
      ['out', -12_500, 7500],
      ['in', 20_000, 20_000],
    ]);
  });

  it('o saldo é sempre a soma dos movimentos (sequência aleatória)', async () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
    const ids = [];
    for (let i = 0; i < 60; i += 1) {
      const r = rand();
      if (r < 0.45) ids.push((await app.move({ itemId: item.id, type: 'in', quantity: (Math.floor(rand() * 9000) + 1) / 1000, unitCost: Math.floor(rand() * 900) + 100 })).body.movement?.id);
      else if (r < 0.85) ids.push((await app.move({ itemId: item.id, type: 'out', quantity: (Math.floor(rand() * 6000) + 1) / 1000 })).body.movement?.id);
      else if (ids.length) await app.call('POST', `/api/movements/${ids.splice(Math.floor(rand() * ids.length), 1)[0]}/reverse`);
    }
    const sum = app.stock.db.prepare('SELECT SUM(quantity) AS q, SUM(value_delta) AS v FROM movements WHERE item_id = ?').get(item.id);
    const now = (await app.call('GET', `/api/items/${item.id}`)).body;
    expect(now.balance).toBe(sum.q);
    expect(now.value).toBe(sum.v);
    expect(now.balance).toBeGreaterThanOrEqual(0);
    expect(app.stock.db.prepare('SELECT COUNT(*) AS n FROM movements WHERE balance_after < 0 OR value_after < 0').get().n).toBe(0);
  });
});

describe('contagem física', () => {
  let app;
  beforeAll(async () => {
    app = await start();
    for (const [sku, name, unit, qty, cost, location] of [
      ['CAFE-500', 'Café 500 g', 'un', 24, '11,20', 'A1'],
      ['ARROZ', 'Arroz a granel', 'kg', '12,5', '6,40', 'B2'],
      ['SAL-1K', 'Sal refinado 1 kg', 'un', 10, '2,10', 'A1'],
    ]) {
      const item = (await app.call('POST', '/api/items', { body: { sku, name, unit, location } })).body;
      await app.move({ itemId: item.id, type: 'in', quantity: qty, unitCost: cost });
    }
  });
  afterAll(() => app.close());

  it('prévia não grava; aplicar gera ajustes valorizados pelo custo médio', async () => {
    const lines = [
      { sku: 'CAFE-500', counted: 22 },
      { sku: 'arroz', counted: '12,75' },
      { sku: 'SAL-1K', counted: 10 },
    ];
    const preview = await app.call('POST', '/api/counts', { body: { lines, dryRun: true } });
    expect(preview.status).toBe(200);
    expect(preview.body.lines.map((l) => [l.sku, l.diff, l.valueDelta])).toEqual([
      ['CAFE-500', -2000, -2240],
      ['ARROZ', 250, 160],
      ['SAL-1K', 0, 0],
    ]);
    expect(preview.body).toMatchObject({ countId: null, adjusted: 2, unchanged: 1, valueDelta: -2080 });
    expect((await app.call('GET', '/api/health')).body.movements).toBe(3);
    const applied = await app.call('POST', '/api/counts', { body: { lines, note: 'Inventário de novembro' } });
    expect(applied.status).toBe(201);
    expect(applied.body.countId).toBe(1);
    expect((await app.call('GET', '/api/items/sku/CAFE-500')).body.balance).toBe(22_000);
    const adj = (await app.call('GET', '/api/movements?kind=adjust')).body.items;
    expect(adj.map((m) => [m.sku, m.reason, m.note, m.countId])).toEqual([
      ['ARROZ', 'contagem', 'Inventário de novembro', 1],
      ['CAFE-500', 'contagem', 'Inventário de novembro', 1],
    ]);
  });

  it('linhas com problema voltam todas juntas e nada é gravado', async () => {
    const r = await app.call('POST', '/api/counts', { body: { lines: [{ sku: 'CAFE-500', counted: 1 }, { sku: 'CAFE-500', counted: 2 }, { sku: 'XYZ', counted: 1 }, { sku: 'SAL-1K', counted: '1,5' }] } });
    expect(r.status).toBe(422);
    expect(r.body.error.details.lines.map((l) => l.message)).toEqual(['CAFE-500 aparece duas vezes na contagem.', 'Item não encontrado (XYZ).', 'SAL-1K: unidade: só números inteiros.']);
    expect((await app.call('GET', '/api/items/sku/CAFE-500')).body.balance).toBe(22_000);
  });

  it('folha de contagem: exporta, preenche no Excel e importa', async () => {
    const sheet = await app.call('GET', '/api/export/count-sheet.csv?location=A1', { key: '' });
    expect(sheet.headers.get('content-disposition')).toMatch(/contagem-2026-11-01\.csv/);
    const rows = sheet.body.replace(/^﻿/, '').trim().split('\r\n');
    expect(rows).toEqual(['SKU;Item;Local;Unidade;Saldo no sistema;Contado', 'CAFE-500;Café 500 g;A1;un;22;', 'SAL-1K;Sal refinado 1 kg;A1;un;10;']);
    const filled = `${rows[0]}\r\n${rows[1]}21\r\n${rows[2]}\r\n`;
    const preview = await app.call('POST', '/api/counts?dryRun=true', { body: filled, type: 'text/csv' });
    expect(preview.body).toMatchObject({ adjusted: 1, skipped: 1, dryRun: true });
    const wrong = await app.call('POST', '/api/counts', { body: `${rows[0]}\r\nCAFE-500;;;;;vinte\r\n`, type: 'text/csv' });
    expect(wrong.body.error.details.lines).toEqual([{ index: 0, sku: 'CAFE-500', line: 2, message: 'CAFE-500: Use um número como 12 ou 1,5.' }]);
    expect((await app.call('POST', '/api/counts', { body: filled, type: 'text/csv' })).status).toBe(201);
    expect((await app.call('GET', '/api/items/sku/CAFE-500')).body.balance).toBe(21_000);
  });
});

describe('alertas, giro e planilhas', () => {
  let app;
  beforeAll(async () => {
    app = await start();
    const mk = async (body) => (await app.call('POST', '/api/items', { body })).body;
    const cafe = await mk({ sku: 'CAFE-500', name: 'Café 500 g', minStock: 10, maxStock: 60 });
    const sal = await mk({ sku: 'SAL-1K', name: 'Sal 1 kg', minStock: 5 });
    const vela = await mk({ sku: 'VELA', name: 'Vela de aniversário' });
    await mk({ sku: 'NOVO', name: 'Item sem movimento' });
    // novembro (fuso -03:00): café entra 60 no dia 1º, sai 30 no dia 11 e 20 no dia 21
    app.at('2026-11-01T03:00:00Z');
    await app.move({ itemId: cafe.id, type: 'in', quantity: 60, unitCost: '10,00' });
    await app.move({ itemId: sal.id, type: 'in', quantity: 8, unitCost: '2,00' });
    await app.move({ itemId: vela.id, type: 'in', quantity: 40, unitCost: '0,50' });
    app.at('2026-11-11T03:00:00Z');
    await app.move({ itemId: cafe.id, type: 'out', quantity: 30 });
    app.at('2026-11-21T03:00:00Z');
    await app.move({ itemId: cafe.id, type: 'out', quantity: 20 });
    const sale = (await app.move({ itemId: sal.id, type: 'out', quantity: 4 })).body.movement;
    await app.call('POST', `/api/movements/${sale.id}/reverse`); // venda cancelada não conta como consumo
    await app.move({ itemId: sal.id, type: 'out', quantity: 3 });
    app.at('2026-12-02T15:00:00Z');
  });
  afterAll(() => app.close());

  it('alerta: abaixo do mínimo, com sugestão de compra', async () => {
    const alerts = (await app.call('GET', '/api/alerts')).body.items;
    expect(alerts.map((a) => [a.sku, a.status, a.balance, a.suggestedOrder])).toEqual([
      ['CAFE-500', 'low', 10_000, 50_000], // até o máximo (60)
      ['SAL-1K', 'low', 5000, 5000], // sem máximo: dobro do mínimo
    ]);
    const health = (await app.call('GET', '/api/health')).body;
    expect(health).toMatchObject({ items: 4, low: 2, out: 0, value: 10_000 + 1000 + 2000 });
    const byStatus = (await app.call('GET', '/api/items?sort=status')).body.items.map((i) => [i.sku, i.status]);
    expect(byStatus).toEqual([['NOVO', 'out'], ['CAFE-500', 'low'], ['SAL-1K', 'low'], ['VELA', 'ok']]);
  });

  it('giro de novembro: consumo, saldo médio no tempo, cobertura e itens parados', async () => {
    const r = (await app.call('GET', '/api/reports/turnover?from=2026-11-01&to=2026-11-30')).body;
    expect(r).toMatchObject({ from: '2026-11-01T03:00:00.000Z', to: '2026-12-01T03:00:00.000Z', days: 30 });
    const cafe = r.items.find((i) => i.sku === 'CAFE-500');
    // 60 por 10 dias, 30 por 10 dias, 10 por 10 dias → média 33,333
    expect(cafe).toMatchObject({ opening: 0, received: 60_000, consumption: 50_000, closing: 10_000, averageStock: 33_333, costOfGoods: 50_000, idle: false });
    expect(cafe.turnover).toBeCloseTo(1.5, 5);
    expect(cafe.coverageDays).toBeCloseTo(6, 5); // 10 ÷ (50/30 por dia)
    const sal = r.items.find((i) => i.sku === 'SAL-1K');
    expect(sal.consumption).toBe(3000); // a venda estornada não conta
    expect(r.items.find((i) => i.sku === 'VELA')).toMatchObject({ consumption: 0, idle: true, turnover: 0, coverageDays: null });
    expect(r.items.map((i) => i.sku)).not.toContain('NOVO');
    expect(r.items[0].sku).toBe('CAFE-500'); // maior giro primeiro
    expect(r.totals.idle).toBe(1);
    expect(r.totals.costOfGoods).toBe(50_000 + 600);
  });

  it('período padrão, limites e datas inválidas', async () => {
    const r = (await app.call('GET', '/api/reports/turnover')).body;
    expect([r.from, r.to]).toEqual(['2026-11-03T03:00:00.000Z', '2026-12-03T03:00:00.000Z']); // últimos 30 dias, incluindo hoje
    expect((await app.call('GET', '/api/reports/turnover?from=2026-02-30')).status).toBe(400);
    expect((await app.call('GET', '/api/reports/turnover?from=2026-11-10&to=2026-11-01')).status).toBe(400);
    expect((await app.call('GET', '/api/reports/turnover?from=2024-01-01&to=2026-01-01')).body.error.message).toMatch(/366 dias/);
    expect(parseUtcOffset('-03:00')).toBe(-180);
    expect(() => parseUtcOffset('3')).toThrow();
  });

  it('planilhas de saldo e de movimentos (datas no fuso da loja)', async () => {
    const s = (await app.call('GET', '/api/export/stock.csv?status=low')).body.replace(/^﻿/, '').trim().split('\r\n');
    expect(s[0]).toBe('SKU;Item;Unidade;Local;Saldo;Mínimo;Máximo;Situação;Custo médio;Valor em estoque;Última movimentação');
    expect(s[1]).toBe('CAFE-500;Café 500 g;un;;10;10;60;abaixo do mínimo;10,00;100,00;21/11/2026 00:00');
    const m = (await app.call('GET', '/api/export/movements.csv?from=2026-11-21&to=2026-11-21')).body.replace(/^﻿/, '').trim().split('\r\n');
    expect(m).toHaveLength(5);
    expect(m[1]).toBe('21/11/2026 00:00;5;CAFE-500;Café 500 g;saída;venda;-20;un;10,00;-200,00;10;;;');
    expect(m.slice(2)).toEqual([
      '21/11/2026 00:00;6;SAL-1K;Sal 1 kg;saída;venda;-4;un;2,00;-8,00;4;;;',
      '21/11/2026 00:00;7;SAL-1K;Sal 1 kg;estorno;estorno;4;un;2,00;8,00;8;;Estorno do movimento #6;6',
      '21/11/2026 00:00;8;SAL-1K;Sal 1 kg;saída;venda;-3;un;2,00;-6,00;5;;;',
    ]);
  });
});

describe('integração com o catálogo de produtos (#33)', () => {
  let app;
  let catalog;
  beforeAll(async () => {
    catalog = await startFakeCatalog([
      product(1, 'CAF-500', 'Café torrado 500 g', { barcode: '7891000100103' }),
      product(2, 'ARZ-5K', 'Arroz tipo 1 5 kg', { unit: 'pct' }),
      product(3, 'FEI-1K', 'Feijão carioca 1 kg'),
      ...Array.from({ length: 120 }, (_, i) => product(100 + i, `ITEM-${String(i).padStart(3, '0')}`, `Item de teste ${i}`)),
    ]);
    app = await start({ catalogUrl: catalog.url });
  });
  afterAll(async () => {
    await app.close();
    await catalog.close();
  });

  it('sincroniza todas as páginas; liga item local com o mesmo SKU', async () => {
    const local = (await app.call('POST', '/api/items', { body: { sku: 'FEI-1K', name: 'Feijão (cadastro antigo)', minStock: 6, location: 'C3' } })).body;
    const r = await app.call('POST', '/api/sync');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ created: 122, linked: 1, missing: 0, conflicts: [], products: 123, source: catalog.url });
    expect(catalog.state.requests.filter((p) => p.startsWith('/api/products?'))).toHaveLength(2);
    const fei = (await app.call('GET', `/api/items/${local.id}`)).body;
    expect(fei).toMatchObject({ source: 'catalog', catalogId: 3, name: 'Feijão carioca 1 kg', minStock: 6000, location: 'C3' });
    expect((await app.call('GET', '/api/sync')).body.lastSync.created).toBe(122);
    // item do catálogo: nome se altera lá
    expect((await app.call('PATCH', `/api/items/${local.id}`, { body: { name: 'Outro nome' } })).body.error.details.name).toMatch(/catálogo/);
  });

  it('mudanças no catálogo: renomeado, sumido e unidade que não pode mudar', async () => {
    const arroz = (await app.call('GET', '/api/items/sku/ARZ-5K')).body;
    await app.move({ itemId: arroz.id, type: 'in', quantity: 10, unitCost: '24,90' });
    catalog.state.products = catalog.state.products.filter((p) => p.sku !== 'ITEM-000').map((p) => (p.sku === 'CAF-500' ? { ...p, name: 'Café torrado e moído 500 g' } : p.sku === 'ARZ-5K' ? { ...p, unit: 'kg' } : p));
    const r = (await app.call('POST', '/api/sync')).body;
    expect(r).toMatchObject({ created: 0, updated: 1, missing: 1 });
    expect(r.conflicts).toEqual([{ sku: 'ARZ-5K', message: 'Unidade mudou no catálogo (pct → kg), mas o item já tem movimentos em pct. Mantida.' }]);
    expect((await app.call('GET', '/api/items/sku/CAF-500')).body.name).toBe('Café torrado e moído 500 g');
    expect((await app.call('GET', '/api/items/sku/ITEM-000')).body.catalogMissing).toBe(true);
  });

  it('movimento com SKU que ainda não está no estoque busca o produto no catálogo', async () => {
    catalog.state.products.push(product(500, 'OLEO-900', 'Óleo de soja 900 ml'));
    const r = await app.move({ sku: 'oleo-900', type: 'in', quantity: 24, unitCost: '7,49' });
    expect(r.status).toBe(201);
    expect(r.body.item).toMatchObject({ sku: 'OLEO-900', name: 'Óleo de soja 900 ml', source: 'catalog', catalogId: 500, balance: 24_000 });
    expect(catalog.state.requests).toContain('/api/products/sku/OLEO-900');
    expect((await app.move({ sku: 'NADA', type: 'in', quantity: 1, unitCost: 1 })).body.error.message).toMatch(/nem no catálogo/);
  });

  it('catálogo fora do ar ou não configurado', async () => {
    catalog.state.down = true;
    expect((await app.call('POST', '/api/sync')).body.error).toMatchObject({ code: 'catalog_error' });
    catalog.state.down = false;
    const off = await start({ catalogUrl: 'http://127.0.0.1:9' });
    expect((await off.call('POST', '/api/sync')).body.error.code).toBe('catalog_unavailable');
    await off.close();
    const none = await start();
    expect((await none.call('POST', '/api/sync')).status).toBe(503);
    expect((await none.call('GET', '/api/health')).body.catalog).toEqual({ configured: false });
    await none.close();
  });
});
