// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnTestServer } from './helpers/spawn-server.js';

const KEY = 'chave-do-paiol-123456';
const nodeFetch = globalThis.fetch;
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const sent = [];
let server;

async function waitFor(check, { timeout = 3000, message = 'condição' } = {}) {
  const start = Date.now();
  for (;;) {
    try {
      const value = check();
      if (value) return value;
    } catch {
      // ainda não
    }
    if (Date.now() - start > timeout) throw new Error(`tempo esgotado esperando ${message}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}
const text = (s) => $(s)?.textContent.replace(/\s+/g, ' ').trim();
const parts = (s) => [...$(s).children].map((c) => c.textContent).join(' ');
const rows = () => $$('#items tbody tr').map((tr) => [$('.bin__name', tr)?.textContent, $('.status', tr)?.textContent]);
function type(el, value) {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
const submit = (form) => form.dispatchEvent(new Event('submit', { cancelable: true }));
function go(hash) {
  const changed = new Promise((r) => window.addEventListener('hashchange', r, { once: true }));
  location.hash = hash;
  return changed;
}
async function answerKey() {
  const input = await waitFor(() => $('#key-dialog[open] #key-input'), { message: 'diálogo da chave' });
  input.value = KEY;
  submit(input.form);
}

beforeAll(async () => {
  server = await spawnTestServer(path.resolve(__dirname, 'helpers/test-server.mjs'), { TEST_API_KEY: KEY });
  globalThis.fetch = (p, init = {}) => {
    sent.push({ path: p, method: init.method ?? 'GET', headers: init.headers ?? {} });
    return nodeFetch(server.base + p, init);
  };
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close() {
    if (!this.hasAttribute('open')) return;
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
  document.documentElement.innerHTML = readFileSync(path.resolve(__dirname, '../index.html'), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
  await import('../src/main.js');
  await waitFor(() => document.body.dataset.state === 'ready' && $$('#items tbody tr').length, { message: 'a página carregar' });
});
afterAll(() => server?.stop());

describe('estoque', () => {
  it('indicadores, alerta de reposição e itens por situação', () => {
    expect($$('#kpis .kpi').map((k) => `${$('dt', k).textContent}=${$('dd', k).textContent}`)).toEqual(['itens=3', 'abaixo do mínimo=1', 'zerados=0', 'em estoque=R$ 392,70']);
    expect($('#sync').hidden).toBe(false);
    expect(text('#sync-info')).toMatch(/^Catálogo sincronizado em/);
    expect(text('#alerts h2')).toBe('Repor estoque · 1 item');
    expect(parts('#alerts .alert')).toBe('Água mineral 500 ml 18 un de mín. 24 comprar 30 un');
    expect(rows()).toEqual([
      ['Água mineral 500 ml', 'Abaixo do mínimo'],
      ['Arroz a granel', 'Ok'],
      ['Café torrado 500 g', 'Ok'],
    ]);
    const cafe = $$('#items tbody tr')[2];
    expect($('.gauge', cafe).getAttribute('aria-label')).toBe('Saldo 18 un, mínimo 10 un, máximo 60 un');
    expect(text('#items tbody tr:nth-child(2) .qty')).toBe('30 kg');
  });

  it('filtros por situação, local e busca', async () => {
    $('#status-filter [data-status="low"]').click();
    await waitFor(() => rows().length === 1);
    expect($('#export-stock').getAttribute('href')).toBe('/api/export/stock.csv?status=low');
    $('#status-filter [data-status=""]').click();
    await waitFor(() => rows().length === 3);
    expect($$('#location-filter option').map((o) => o.textContent)).toEqual(['Todos os locais', 'Corredor 2 (1)', 'Câmara fria (1)', 'Depósito (1)']);
    type($('#item-search'), 'cafe');
    await waitFor(() => rows().length === 1, { message: 'busca' });
    expect(rows()[0][0]).toBe('Café torrado 500 g');
    type($('#item-search'), '');
    await waitFor(() => rows().length === 3);
  });

  it('ficha do item: saldo no tempo, movimentos e parâmetros (pede a chave)', async () => {
    $$('#items .bin__name').find((b) => b.textContent === 'Café torrado 500 g').click();
    await waitFor(() => $('#drawer-title')?.textContent === 'Café torrado 500 g', { message: 'gaveta' });
    expect(text('#drawer .kicker')).toBe('CAF-500 · do catálogo');
    expect(text('#drawer-balance')).toBe('18');
    expect($('#drawer .chart').getAttribute('aria-label')).toBe('Saldo nos últimos 2 movimentos: de 40 un a 18 un');
    expect($$('#drawer .k').map((k) => text(`#drawer .k:nth-child(${$$('#drawer .k').indexOf(k) + 1}) .k__what`))).toEqual(['Saída · Venda · Pedido 5', 'Entrada · Compra · NF 1']);
    // item do catálogo: nome não é editável aqui
    expect($('#item-form').elements.namedItem('name')).toBeNull();
    const f = $('#item-form');
    f.elements.namedItem('minStock').value = '20';
    f.elements.namedItem('maxStock').value = '15';
    submit(f);
    await answerKey();
    await waitFor(() => text('#item-form [data-error="maxStock"]'), { message: 'erro do máximo' });
    expect(text('#item-form [data-error="maxStock"]')).toBe('O máximo precisa ser maior que o mínimo.');
    f.elements.namedItem('maxStock').value = '80';
    submit(f);
    await waitFor(() => $('#toast').textContent === 'Parâmetros salvos.', { message: 'salvar' });
    await waitFor(() => rows().find(([n]) => n === 'Café torrado 500 g')[1] === 'Abaixo do mínimo', { message: 'café abaixo do novo mínimo' });
    expect(sessionStorage.getItem('paiol:chave')).toBe(KEY);
  });
});

describe('lançamentos', () => {
  it('saída: busca o item, mostra a prévia e envia com Idempotency-Key', async () => {
    $('#new-out').click();
    const form = $('#movement-form');
    expect(form.dataset.kind).toBe('out');
    expect($$('#mov-reason option').map((o) => o.value)).toEqual(['venda', 'consumo', 'perda', 'devolucao', 'outra']);
    type($('#mov-item'), 'arroz');
    const option = await waitFor(() => $$('#mov-suggestions button').find((b) => b.textContent.startsWith('Arroz a granel')), { message: 'sugestão' });
    option.click();
    expect(parts('#mov-chosen')).toBe('Arroz a granel ARZ-GRA saldo 30 kg trocar');
    type($('#mov-quantity'), '31');
    expect(text('#mov-preview')).toBe('Saldo insuficiente: há 30 kg.');
    type($('#mov-quantity'), '26,5');
    expect(text('#mov-preview')).toBe('Saldo passa de 30 kg para 3,5 kg. Fica abaixo do mínimo (mínimo 5).');
    $('#mov-document').value = 'Pedido 77';
    submit(form);
    await waitFor(() => $('#toast').textContent.startsWith('Saída de 26,5 kg lançada'), { message: 'saída lançada' });
    expect($('#toast').textContent).toBe('Saída de 26,5 kg lançada: Arroz a granel fica com 3,5 kg.');
    const post = sent.filter((s) => s.path === '/api/movements' && s.method === 'POST').at(-1);
    expect(post.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{32,36}$/);
    await waitFor(() => text('#alerts h2') === 'Repor estoque · 3 itens', { message: 'alerta do arroz' });
  });

  it('entrada: custo médio na prévia; erro do servidor no campo', async () => {
    $$('#items .bin__name').find((b) => b.textContent === 'Café torrado 500 g').click();
    await waitFor(() => $('#drawer-title')?.textContent === 'Café torrado 500 g');
    $$('#drawer .btn--in')[0].click();
    expect(parts('#mov-chosen')).toContain('Café torrado 500 g CAF-500 saldo 18 un');
    expect(text('#mov-cost-hint')).toBe('Custo médio atual: R$ 11,20');
    type($('#mov-quantity'), '1,5');
    expect(text('#movement-form [data-error="quantity"]')).toBe('unidade: só números inteiros.');
    type($('#mov-quantity'), '12');
    type($('#mov-cost'), '12,40');
    expect(text('#mov-preview')).toBe('Saldo passa de 18 un para 30 un. Custo médio: R$ 11,20 → R$ 11,68.');
    type($('#mov-cost'), '');
    submit($('#movement-form'));
    await waitFor(() => text('#movement-form [data-error="unitCost"]'), { message: 'erro do custo' });
    expect(text('#movement-form [data-error="unitCost"]')).toBe('Informe o custo unitário da compra.');
    type($('#mov-cost'), '12,40');
    submit($('#movement-form'));
    await waitFor(() => text('#drawer-balance') === '30', { message: 'gaveta atualizada' });
  });

  it('SKU que ainda não está no estoque vem do catálogo de produtos', async () => {
    $('#new-in').click();
    type($('#mov-item'), 'oleo-900');
    const fromCatalog = await waitFor(() => $('#mov-suggestions .from-catalog'), { message: 'opção do catálogo' });
    expect(fromCatalog.textContent).toBe('Buscar o SKU OLEO-900 no catálogo de produtos');
    fromCatalog.click();
    expect(parts('#mov-chosen')).toBe('SKU OLEO-900 OLEO-900 novo, vem do catálogo trocar');
    type($('#mov-quantity'), '24');
    type($('#mov-cost'), '7,49');
    submit($('#movement-form'));
    await waitFor(() => $('#toast').textContent.includes('Óleo de soja 900 ml fica com 24 un'), { message: 'óleo criado' });
    await waitFor(() => rows().some(([name]) => name === 'Óleo de soja 900 ml'));
  });
});

describe('movimentos, giro, contagem e catálogo', () => {
  it('estorna uma saída', async () => {
    await go('#movimentos');
    await waitFor(() => $$('#movements tbody tr').length === 8, { message: 'movimentos' });
    expect(text('#mov-summary')).toBe('8 movimentos');
    const sale = $$('#movements tbody tr').find((tr) => tr.textContent.includes('Pedido 77'));
    expect(text(`#movements tr[data-id="${sale.dataset.id}"] .kind`)).toBe('Saída');
    $('.link--danger', sale).click();
    expect(text('#dialog h2')).toBe(`Estornar movimento #${sale.dataset.id}?`);
    $('#reverse-note').value = 'Pedido cancelado';
    $('#confirm-reverse').click();
    await waitFor(() => $('#toast').textContent.startsWith(`Movimento #${sale.dataset.id} estornado`), { message: 'estorno' });
    await waitFor(() => $('#movements tbody tr.mv--reversal'));
    expect(text('#movements tbody tr.mv--reversal td:nth-child(3)')).toBe(`Estorno do movimento #${sale.dataset.id}`);
    expect($(`#movements tr[data-id="${sale.dataset.id}"]`).classList.contains('is-reversed')).toBe(true);
    $('#mov-kind').value = 'in';
    $('#mov-kind').dispatchEvent(new Event('change'));
    await waitFor(() => text('#mov-summary') === '5 movimentos', { message: 'filtro de tipo' });
  });

  it('giro dos últimos 30 dias', async () => {
    await go('#giro');
    await waitFor(() => $$('#report tbody tr').length === 4, { message: 'relatório' });
    expect($$('#report-tiles dt').map((d) => d.textContent)).toEqual(['Custo das saídas', 'Estoque médio', 'Giro no período', 'Itens parados']);
    const first = $$('#report tbody tr')[0];
    expect($('.bin__name', first).textContent).toBe('Água mineral 500 ml'); // vendeu 30 de um saldo médio menor: maior giro
    expect($('#report-form .chip.is-active').textContent).toBe('30 dias');
    const arroz = $$('#report tbody tr').find((tr) => tr.textContent.includes('Arroz'));
    expect(arroz.textContent).toContain('0 kg'); // venda estornada não é consumo
    expect(arroz.classList.contains('is-idle')).toBe(true);
  });

  it('contagem física: prévia e aplicação', async () => {
    await go('#estoque');
    $('#open-count').click();
    await waitFor(() => $$('#count-table tbody tr').length === 4, { message: 'lista da contagem' });
    $('input[data-sku="AGU-500"]').value = '16';
    $('input[data-sku="CAF-500"]').value = '30';
    $('#count-preview').click();
    await waitFor(() => $('#count-result .diff'), { message: 'prévia da contagem' });
    expect(text('#count-result p')).toBe('2 contado(s): 1 com diferença, 1 conferem. Efeito no valor do estoque: -R$ 1,90.');
    expect(text('#count-apply')).toBe('Aplicar 1 ajuste(s)');
    $('#count-apply').click();
    await waitFor(() => $('#toast').textContent === 'Contagem aplicada: 1 ajuste(s), -R$ 1,90 no valor do estoque.', { message: 'contagem aplicada' });
    expect($('#dialog').open).toBe(false);
  });

  it('sincroniza com o catálogo', async () => {
    $('#sync').click();
    await waitFor(() => $('#toast').textContent.startsWith('Catálogo sincronizado'), { message: 'sincronizar' });
    expect($('#toast').textContent).toBe('Catálogo sincronizado: 4 produto(s) no catálogo, 0 novo(s), 0 atualizado(s), 4 sem mudança.');
  });
});
