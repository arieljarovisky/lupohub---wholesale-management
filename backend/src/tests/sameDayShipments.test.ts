/**
 * Reglas de Envíos del día.
 * Ejecutar: npx ts-node --transpile-only src/tests/sameDayShipments.test.ts
 */
import assert from 'assert';
import { isLate, mlLabelState, mlShipmentIsDone, sortSameDay, tnIsPendingSameDay, tnLabelState, tnService } from '../services/sameDayShipments.logic';

let passed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}
const flex = (status: string, substatus?: string) => ({ status, substatus, logistic: { type: 'self_service' } });

test('ML: impresa y sin imprimir', () => {
  assert.strictEqual(mlLabelState(flex('ready_to_ship', 'printed')), 'printed');
  assert.strictEqual(mlLabelState(flex('ready_to_ship', 'ready_to_print')), 'unprinted');
});
test('ML: subestado desconocido no se adivina', () => {
  assert.strictEqual(mlLabelState(flex('ready_to_ship', 'algo_nuevo')), 'unconfirmed');
  assert.strictEqual(mlLabelState(flex('ready_to_ship')), 'unconfirmed');
});
test('ML: todavía sin etiqueta', () => assert.strictEqual(mlLabelState(flex('pending', 'buffered')), 'not_ready'));
test('ML: lo que ya salió o no es Flex queda afuera', () => {
  assert.strictEqual(mlLabelState(flex('shipped')), null);
  assert.strictEqual(mlLabelState(flex('ready_to_ship', 'picked_up')), null);
  assert.strictEqual(mlLabelState({ status: 'ready_to_ship', substatus: 'printed', logistic: { type: 'cross_docking' } }), null);
});
test('ML: solo se descarta para siempre lo terminado', () => {
  assert.strictEqual(mlShipmentIsDone(flex('ready_to_ship', 'printed')), false);
  assert.strictEqual(mlShipmentIsDone({ status: 'pending' }), false);
  assert.strictEqual(mlShipmentIsDone(flex('delivered')), true);
  assert.strictEqual(mlShipmentIsDone({ status: 'pending', logistic_type: 'drop_off' }), true);
});
test('TN: qué órdenes entran', () => {
  const o = { hasExpressShipping: true, isPaid: true, status: 'open', shippingStatus: 'unpacked' };
  assert.ok(tnIsPendingSameDay(o));
  assert.ok(!tnIsPendingSameDay({ ...o, isPaid: false }));
  assert.ok(!tnIsPendingSameDay({ ...o, hasExpressShipping: false }));
  assert.ok(!tnIsPendingSameDay({ ...o, shippingStatus: 'shipped' }));
  assert.ok(!tnIsPendingSameDay({ ...o, status: 'cancelled' }));
});
test('TN: Express o Turbo', () => {
  assert.strictEqual(tnService({ hasExpressShipping: true, isTurboShipping: true }), 'Turbo');
  assert.strictEqual(tnService({ hasExpressShipping: true }), 'Express');
});
test('TN: estado de etiqueta', () => {
  const sale = { tracking_code: 'UC1', status: 'pending' };
  assert.strictEqual(tnLabelState(undefined, undefined), 'unprinted');
  assert.strictEqual(tnLabelState(undefined, sale), 'unconfirmed');
  assert.strictEqual(tnLabelState({ printed: 1, tracking_code: 'UC1' }, sale), 'printed');
  assert.strictEqual(tnLabelState({ printed: 0, tracking_code: 'UC1' }, sale), 'unprinted');
  assert.strictEqual(tnLabelState({ printed: 1, tracking_code: null }, undefined), 'printed');
});
test('TN: si se rehace el envío, la impresión vieja no vale', () => {
  const print = { printed: 1, tracking_code: 'UC1' };
  assert.strictEqual(tnLabelState(print, { tracking_code: 'UC2', status: 'pending' }), 'unconfirmed');
  assert.strictEqual(tnLabelState(print, { tracking_code: 'UC1', status: 'cancelled' }), 'unprinted');
});
test('Atrasadas: día argentino', () => {
  const now = new Date('2026-12-23T12:00:00-03:00');
  assert.ok(isLate('2026-12-22T23:30:00-03:00', now));
  assert.ok(!isLate('2026-12-23T00:30:00-03:00', now));
  assert.ok(!isLate('2026-12-23T03:10:00+0000', now));
  assert.ok(isLate('2026-12-23T02:10:00+0000', now));
});
test('Orden: atrasadas primero, más viejas primero', () => {
  const i = (id: string, late: boolean, createdAt: string) => ({ id, late, createdAt } as any);
  const r = sortSameDay([i('c', false, '2026-12-23T10:00:00Z'), i('b', false, '2026-12-23T09:00:00Z'), i('a', true, '2026-12-22T20:00:00Z')]);
  assert.deepStrictEqual(r.map((x) => x.id), ['a', 'b', 'c']);
});
console.log(`\n${passed} pruebas OK`);
