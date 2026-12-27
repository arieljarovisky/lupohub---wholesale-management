import assert from 'assert';
import {
  articleOfSku, buildCatalogCostIndex, catalogFobUsd, cogsWithEstimate, importCostPercent, ivaToPay, matchPaymentFees,
  medianRatio, packMultiplier,
} from '../utils/catalogCostMath';

const idx = buildCatalogCostIndex([
  { code: '00523-003', fobUsd: 1.9635 },
  { code: '00523-088', fobUsd: 3.7391 },
  { code: '18471-002', fobUsd: 3.1279 },
  { code: '05694-001', fobUsd: 4.2853 },
  { code: '01275-011', fobUsd: 1.1087 },
  { code: '03223-089', fobUsd: 2.4227 },
  { code: '17750-001', fobUsd: null },
]);
assert.equal(catalogFobUsd(idx, '0052302'), 1.9635); // variante vecina, nunca el pack
assert.equal(catalogFobUsd(idx, '0052388-150-NEGRO_-_GRIS_970'), 3.7391);
assert.equal(catalogFobUsd(idx, '1847102150280-X3'), 3.1279);
assert.equal(catalogFobUsd(idx, '0569401140654'), 4.2853);
assert.equal(catalogFobUsd(idx, '127501160999'), 1.1087); // sin el cero de adelante
assert.equal(catalogFobUsd(idx, '322389160906'), 2.4227);
assert.equal(catalogFobUsd(idx, '1775001'), null);
assert.equal(catalogFobUsd(idx, 'CE2255150614'), null);
assert.equal(catalogFobUsd(idx, ''), null);
assert.deepEqual(articleOfSku('00569301'), { model: '05693', variant: '01' });

assert.equal(packMultiplier(3, '1847102150280-X3'), 3);
assert.equal(packMultiplier(3, '0322389160906'), 1);
assert.equal(packMultiplier(2, '0052388'), 1);
assert.equal(packMultiplier(null, '0052388'), 1);

assert.equal(importCostPercent(undefined), 15);
assert.equal(importCostPercent(''), 15);
assert.equal(importCostPercent('0'), 0);
assert.equal(importCostPercent('18'), 18);

assert.equal(medianRatio([{ current: 12, old: 10 }, { current: 13, old: 10 }, { current: 99, old: 10 }]), 1.3);
assert.equal(medianRatio([]), 1);
assert.equal(cogsWithEstimate(20, 80, 100), 25);
assert.equal(cogsWithEstimate(0, 0, 100), 0);
assert.equal(ivaToPay(121, 0), 21);
assert.equal(ivaToPay(242, 121), 21);
assert.equal(ivaToPay(0, 50), 0);

const d = '2026-12-10T10:00:00Z';
const pay = [
  { grossAmount: 100, feeAmount: 10, dateTime: d },
  { grossAmount: 200, feeAmount: 40, dateTime: '2026-11-01T10:00:00Z' },
];
assert.deepEqual(
  matchPaymentFees([{ total: 100, createdAt: d }, { total: 100, createdAt: d }, { total: 200, createdAt: d }], pay),
  { fees: 40, matched: 1, estimated: 2 }
);
assert.equal(matchPaymentFees([{ total: 5, createdAt: d }], pay), null);
console.log('catalogCost OK');
