import assert from 'assert';
import {
  clampSpendRange,
  convertDailySpendToArs,
  isMetaAdsFixedExpense,
  todayInArgentina,
} from '../utils/metaAdsSpendMath';

assert.equal(isMetaAdsFixedExpense('marketing', 'Pauta'), true);
assert.equal(isMetaAdsFixedExpense('marketing', ' pauta Meta'), true);
assert.equal(isMetaAdsFixedExpense('marketing', 'Marketing'), false);
assert.equal(isMetaAdsFixedExpense('servicios', 'Pauta'), false);

const T = '2026-12-27';
assert.deepEqual(clampSpendRange('2026-12-01', '2026-12-31', null, null, T), { from: '2026-12-01', to: T });
assert.deepEqual(clampSpendRange('2026-11-01', '2026-11-30', '2026-11-10', '2026-11-20', T), {
  from: '2026-11-10',
  to: '2026-11-20',
});
assert.equal(clampSpendRange('2027-01-01', '2027-01-31', null, null, T), null);

const quotes = [
  { fecha: '2026-12-28', venta: 1700 },
  { fecha: '2026-12-24', venta: 1655 },
  { fecha: '2026-12-23', venta: 1600 },
];
// 26/12 no tiene cotización: usa la del 24.
assert.equal(
  convertDailySpendToArs([{ date: '2026-12-23', spend: 10 }, { date: '2026-12-26', spend: 10 }], quotes),
  32550
);
assert.throws(() => convertDailySpendToArs([{ date: '2026-12-01', spend: 1 }], quotes));
assert.equal(todayInArgentina(new Date('2026-12-28T01:00:00Z')), '2026-12-27');
console.log('metaAdsSpend OK');
