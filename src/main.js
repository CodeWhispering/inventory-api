import '@fontsource/chivo/400.css';
import '@fontsource/chivo/700.css';
import '@fontsource/chivo/900.css';
import '@fontsource/chivo-mono/400.css';
import '@fontsource/chivo-mono/600.css';
import './style.css';

import { formatMoney } from '../server/shared/money.js';
import { QuantityError, averageCost, formatQuantity, parseQuantity, stockStatus, valueOf, withUnit } from '../server/shared/quantity.js';
import { ApiError, get, onKeyNeeded, request } from './lib/api.js';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const STATUS = { out: 'Zerado', low: 'Abaixo do mínimo', ok: 'Ok', over: 'Acima do máximo' };
const KIND = { in: 'Entrada', out: 'Saída', adjust: 'Contagem', reversal: 'Estorno' };
const PAGE = 50;

const state = {
  tab: 'estoque',
  health: null,
  reasons: { in: {}, out: {} },
  items: { q: '', status: '', location: '', sort: 'status', page: 1 },
  movs: { q: '', kind: '', from: '', to: '', page: 1 },
  report: { from: '', to: '' },
};

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  node.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}
/** replaceChildren que aceita listas (aninhadas) e ignora vazios, como h(). */
const fill = (node, ...children) => node.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== ''));
const svg = (tag, attrs = {}) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
};

const dateTime = (iso) => new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function reasonLabel(m) {
  if (m.kind === 'reversal') return `do movimento #${m.reversalOf}`;
  if (m.kind === 'adjust') return 'diferença no inventário';
  return state.reasons[m.kind]?.[m.reason] ?? m.reason;
}
const signed = (milli, unit) => `${milli > 0 ? '+' : '−'}${formatQuantity(Math.abs(milli), unit)}`;
const num = (n, digits = 1) => n.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** UUID para a Idempotency-Key. randomUUID só existe em contexto seguro (https ou localhost). */
function uuid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

let toastTimer;
function toast(message) {
  const t = $('#toast');
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4000);
}
const errorText = (error) => (error instanceof ApiError ? error.message : 'Algo deu errado. Tente de novo.');
const fail = (error) => toast(errorText(error));

function openDialog(...content) {
  const d = $('#dialog');
  fill(d, h('div', { class: 'dialog__body' }, ...content));
  if (!d.open) d.showModal();
  return d;
}
const closeDialog = () => $('#dialog').close();

// A chave tem o próprio diálogo, por cima de qualquer outro (mesmo padrão da Gôndola).
onKeyNeeded(
  (reason) =>
    new Promise((resolve) => {
      const d = $('#key-dialog');
      const input = h('input', { type: 'password', id: 'key-input', autocomplete: 'off', 'aria-label': 'Chave' });
      let answer = null;
      const form = h(
        'form',
        { class: 'form' },
        h('h2', {}, 'Chave para alterar o estoque'),
        h('p', { class: 'muted' }, 'Este servidor exige a chave API_KEY para gravar. Ela fica só nesta aba.'),
        input,
        h('p', { class: 'error', role: 'alert' }, reason),
        h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => d.close() }, 'Cancelar'), h('button', { type: 'submit', class: 'btn btn--in' }, 'Usar chave')),
      );
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        answer = input.value.trim() || null;
        d.close();
      });
      fill(d, h('div', { class: 'dialog__body' }, form));
      d.addEventListener('close', () => resolve(answer), { once: true });
      d.showModal();
      input.focus();
    }),
);

// ------------------------------------------------------------------ medidor de saldo

/** Barra do saldo com as marcas de mínimo e máximo. */
function gauge(item, { big = false } = {}) {
  const top = Math.max(item.maxStock ?? 0, item.minStock * 2, item.balance, 1) * 1.08;
  const pct = (v) => `${Math.min(100, (v / top) * 100).toFixed(2)}%`;
  return h(
    'div',
    { class: `gauge gauge--${item.status}${big ? ' gauge--big' : ''}`, role: 'img', 'aria-label': `Saldo ${withUnit(item.balance, item.unit)}${item.minStock ? `, mínimo ${withUnit(item.minStock, item.unit)}` : ''}${item.maxStock ? `, máximo ${withUnit(item.maxStock, item.unit)}` : ''}` },
    h('span', { class: 'gauge__fill', style: `width:${pct(item.balance)}` }),
    item.minStock ? h('span', { class: 'gauge__mark gauge__mark--min', style: `left:${pct(item.minStock)}`, title: `mínimo ${withUnit(item.minStock, item.unit)}` }) : '',
    item.maxStock ? h('span', { class: 'gauge__mark gauge__mark--max', style: `left:${pct(item.maxStock)}`, title: `máximo ${withUnit(item.maxStock, item.unit)}` }) : '',
  );
}
const statusChip = (status) => h('span', { class: `status status--${status}` }, STATUS[status]);

// ------------------------------------------------------------------ cabeçalho

async function loadHealth() {
  const s = (state.health = await get('/api/health'));
  const kpi = (label, value, tone = '') => h('div', { class: `kpi${tone ? ` kpi--${tone}` : ''}` }, h('dt', {}, label), h('dd', {}, value));
  fill($('#kpis'), kpi('itens', String(s.items)), kpi('abaixo do mínimo', String(s.low), s.low ? 'warn' : ''), kpi('zerados', String(s.out), s.out ? 'bad' : ''), kpi('em estoque', formatMoney(s.value)));
  $('#sync').hidden = !s.catalog.configured;
  const last = s.lastSync;
  $('#sync-info').textContent = s.catalog.configured ? (last ? `Catálogo sincronizado em ${dateTime(last.at)}` : 'Catálogo ainda não sincronizado') : 'Sem catálogo de produtos (só itens locais)';
}

// ------------------------------------------------------------------ estoque

const itemQuery = (extra = {}) => {
  const f = { ...state.items, ...extra };
  const p = new URLSearchParams();
  if (f.q) p.set('q', f.q);
  if (f.status) p.set('status', f.status);
  if (f.location) p.set('location', f.location);
  return p;
};

let itemTicket = 0;
async function loadItems() {
  const ticket = ++itemTicket;
  const p = itemQuery();
  p.set('sort', state.items.sort);
  p.set('page', String(state.items.page));
  p.set('pageSize', String(PAGE));
  const [data, alerts] = await Promise.all([get(`/api/items?${p}`), get('/api/alerts')]);
  if (ticket !== itemTicket) return;
  renderItems(data);
  renderAlerts(alerts.items);
  const loc = $('#location-filter');
  const current = state.items.location;
  fill(loc, h('option', { value: '' }, 'Todos os locais'), data.locations.map((l) => h('option', { value: l.name, selected: l.name === current }, `${l.name} (${l.count})`)));
  $('#export-stock').href = `/api/export/stock.csv?${itemQuery()}`;
}

function renderItems({ items, total, page, pages }) {
  const filtered = state.items.q || state.items.status || state.items.location;
  $('#item-summary').textContent = `${total.toLocaleString('pt-BR')} ${total === 1 ? 'item' : 'itens'}${filtered ? ' no filtro' : ''}`;
  fill($('#items'), 
    h('thead', {}, h('tr', {}, h('th', {}, 'Item'), h('th', { class: 'num' }, 'Saldo'), h('th', { class: 'gauge-col' }, h('span', { class: 'visually-hidden' }, 'Saldo, mínimo e máximo')), h('th', { class: 'num' }, 'Custo médio'), h('th', { class: 'num' }, 'Valor'), h('th', {}, 'Situação'))),
    h(
      'tbody',
      {},
      items.map((i) =>
        h(
          'tr',
          { class: i.active ? '' : 'is-inactive', dataset: { id: i.id } },
          h(
            'td',
            { class: 'bin' },
            h('button', { type: 'button', class: 'bin__name', onclick: () => openItem(i.id) }, i.name),
            h('span', { class: 'bin__meta' }, h('span', { class: 'mono' }, i.sku), i.location ? h('span', { class: 'loc' }, i.location) : '', i.catalogMissing ? h('span', { class: 'flag' }, 'fora do catálogo') : '', i.active ? '' : h('span', { class: 'flag' }, 'inativo')),
          ),
          h('td', { class: 'num qty' }, h('b', {}, formatQuantity(i.balance, i.unit)), h('small', {}, ` ${i.unit}`)),
          h('td', { class: 'gauge-col' }, gauge(i)),
          h('td', { class: 'num mono' }, i.balance ? formatMoney(i.averageCost) : '—'),
          h('td', { class: 'num mono' }, formatMoney(i.value)),
          h('td', {}, statusChip(i.status)),
        ),
      ),
      items.length ? '' : h('tr', {}, h('td', { colspan: '6', class: 'empty' }, total === 0 && !filtered ? (state.health?.catalog.configured ? 'Nenhum item ainda. Sincronize o catálogo de produtos ou lance uma entrada pelo SKU.' : 'Nenhum item ainda. Lance uma entrada para cadastrar.') : 'Nenhum item com esses filtros.')),
    ),
  );
  pager($('#item-pager'), page, pages, (p) => ((state.items.page = p), loadItems().catch(fail)));
}

function pager(nav, page, pages, go) {
  fill(nav, pages > 1 ? [h('button', { type: 'button', class: 'btn btn--small', disabled: page <= 1, onclick: () => go(page - 1) }, '← Anterior'), h('span', {}, `Página ${page} de ${pages}`), h('button', { type: 'button', class: 'btn btn--small', disabled: page >= pages, onclick: () => go(page + 1) }, 'Próxima →')] : '');
}

function renderAlerts(alerts) {
  const box = $('#alerts');
  box.hidden = alerts.length === 0;
  if (!alerts.length) return;
  fill(box, 
    h('h2', {}, `Repor estoque · ${alerts.length} ${alerts.length === 1 ? 'item' : 'itens'}`),
    h(
      'ul',
      {},
      alerts.slice(0, 8).map((a) =>
        h(
          'li',
          { class: `alert alert--${a.status}` },
          h('span', { class: 'alert__name' }, a.name),
          h('span', { class: 'alert__qty mono' }, `${withUnit(a.balance, a.unit)} de mín. ${formatQuantity(a.minStock, a.unit)}`),
          a.suggestedOrder ? h('button', { type: 'button', class: 'link', onclick: () => movementDialog('in', { item: a, quantity: a.suggestedOrder }) }, `comprar ${withUnit(a.suggestedOrder, a.unit)}`) : '',
        ),
      ),
    ),
    alerts.length > 8 ? h('button', { type: 'button', class: 'link', onclick: () => setStatusFilter('low') }, `ver todos os ${alerts.length}`) : '',
  );
}

function setStatusFilter(status) {
  state.items.status = status;
  state.items.page = 1;
  for (const c of $$('#status-filter .chip')) c.classList.toggle('is-active', c.dataset.status === status);
  loadItems().catch(fail);
}
$('#status-filter').addEventListener('click', (e) => {
  const c = e.target.closest('[data-status]');
  if (c) setStatusFilter(c.dataset.status);
});
$('#location-filter').addEventListener('change', (e) => {
  state.items.location = e.target.value;
  state.items.page = 1;
  loadItems().catch(fail);
});
$('#item-sort').addEventListener('change', (e) => {
  state.items.sort = e.target.value;
  loadItems().catch(fail);
});
let searchTimer;
$('#item-search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.items.q = e.target.value.trim();
    state.items.page = 1;
    loadItems().catch(fail);
  }, 220);
});

// ------------------------------------------------------------------ ficha do item (gaveta)

async function openItem(id) {
  try {
    const [item, kardex] = await Promise.all([get(`/api/items/${id}`), get(`/api/items/${id}/movements?pageSize=60`)]);
    renderDrawer(item, kardex);
  } catch (error) {
    fail(error);
  }
}
const closeDrawer = () => ($('#drawer').hidden = true);

/** Saldo ao longo do tempo (degraus), com a linha do mínimo. */
function balanceChart(item, movements) {
  const points = [...movements].reverse();
  if (points.length < 2) return '';
  const W = 340;
  const H = 96;
  const pad = 6;
  const t0 = Date.parse(points[0].at);
  const t1 = Math.max(Date.parse(points.at(-1).at), t0 + 1);
  const top = Math.max(...points.map((p) => p.balanceAfter), item.minStock, 1) * 1.1;
  const x = (iso) => pad + ((Date.parse(iso) - t0) / (t1 - t0)) * (W - pad * 2);
  const y = (v) => H - pad - (v / top) * (H - pad * 2);
  let d = `M${x(points[0].at)},${y(points[0].balanceAfter)}`;
  for (const p of points.slice(1)) d += ` H${x(p.at)} V${y(p.balanceAfter)}`;
  const chart = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': `Saldo nos últimos ${points.length} movimentos: de ${withUnit(points[0].balanceAfter, item.unit)} a ${withUnit(points.at(-1).balanceAfter, item.unit)}` });
  if (item.minStock) {
    chart.append(svg('line', { x1: pad, x2: W - pad, y1: y(item.minStock), y2: y(item.minStock), class: 'chart__min' }));
    const label = svg('text', { x: W - pad, y: y(item.minStock) - 4, class: 'chart__label', 'text-anchor': 'end' });
    label.textContent = 'mínimo';
    chart.append(label);
  }
  chart.append(svg('path', { d, class: 'chart__line' }));
  for (const p of points) {
    const dot = svg('circle', { cx: x(p.at), cy: y(p.balanceAfter), r: points.length > 24 ? 2.2 : 4, class: 'chart__dot' });
    const title = svg('title');
    title.textContent = `${dateTime(p.at)} · ${KIND[p.kind]} ${signed(p.quantity, item.unit)} → ${withUnit(p.balanceAfter, item.unit)}`;
    dot.append(title);
    chart.append(dot);
  }
  return h('figure', { class: 'chart-box' }, h('figcaption', {}, 'Saldo no tempo'), chart);
}

function renderDrawer(item, kardex) {
  const local = item.source === 'local';
  const qtyValue = (milli) => (milli === null || milli === undefined || milli === 0 ? '' : formatQuantity(milli, item.unit).replace(/\./g, ''));
  const field = (name, label, input) => h('label', { class: 'field' }, h('span', {}, label), input, h('small', { class: 'error', dataset: { error: name } }));
  const settings = h(
    'form',
    { class: 'form settings', id: 'item-form' },
    h('h3', {}, 'Parâmetros'),
    local ? field('name', 'Nome', h('input', { name: 'name', value: item.name, maxlength: '120' })) : '',
    h('div', { class: 'grid3' }, field('minStock', `Mínimo (${item.unit})`, h('input', { name: 'minStock', value: qtyValue(item.minStock), inputmode: 'decimal', placeholder: '0' })), field('maxStock', `Máximo (${item.unit})`, h('input', { name: 'maxStock', value: qtyValue(item.maxStock), inputmode: 'decimal', placeholder: 'sem máximo' })), field('location', 'Local', h('input', { name: 'location', value: item.location, maxlength: '40', placeholder: 'ex.: Corredor 2' }))),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'active', checked: item.active }), ' Ativo (pode movimentar)'),
    local ? '' : h('p', { class: 'muted small' }, 'Nome, unidade e código de barras vêm do catálogo de produtos.'),
    h('div', { class: 'row' }, h('button', { type: 'submit', class: 'btn btn--small' }, 'Salvar parâmetros')),
  );
  settings.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget.elements;
    const body = { minStock: f.namedItem('minStock').value.trim() || 0, maxStock: f.namedItem('maxStock').value.trim() || null, location: f.namedItem('location').value, active: f.namedItem('active').checked };
    if (local) body.name = f.namedItem('name').value;
    for (const el of $$('[data-error]', settings)) el.textContent = '';
    try {
      await request(`/api/items/${item.id}`, { method: 'PATCH', body });
      toast('Parâmetros salvos.');
      await Promise.all([refresh(), openItem(item.id)]);
    } catch (error) {
      if (error instanceof ApiError && error.details) for (const [k, v] of Object.entries(error.details)) $(`[data-error="${k}"]`, settings) && ($(`[data-error="${k}"]`, settings).textContent = v);
      else fail(error);
    }
  });

  const drawer = $('#drawer');
  drawer.hidden = false;
  fill(drawer, 
    h('header', { class: 'drawer__head' }, h('div', {}, h('p', { class: 'kicker mono' }, `${item.sku} · ${local ? 'item local' : 'do catálogo'}${item.barcode ? ` · ${item.barcode}` : ''}`), h('h2', { id: 'drawer-title' }, item.name)), h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Fechar', onclick: closeDrawer }, '×')),
    h(
      'section',
      { class: 'tag-card' },
      h('div', { class: 'tag-card__balance' }, h('span', { class: 'big mono', id: 'drawer-balance' }, formatQuantity(item.balance, item.unit)), h('span', { class: 'unit' }, item.unit), statusChip(item.status)),
      gauge(item, { big: true }),
      h('dl', { class: 'facts' }, h('div', {}, h('dt', {}, 'Custo médio'), h('dd', { class: 'mono' }, formatMoney(item.averageCost))), h('div', {}, h('dt', {}, 'Valor em estoque'), h('dd', { class: 'mono' }, formatMoney(item.value))), h('div', {}, h('dt', {}, 'Mín. / máx.'), h('dd', { class: 'mono' }, `${formatQuantity(item.minStock, item.unit)} / ${item.maxStock ? formatQuantity(item.maxStock, item.unit) : '—'}`))),
      h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn btn--in', disabled: !item.active, onclick: () => movementDialog('in', { item }) }, '+ Entrada'), h('button', { type: 'button', class: 'btn btn--out', disabled: !item.active || item.balance === 0, onclick: () => movementDialog('out', { item }) }, '− Saída')),
    ),
    balanceChart(item, kardex.items),
    h(
      'section',
      { class: 'kardex' },
      h('h3', {}, `Ficha do item · ${kardex.total} ${kardex.total === 1 ? 'movimento' : 'movimentos'}`),
      kardex.items.length
        ? h(
            'ol',
            {},
            kardex.items.map((m) =>
              h(
                'li',
                { class: `k k--${m.kind}${m.reversedBy ? ' is-reversed' : ''}` },
                h('span', { class: 'k__when' }, dateTime(m.at)),
                h('span', { class: 'k__what' }, h('b', {}, KIND[m.kind]), ` · ${reasonLabel(m)}`, m.document ? ` · ${m.document}` : '', m.reversedBy ? h('em', {}, ' (estornado)') : ''),
                h('span', { class: 'k__qty mono' }, signed(m.quantity, item.unit)),
                h('span', { class: 'k__bal mono' }, formatQuantity(m.balanceAfter, item.unit)),
              ),
            ),
          )
        : h('p', { class: 'muted' }, 'Nenhum movimento ainda.'),
      kardex.total > kardex.items.length ? h('a', { class: 'link', href: '#movimentos', onclick: () => ((state.movs.q = item.sku), ($('#mov-search').value = item.sku), closeDrawer()) }, 'ver todos em Movimentos') : '',
    ),
    settings,
  );
}

// ------------------------------------------------------------------ lançar entrada ou saída

/**
 * @param {'in'|'out'} type
 * @param {{ item?: object, quantity?: number }} [preset]
 */
function movementDialog(type, preset = {}) {
  const idempotencyKey = uuid(); // um lançamento = uma chave: clique duplo ou rede instável não lançam duas vezes
  let item = preset.item ?? null;
  let kind = type;
  const search = h('input', { id: 'mov-item', type: 'search', placeholder: 'SKU, nome ou código de barras', autocomplete: 'off', role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'mov-suggestions', 'aria-label': 'Item' });
  const suggestions = h('ul', { class: 'suggest', id: 'mov-suggestions', role: 'listbox', hidden: true });
  const chosen = h('div', { class: 'chosen', id: 'mov-chosen' });
  const quantity = h('input', { id: 'mov-quantity', name: 'quantity', inputmode: 'decimal', autocomplete: 'off', 'aria-label': 'Quantidade' });
  const unit = h('span', { class: 'unit' });
  const reason = h('select', { id: 'mov-reason', 'aria-label': 'Motivo' });
  const cost = h('input', { id: 'mov-cost', inputmode: 'decimal', placeholder: '0,00', autocomplete: 'off', 'aria-label': 'Custo unitário' });
  const costHint = h('small', { class: 'hint', id: 'mov-cost-hint' });
  const doc = h('input', { id: 'mov-document', maxlength: '60', placeholder: 'NF, pedido…', 'aria-label': 'Documento' });
  const note = h('input', { id: 'mov-note', maxlength: '200', 'aria-label': 'Observação' });
  const preview = h('p', { class: 'preview', id: 'mov-preview', 'aria-live': 'polite' });
  const err = (name) => h('small', { class: 'error', dataset: { error: name } });
  const submit = h('button', { type: 'submit', class: 'btn', id: 'mov-submit' });
  const toggle = h(
    'div',
    { class: 'segmented', role: 'radiogroup', 'aria-label': 'Tipo' },
    ['in', 'out'].map((k) => h('button', { type: 'button', role: 'radio', class: `seg seg--${k}`, dataset: { kind: k }, onclick: () => setKind(k) }, k === 'in' ? 'Entrada' : 'Saída')),
  );
  const costRow = h('label', { class: 'field', id: 'cost-row' }, h('span', {}, 'Custo unitário (R$)'), cost, costHint, err('unitCost'));

  const form = h(
    'form',
    { class: 'form movement-form', id: 'movement-form', novalidate: true },
    h('h2', {}, 'Lançar movimento'),
    toggle,
    h('div', { class: 'field picker' }, h('span', {}, 'Item'), search, suggestions, chosen, err('item')),
    h('div', { class: 'grid2' }, h('label', { class: 'field' }, h('span', {}, 'Quantidade'), h('div', { class: 'with-unit' }, quantity, unit), err('quantity')), h('label', { class: 'field' }, h('span', {}, 'Motivo'), reason, err('reason'))),
    costRow,
    h('div', { class: 'grid2' }, h('label', { class: 'field' }, h('span', {}, 'Documento'), doc), h('label', { class: 'field' }, h('span', {}, 'Observação'), note)),
    preview,
    h('p', { class: 'error form-error', id: 'mov-error', role: 'alert' }),
    h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn btn--ghost', onclick: closeDialog }, 'Cancelar'), submit),
  );

  function setKind(k) {
    kind = k;
    for (const b of $$('.seg', toggle)) b.setAttribute('aria-checked', String(b.dataset.kind === k));
    fill(reason, Object.entries(state.reasons[k]).map(([value, label]) => h('option', { value }, label)));
    costRow.hidden = k !== 'in';
    submit.className = `btn btn--${k}`;
    form.dataset.kind = k;
    update();
  }

  function choose(next) {
    item = next;
    suggestions.hidden = true;
    search.setAttribute('aria-expanded', 'false');
    search.hidden = Boolean(item);
    fill(chosen, 
      item
        ? [
            h('span', { class: 'chosen__name' }, item.name ?? item.sku),
            h('span', { class: 'mono' }, item.sku),
            item.id ? h('span', { class: 'mono' }, `saldo ${withUnit(item.balance, item.unit)}`) : h('span', { class: 'flag' }, 'novo, vem do catálogo'),
            h('button', { type: 'button', class: 'link', onclick: () => (choose(null), search.focus()) }, 'trocar'),
          ]
        : '',
    );
    unit.textContent = item?.unit ?? '';
    update();
  }

  let ticket = 0;
  let timer;
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const q = search.value.trim();
      const mine = ++ticket;
      if (!q) return void (suggestions.hidden = true);
      try {
        const data = await get(`/api/items?q=${encodeURIComponent(q)}&pageSize=8&active=true`);
        if (mine !== ticket) return;
        const sku = q.toUpperCase().replace(/\s+/g, '-');
        // Sem resultado aqui: oferece buscar o SKU no catálogo de produtos (o item é criado na hora).
        const fromCatalog = !data.items.length && state.health?.catalog.configured && /^[A-Z0-9][A-Z0-9._-]{1,31}$/.test(sku);
        fill(suggestions, 
          data.items.map((i) => h('li', { role: 'option' }, h('button', { type: 'button', onclick: () => choose(i) }, h('b', {}, i.name), h('span', { class: 'mono' }, ` ${i.sku} · ${withUnit(i.balance, i.unit)}`)))),
          fromCatalog ? h('li', { role: 'option' }, h('button', { type: 'button', class: 'from-catalog', onclick: () => choose({ sku, name: `SKU ${sku}`, unit: '' }) }, `Buscar o SKU ${sku} no catálogo de produtos`)) : '',
          data.items.length || fromCatalog ? '' : h('li', { class: 'muted' }, state.health?.catalog.configured ? 'Nenhum item. Digite o SKU exato para buscar no catálogo.' : 'Nenhum item.'),
        );
        suggestions.hidden = false;
        search.setAttribute('aria-expanded', 'true');
      } catch (error) {
        fail(error);
      }
    }, 180);
  });

  /** Prévia: saldo e custo médio depois do lançamento, calculados aqui com as mesmas regras do servidor. */
  function update() {
    submit.textContent = kind === 'in' ? 'Lançar entrada' : 'Lançar saída';
    for (const el of $$('[data-error]', form)) el.textContent = '';
    preview.textContent = '';
    preview.dataset.tone = '';
    if (!item?.id) {
      costHint.textContent = '';
      return;
    }
    costHint.textContent = item.balance ? `Custo médio atual: ${formatMoney(item.averageCost)}` : '';
    let qty;
    try {
      qty = quantity.value.trim() ? parseQuantity(quantity.value, item.unit) : null;
    } catch (error) {
      if (!(error instanceof QuantityError)) throw error;
      $('[data-error="quantity"]', form).textContent = error.message;
      return;
    }
    if (qty === null) return;
    if (kind === 'out') {
      const after = item.balance - qty;
      if (after < 0) {
        preview.textContent = `Saldo insuficiente: há ${withUnit(item.balance, item.unit)}.`;
        preview.dataset.tone = 'bad';
        return;
      }
      const status = stockStatus(after, item.minStock, item.maxStock);
      preview.textContent = `Saldo passa de ${withUnit(item.balance, item.unit)} para ${withUnit(after, item.unit)}.${status === 'low' || status === 'out' ? ` Fica ${STATUS[status].toLowerCase()}${item.minStock ? ` (mínimo ${formatQuantity(item.minStock, item.unit)})` : ''}.` : ''}`;
      preview.dataset.tone = status === 'low' || status === 'out' ? 'warn' : '';
      return;
    }
    let unitCost = null;
    const raw = cost.value.trim();
    if (raw) {
      try {
        unitCost = parseMoneyLoose(raw);
      } catch {
        $('[data-error="unitCost"]', form).textContent = 'Use um valor como 11,20.';
        return;
      }
    }
    const after = item.balance + qty;
    const value = item.value + valueOf(qty, unitCost ?? item.averageCost);
    preview.textContent = `Saldo passa de ${withUnit(item.balance, item.unit)} para ${withUnit(after, item.unit)}.${unitCost !== null ? ` Custo médio: ${formatMoney(item.averageCost)} → ${formatMoney(averageCost(after, value))}.` : ''}`;
  }
  for (const el of [quantity, cost, reason]) el.addEventListener('input', update);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!item) return void ($('[data-error="item"]', form).textContent = 'Escolha o item.');
    const body = { type: kind, quantity: quantity.value.trim(), reason: reason.value, document: doc.value, note: note.value, ...(item.id ? { itemId: item.id } : { sku: item.sku }) };
    if (kind === 'in' && cost.value.trim()) body.unitCost = cost.value.trim();
    submit.disabled = true;
    $('#mov-error').textContent = '';
    try {
      const r = (await request('/api/movements', { method: 'POST', body, headers: { 'Idempotency-Key': idempotencyKey } })).data;
      closeDialog();
      toast(`${KIND[r.movement.kind]} de ${withUnit(Math.abs(r.movement.quantity), r.item.unit)} lançada: ${r.item.name} fica com ${withUnit(r.item.balance, r.item.unit)}.`);
      await refresh();
      if (!$('#drawer').hidden) await openItem(r.item.id);
    } catch (error) {
      if (error instanceof ApiError && error.details && !error.details.balance) {
        for (const [k, v] of Object.entries(error.details)) {
          const slot = $(`[data-error="${k}"]`, form);
          if (slot) slot.textContent = v;
          else $('#mov-error').textContent = v;
        }
      } else $('#mov-error').textContent = errorText(error);
    } finally {
      submit.disabled = false;
    }
  });

  openDialog(form);
  setKind(type);
  if (item) choose(item);
  if (preset.quantity) {
    quantity.value = formatQuantity(preset.quantity, item.unit).replace(/\./g, '');
    update();
  }
  (item ? quantity : search).focus();
}

/** "11,20" | "R$ 1.234,5" | "11.2" → centavos (a validação definitiva é do servidor). */
function parseMoneyLoose(raw) {
  let s = raw.replace(/^R\$\s*/i, '').replace(/\s/g, '');
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(s) || /^\d+,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error('valor');
  return Math.round(Number(s) * 100);
}

$('#new-in').addEventListener('click', () => movementDialog('in'));
$('#new-out').addEventListener('click', () => movementDialog('out'));

// ------------------------------------------------------------------ movimentos

const movQuery = () => {
  const p = new URLSearchParams();
  const m = state.movs;
  if (m.q) p.set('q', m.q);
  if (m.kind) p.set('kind', m.kind);
  if (m.from) p.set('from', m.from);
  if (m.to) p.set('to', m.to);
  return p;
};

async function loadMovements() {
  const p = movQuery();
  p.set('page', String(state.movs.page));
  p.set('pageSize', String(PAGE));
  const data = await get(`/api/movements?${p}`);
  const exp = new URLSearchParams();
  if (state.movs.from) exp.set('from', state.movs.from);
  if (state.movs.to) exp.set('to', state.movs.to);
  $('#export-movements').href = `/api/export/movements.csv?${exp}`;
  $('#mov-summary').textContent = `${data.total.toLocaleString('pt-BR')} ${data.total === 1 ? 'movimento' : 'movimentos'}`;
  fill($('#movements'), 
    h('thead', {}, h('tr', {}, h('th', {}, 'Quando'), h('th', {}, 'Item'), h('th', {}, 'Movimento'), h('th', { class: 'num' }, 'Quantidade'), h('th', { class: 'num' }, 'Custo un.'), h('th', { class: 'num' }, 'Saldo depois'), h('th', {}, 'Documento'), h('th', {}, h('span', { class: 'visually-hidden' }, 'Ações')))),
    h(
      'tbody',
      {},
      data.items.map((m) =>
        h(
          'tr',
          { class: `mv mv--${m.kind}${m.reversedBy ? ' is-reversed' : ''}`, dataset: { id: m.id } },
          h('td', { class: 'mono nowrap' }, dateTime(m.at)),
          h('td', {}, h('button', { type: 'button', class: 'bin__name', onclick: () => openItem(m.itemId) }, m.name), h('span', { class: 'mono muted nowrap' }, ` ${m.sku}`)),
          h('td', {}, h('span', { class: `kind kind--${m.kind}` }, KIND[m.kind]), ` ${reasonLabel(m)}`),
          h('td', { class: `num mono qty-${m.quantity > 0 ? 'up' : 'down'}` }, `${signed(m.quantity, m.unit)} ${m.unit}`),
          h('td', { class: 'num mono' }, formatMoney(m.unitCost)),
          h('td', { class: 'num mono' }, formatQuantity(m.balanceAfter, m.unit)),
          h('td', { class: 'muted nowrap' }, m.document),
          h('td', { class: 'actions' }, m.reversedBy ? h('span', { class: 'muted small' }, `estornado (#${m.reversedBy})`) : m.kind === 'reversal' ? '' : h('button', { type: 'button', class: 'link link--danger', onclick: () => reverseDialog(m) }, 'estornar')),
        ),
      ),
      data.items.length ? '' : h('tr', {}, h('td', { colspan: '8', class: 'empty' }, 'Nenhum movimento.')),
    ),
  );
  pager($('#mov-pager'), data.page, data.pages, (pg) => ((state.movs.page = pg), loadMovements().catch(fail)));
}

function reverseDialog(m) {
  const note = h('input', { id: 'reverse-note', maxlength: '200', placeholder: 'Motivo do estorno (opcional)', 'aria-label': 'Motivo do estorno' });
  const error = h('p', { class: 'error', role: 'alert' });
  openDialog(
    h('h2', {}, `Estornar movimento #${m.id}?`),
    h('p', {}, `${KIND[m.kind]} de ${withUnit(Math.abs(m.quantity), m.unit)} de ${m.name}, em ${dateTime(m.at)}. O estorno lança o movimento oposto; o original continua no histórico.`),
    note,
    error,
    h(
      'div',
      { class: 'dialog__actions' },
      h('button', { type: 'button', class: 'btn btn--ghost', onclick: closeDialog }, 'Cancelar'),
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn--out',
          id: 'confirm-reverse',
          onclick: async () => {
            try {
              const r = (await request(`/api/movements/${m.id}/reverse`, { method: 'POST', body: { note: note.value } })).data;
              closeDialog();
              toast(`Movimento #${m.id} estornado. ${r.item.name}: ${withUnit(r.item.balance, r.item.unit)}.`);
              await refresh();
            } catch (err) {
              error.textContent = errorText(err);
            }
          },
        },
        'Estornar',
      ),
    ),
  );
  note.focus();
}

let movTimer;
$('#mov-search').addEventListener('input', (e) => {
  clearTimeout(movTimer);
  movTimer = setTimeout(() => {
    state.movs.q = e.target.value.trim();
    state.movs.page = 1;
    loadMovements().catch(fail);
  }, 220);
});
for (const [id, key] of [
  ['#mov-kind', 'kind'],
  ['#mov-from', 'from'],
  ['#mov-to', 'to'],
]) {
  $(id).addEventListener('change', (e) => {
    state.movs[key] = e.target.value;
    state.movs.page = 1;
    loadMovements().catch(fail);
  });
}
$('#mov-filters').addEventListener('submit', (e) => e.preventDefault());

// ------------------------------------------------------------------ giro

function setPeriod(days) {
  const to = new Date();
  const from = new Date(to.getTime() - (days - 1) * 86_400_000);
  state.report = { from: isoDay(from), to: isoDay(to) };
  $('#rep-from').value = state.report.from;
  $('#rep-to').value = state.report.to;
  for (const c of $$('#report-form [data-days]')) c.classList.toggle('is-active', Number(c.dataset.days) === days);
}

async function loadReport() {
  const r = await get(`/api/reports/turnover?from=${state.report.from}&to=${state.report.to}`);
  const tile = (label, value, note = '') => h('div', { class: 'tile' }, h('dt', {}, label), h('dd', {}, value), note ? h('small', {}, note) : '');
  fill($('#report-tiles'), 
    tile('Custo das saídas', formatMoney(r.totals.costOfGoods), `em ${Math.round(r.days)} dias`),
    tile('Estoque médio', formatMoney(r.totals.averageValue), 'valor, ponderado pelo tempo'),
    tile('Giro no período', r.totals.turnover === null ? '—' : `${num(r.totals.turnover)}×`, 'custo das saídas ÷ estoque médio'),
    tile('Itens parados', String(r.totals.idle), 'com saldo e sem saída'),
  );
  const maxTurn = Math.max(...r.items.map((i) => i.turnover ?? 0), 0.0001);
  fill($('#report'), 
    h('thead', {}, h('tr', {}, h('th', {}, 'Item'), h('th', { class: 'num' }, 'Consumo'), h('th', { class: 'num' }, 'Saldo médio'), h('th', {}, 'Giro'), h('th', { class: 'num' }, 'Cobertura'), h('th', { class: 'num' }, 'Saldo final'))),
    h(
      'tbody',
      {},
      r.items.map((i) =>
        h(
          'tr',
          { class: i.idle ? 'is-idle' : '' },
          h('td', {}, h('button', { type: 'button', class: 'bin__name', onclick: () => openItem(i.itemId) }, i.name), h('span', { class: 'mono muted' }, ` ${i.sku}`), i.idle ? h('span', { class: 'flag' }, 'parado') : ''),
          h('td', { class: 'num mono' }, withUnit(i.consumption, i.unit)),
          h('td', { class: 'num mono' }, withUnit(i.averageStock, i.unit)),
          h('td', { class: 'turn' }, h('span', { class: 'turn__bar', style: `width:${(((i.turnover ?? 0) / maxTurn) * 100).toFixed(1)}%` }), h('span', { class: 'mono' }, i.turnover === null ? '—' : `${num(i.turnover)}×`)),
          h('td', { class: 'num mono' }, i.coverageDays === null ? '—' : `${Math.round(i.coverageDays)} ${Math.round(i.coverageDays) === 1 ? 'dia' : 'dias'}`),
          h('td', { class: 'num mono' }, withUnit(i.closing, i.unit)),
        ),
      ),
      r.items.length ? '' : h('tr', {}, h('td', { colspan: '6', class: 'empty' }, 'Sem movimentos no período.')),
    ),
  );
}

$('#report-form').addEventListener('click', (e) => {
  const c = e.target.closest('[data-days]');
  if (!c) return;
  setPeriod(Number(c.dataset.days));
  loadReport().catch(fail);
});
$('#report-form').addEventListener('submit', (e) => {
  e.preventDefault();
  state.report = { from: $('#rep-from').value, to: $('#rep-to').value };
  for (const c of $$('#report-form [data-days]')) c.classList.remove('is-active');
  loadReport().catch(fail);
});

// ------------------------------------------------------------------ contagem física

$('#open-count').addEventListener('click', async () => {
  let items = [];
  let lastCsv = null;
  const locations = (await get('/api/items?pageSize=1').catch(() => ({ locations: [] }))).locations;
  const loc = h('select', { id: 'count-location', 'aria-label': 'Local' }, h('option', { value: '' }, 'Todos os locais'), locations.map((l) => h('option', { value: l.name }, l.name)));
  const sheetLink = h('a', { class: 'link', id: 'count-sheet', href: '/api/export/count-sheet.csv', download: true }, 'baixar folha (planilha)');
  const file = h('input', { type: 'file', id: 'count-file', accept: '.csv,text/csv', 'aria-label': 'Folha preenchida' });
  const table = h('div', { class: 'count-table', id: 'count-table' });
  const result = h('div', { class: 'count-result', id: 'count-result', 'aria-live': 'polite' });
  const noteInput = h('input', { id: 'count-note', maxlength: '200', placeholder: 'ex.: inventário de dezembro', 'aria-label': 'Observação da contagem' });
  const apply = h('button', { type: 'button', class: 'btn btn--in', id: 'count-apply', disabled: true }, 'Aplicar contagem');
  const previewBtn = h('button', { type: 'button', class: 'btn btn--ghost', id: 'count-preview' }, 'Ver diferenças');

  const lines = () =>
    $$('input[data-sku]', table)
      .filter((i) => i.value.trim() !== '')
      .map((i) => ({ sku: i.dataset.sku, counted: i.value.trim() }));

  async function loadList() {
    const p = new URLSearchParams({ pageSize: '200', sort: 'name', active: 'true' });
    if (loc.value) p.set('location', loc.value);
    items = (await get(`/api/items?${p}`)).items;
    sheetLink.href = `/api/export/count-sheet.csv${loc.value ? `?location=${encodeURIComponent(loc.value)}` : ''}`;
    fill(table, 
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Item'), h('th', {}, 'Local'), h('th', { class: 'num' }, 'No sistema'), h('th', { class: 'num' }, 'Contado'))),
        h('tbody', {}, items.map((i) => h('tr', {}, h('td', {}, i.name, h('span', { class: 'mono muted' }, ` ${i.sku}`)), h('td', { class: 'muted' }, i.location), h('td', { class: 'num mono' }, withUnit(i.balance, i.unit)), h('td', { class: 'num' }, h('input', { class: 'count-input', inputmode: 'decimal', dataset: { sku: i.sku }, 'aria-label': `Contado de ${i.name}` }))))),
      ),
    );
    fill(result, );
    apply.disabled = true;
    lastCsv = null;
  }

  function showReport(r) {
    const changed = r.lines.filter((l) => l.diff !== 0);
    fill(result, 
      h('p', {}, `${r.lines.length} contado(s): ${r.adjusted} com diferença, ${r.unchanged} conferem${r.skipped ? `, ${r.skipped} linha(s) sem contagem ignoradas` : ''}. Efeito no valor do estoque: ${formatMoney(r.valueDelta)}.`),
      changed.length ? h('table', { class: 'diff' }, h('tbody', {}, changed.map((l) => h('tr', {}, h('td', {}, l.name), h('td', { class: 'num mono' }, `${formatQuantity(l.before, l.unit)} → ${formatQuantity(l.counted, l.unit)}`), h('td', { class: `num mono qty-${l.diff > 0 ? 'up' : 'down'}` }, `${signed(l.diff, l.unit)} ${l.unit}`), h('td', { class: 'num mono' }, formatMoney(l.valueDelta)))))) : '',
    );
    apply.disabled = r.adjusted === 0;
    apply.textContent = r.adjusted ? `Aplicar ${r.adjusted} ajuste(s)` : 'Nada a ajustar';
  }
  const showError = (error) => {
    const details = error instanceof ApiError ? error.details?.lines : null;
    fill(result, h('p', { class: 'error' }, errorText(error)), details ? h('ul', { class: 'error-list' }, details.map((d) => h('li', {}, d.line ? `linha ${d.line}: ${d.message}` : d.message))) : '');
    apply.disabled = true;
  };

  async function send(dryRun) {
    if (lastCsv !== null) return (await request(`/api/counts?dryRun=${dryRun}&note=${encodeURIComponent(noteInput.value || 'Contagem por planilha')}`, { method: 'POST', body: lastCsv, type: 'text/csv' })).data;
    const l = lines();
    if (!l.length) throw new ApiError(422, 'empty', 'Preencha a quantidade contada de pelo menos um item.');
    return (await request('/api/counts', { method: 'POST', body: { lines: l, note: noteInput.value, dryRun } })).data;
  }

  previewBtn.addEventListener('click', async () => {
    lastCsv = null;
    try {
      showReport(await send(true));
    } catch (error) {
      showError(error);
    }
  });
  table.addEventListener('input', () => ((apply.disabled = true), (lastCsv = null)));
  file.addEventListener('change', async () => {
    if (!file.files[0]) return;
    const { readFileText } = await import('./lib/files.js');
    lastCsv = await readFileText(file.files[0]);
    try {
      showReport(await send(true));
    } catch (error) {
      showError(error);
    }
  });
  apply.addEventListener('click', async () => {
    apply.disabled = true;
    try {
      const r = await send(false);
      closeDialog();
      toast(`Contagem aplicada: ${r.adjusted} ajuste(s), ${formatMoney(r.valueDelta)} no valor do estoque.`);
      await refresh();
    } catch (error) {
      showError(error);
    }
  });
  loc.addEventListener('change', () => loadList().catch(fail));

  openDialog(
    h('h2', {}, 'Contagem física'),
    h('p', { class: 'muted' }, 'Digite o que foi contado (deixe em branco o que não contou). A diferença para o sistema vira um ajuste, valorizado pelo custo médio. Ou baixe a folha, preencha a coluna "Contado" no Excel e envie de volta.'),
    h('div', { class: 'row wrap' }, loc, sheetLink, h('label', { class: 'file' }, 'enviar folha preenchida ', file)),
    table,
    h('label', { class: 'field' }, h('span', {}, 'Observação'), noteInput),
    result,
    h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn btn--ghost', onclick: closeDialog }, 'Cancelar'), previewBtn, apply),
  ).classList.add('dialog--wide');
  $('#dialog').addEventListener('close', () => $('#dialog').classList.remove('dialog--wide'), { once: true });
  await loadList().catch(fail);
});

// ------------------------------------------------------------------ sincronizar com o catálogo

$('#sync').addEventListener('click', async () => {
  const button = $('#sync');
  button.disabled = true;
  button.textContent = 'Sincronizando…';
  try {
    const r = (await request('/api/sync', { method: 'POST' })).data;
    await refresh();
    const parts = [`${r.products} produto(s) no catálogo`, `${r.created} novo(s)`, `${r.updated} atualizado(s)`, `${r.unchanged} sem mudança`];
    if (r.linked) parts.push(`${r.linked} item(ns) local(is) ligado(s)`);
    if (r.missing) parts.push(`${r.missing} fora do catálogo`);
    if (r.conflicts.length) {
      openDialog(h('h2', {}, 'Catálogo sincronizado, com avisos'), h('p', {}, `${parts.join(', ')}.`), h('ul', { class: 'error-list' }, r.conflicts.map((c) => h('li', {}, h('span', { class: 'mono' }, c.sku), ` ${c.message}`))), h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn', onclick: closeDialog }, 'Ok')));
    } else toast(`Catálogo sincronizado: ${parts.join(', ')}.`);
  } catch (error) {
    fail(error);
  } finally {
    button.disabled = false;
    button.textContent = 'Sincronizar catálogo';
  }
});

// ------------------------------------------------------------------ navegação

function showTab() {
  const tab = ['estoque', 'movimentos', 'giro'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'estoque';
  state.tab = tab;
  for (const v of $$('.view')) v.hidden = v.id !== `view-${tab}`;
  for (const a of $$('.tabs [data-tab]')) a.setAttribute('aria-current', a.dataset.tab === tab ? 'page' : 'false');
  return loadTab();
}
function loadTab() {
  if (state.tab === 'movimentos') return loadMovements();
  if (state.tab === 'giro') return loadReport();
  return loadItems();
}
const refresh = () => Promise.all([loadHealth(), loadTab()]).catch(fail);
window.addEventListener('hashchange', () => showTab().catch(fail));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#drawer').hidden && !$('#dialog').open && !$('#key-dialog').open) closeDrawer();
});

async function init() {
  setPeriod(30);
  try {
    state.reasons = await get('/api/reasons');
    await loadHealth();
    await showTab();
  } catch (error) {
    fail(error);
  }
  document.body.dataset.state = 'ready';
}
init();

