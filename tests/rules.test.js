import { describe, expect, it } from 'vitest';
import { ValidationError, validateItem } from '../server/shared/item.js';
import { QuantityError, averageCost, formatQuantity, parseQuantity, reorderSuggestion, stockStatus, timeWeightedAverage, valueOf } from '../server/shared/quantity.js';
import { countSheetCsv, parseCountSheet } from '../server/stock-csv.js';

const fields = (fn) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ValidationError) return error.fields;
    throw error;
  }
  return null;
};

describe('quantidades em milésimos', () => {
  it('lê números brasileiros e respeita a unidade', () => {
    expect(parseQuantity('12', 'un')).toBe(12_000);
    expect(parseQuantity('1,5', 'kg')).toBe(1500);
    expect(parseQuantity('1.250,75', 'kg')).toBe(1_250_750);
    expect(parseQuantity('0,125', 'l')).toBe(125);
    expect(parseQuantity(2.5, 'm')).toBe(2500);
    expect(parseQuantity('0', 'un', { allowZero: true })).toBe(0);
    expect(() => parseQuantity('1,5', 'un')).toThrow('só números inteiros');
    expect(() => parseQuantity('0,0001', 'kg')).toThrow('3 casas');
    expect(() => parseQuantity('0', 'un')).toThrow('maior que zero');
    expect(() => parseQuantity('-3', 'un')).toThrow('positivo');
    expect(() => parseQuantity('dez', 'un')).toThrow(QuantityError);
    expect(() => parseQuantity('', 'un')).toThrow('Informe');
  });

  it('formata, avalia e calcula custo médio sem erro de ponto flutuante', () => {
    expect(formatQuantity(1500, 'kg')).toBe('1,5');
    expect(formatQuantity(12_000, 'un')).toBe('12');
    expect(formatQuantity(1_234_000, 'un')).toBe('1.234');
    expect(valueOf(1500, 640)).toBe(960); // 1,5 kg a R$ 6,40
    expect(averageCost(60_000, 69_800)).toBe(1163); // 60 un valendo R$ 698,00
    expect(averageCost(0, 0)).toBe(0);
  });

  it('situação e sugestão de compra', () => {
    expect(stockStatus(0, 10_000)).toBe('out');
    expect(stockStatus(10_000, 10_000)).toBe('low');
    expect(stockStatus(11_000, 10_000, 60_000)).toBe('ok');
    expect(stockStatus(61_000, 10_000, 60_000)).toBe('over');
    expect(stockStatus(5000, 0)).toBe('ok');
    expect(reorderSuggestion(4000, 10_000, 60_000, 'un')).toBe(56_000);
    expect(reorderSuggestion(4500, 10_000, null, 'un')).toBe(16_000); // sem máximo: o dobro do mínimo, arredondado para cima
    expect(reorderSuggestion(1250, 5000, null, 'kg')).toBe(8750);
  });

  it('saldo médio ponderado pelo tempo', () => {
    // 10 dias: 0 un nos 5 primeiros, 20 un nos 5 últimos → média 10
    expect(timeWeightedAverage(0, [{ at: 5, balanceAfter: 20 }], 0, 10)).toBe(10);
    // começa com 30, cai para 10 no dia 2 de 4 → (30*2 + 10*2) / 4
    expect(timeWeightedAverage(30, [{ at: 2, balanceAfter: 10 }], 0, 4)).toBe(20);
    expect(timeWeightedAverage(7, [], 0, 10)).toBe(7);
  });
});

describe('cadastro do item', () => {
  it('normaliza e valida', () => {
    expect(validateItem({ sku: ' cafe 500 ', name: '  Café   500 g ', minStock: '10', maxStock: '60', location: 'Corredor 2' })).toEqual({ sku: 'CAFE-500', name: 'Café 500 g', unit: 'un', minStock: 10_000, maxStock: 60_000, location: 'Corredor 2' });
    expect(validateItem({ sku: 'ARROZ', name: 'Arroz', unit: 'kg', minStock: '2,5', maxStock: 0 })).toMatchObject({ minStock: 2500, maxStock: null });
    const f = fields(() => validateItem({ sku: 'x', name: 'A', unit: 'caixote' }));
    expect(Object.keys(f).sort()).toEqual(['name', 'sku', 'unit']);
    expect(fields(() => validateItem({ sku: 'AB', name: 'Item', minStock: '1,5' }))).toEqual({ minStock: 'unidade: só números inteiros.' });
    expect(fields(() => validateItem({ sku: 'AB', name: 'Item', minStock: '10', maxStock: '5' }))).toEqual({ maxStock: 'O máximo precisa ser maior que o mínimo.' });
    expect(fields(() => validateItem({ sku: 'AB', name: 'Item', preco: 1 }))).toEqual({ body: 'Campos desconhecidos: preco.' });
    // alteração parcial confere com o atual
    expect(fields(() => validateItem({ maxStock: '5' }, { partial: true, current: { unit: 'un', minStock: 10_000, maxStock: null } }))).toEqual({ maxStock: 'O máximo precisa ser maior que o mínimo.' });
  });
});

describe('folha de contagem', () => {
  it('exporta e lê de volta só o que foi contado', () => {
    const csv = countSheetCsv([
      { sku: 'CAFE-500', name: 'Café; 500 g', location: 'A1', unit: 'un', balance: 12_000 },
      { sku: 'ARROZ', name: 'Arroz', location: '', unit: 'kg', balance: 1_234_500 },
    ]);
    expect(csv.startsWith('﻿SKU;Item;Local;Unidade;Saldo no sistema;Contado\r\n')).toBe(true);
    expect(csv).toContain('CAFE-500;"Café; 500 g";A1;un;12;');
    expect(csv).toContain('ARROZ;Arroz;;kg;1234,5;');
    const filled = csv.replace('CAFE-500;"Café; 500 g";A1;un;12;', 'CAFE-500;"Café; 500 g";A1;un;12;11');
    expect(parseCountSheet(filled)).toEqual({ lines: [{ sku: 'CAFE-500', counted: '11', line: 2 }], skipped: 1 });
    expect(parseCountSheet('Produto;Qtd\nA;1').error).toMatch(/SKU e Contado/);
  });
});
