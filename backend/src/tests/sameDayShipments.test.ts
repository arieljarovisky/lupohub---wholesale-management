/**
 * Reglas de Envíos del día.
 * Ejecutar: npx ts-node --transpile-only src/tests/sameDayShipments.test.ts
 */
import assert from 'assert';
import { buildTnItems, parseUcExternalId, isLate, mlBelongsToToday, mlLabelState, mlShipState, sortSameDay, tnIsPendingSameDay, tnLabelState, tnService } from '../services/sameDayShipments.logic';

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
test('ML: dónde está el envío', () => {
  assert.strictEqual(mlShipState(flex('ready_to_ship', 'printed')), 'pending');
  assert.strictEqual(mlShipState(flex('ready_to_ship', 'picked_up')), 'in_transit');
  assert.strictEqual(mlShipState(flex('shipped')), 'in_transit');
  assert.strictEqual(mlShipState(flex('delivered')), 'delivered');
  assert.strictEqual(mlShipState(flex('cancelled')), null);
  assert.strictEqual(mlShipState({ status: 'pending', logistic_type: 'drop_off' }), null);
});
test('ML: lo que ya salió cuenta solo si es de hoy', () => {
  const now = new Date('2026-12-23T12:00:00-03:00');
  const old = '2026-12-22T10:00:00-03:00', today = '2026-12-23T09:00:00-03:00';
  assert.ok(mlBelongsToToday(flex('ready_to_ship', 'printed'), old, now));
  assert.ok(mlBelongsToToday(flex('delivered'), today, now));
  assert.ok(mlBelongsToToday({ ...flex('shipped'), last_updated: today }, old, now));
  assert.ok(!mlBelongsToToday({ ...flex('delivered'), last_updated: today, status_history: { date_shipped: old } }, old, now));
  assert.ok(!mlBelongsToToday({ ...flex('shipped'), last_updated: old }, old, now));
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
  const i = (id: string, late: boolean, createdAt: string, shipState = 'pending') => ({ id, late, createdAt, shipState } as any);
  const r = sortSameDay([i('d', false, '2026-12-23T01:00:00Z', 'delivered'), i('c', false, '2026-12-23T10:00:00Z'), i('b', false, '2026-12-23T09:00:00Z'), i('a', true, '2026-12-22T20:00:00Z')]);
  assert.deepStrictEqual(r.map((x) => x.id), ['a', 'b', 'c', 'd']);
});
const NOW = new Date('2026-12-23T12:00:00-03:00');
const tnOrder = (id: number, x: any = {}) => ({ id, number: 2000 + id, status: 'open', isPaid: true, hasExpressShipping: true, shippingStatus: 'unpacked', customer: { name: 'C' + id }, products: [{ quantity: 2 }], createdAt: '2026-12-23T10:00:00-03:00', ...x });
const uc = (code: string, external_id: string | null, x: any = {}) => ({ tracking_code: code, external_id, status: 'pending', recipient_name: 'R', ship_date: '2026-12-23', created_at: '2026-12-23T13:30:00Z', ...x });
const build = (x: any) => buildTnItems({ orders: [], ucShipments: [], sales: new Map(), exchanges: new Map(), prints: new Map(), now: NOW, ...x });

test('external_id: venta, venta rehecha, cambio y ajeno', () => {
  assert.deepStrictEqual(parseUcExternalId('lupohub-tn-77'), { orderId: '77', exchange: false });
  assert.deepStrictEqual(parseUcExternalId('lupohub-tn-77-r1234'), { orderId: '77', exchange: false });
  assert.deepStrictEqual(parseUcExternalId('lupohub-tn-77-cambio-1'), { orderId: '77', exchange: true });
  assert.strictEqual(parseUcExternalId(null), null);
});
test('TN: "enviada" en Tienda Nube pero pendiente en UrbanCity sigue en la lista', () => {
  const { items } = build({ orders: [tnOrder(1, { shippingStatus: 'shipped', isTurboShipping: true })], ucShipments: [uc('UC1', 'lupohub-tn-1')] });
  assert.deepStrictEqual(items.map((i) => [i.id, i.service, i.number, i.units, i.labelState]), [['1', 'Turbo', '2001', 2, 'unconfirmed']]);
});
test('TN: caso real, 4 ventas + 1 cambio = 5', () => {
  const orders = [1, 2, 3].map((n) => tnOrder(n, { shippingStatus: 'shipped' })).concat(tnOrder(4));
  const ucShipments = [uc('UC1', 'lupohub-tn-1'), uc('UC2', 'lupohub-tn-2'), uc('UC3', 'lupohub-tn-3'), uc('UC9', 'lupohub-tn-900-cambio-1')];
  const { items } = build({ orders, ucShipments, exchanges: new Map([['UC9', { order_number: '1900' }]]), prints: new Map([['UC9', { printed: 1, tracking_code: 'UC9', updated_at: 'x' }]]) });
  assert.strictEqual(items.length, 5);
  const change = items.find((i) => i.service === 'Cambio')!;
  assert.deepStrictEqual([change.id, change.number, change.labelState], ['UC9', '1900', 'printed']);
  assert.strictEqual(items.find((i) => i.id === '4')!.labelState, 'unprinted');
});
test('TN: con etiqueta de otro día que UrbanCity ya retiró no aparece', () => {
  assert.strictEqual(build({ orders: [tnOrder(1, { createdAt: '2026-12-21T10:00:00-03:00' })], sales: new Map([['1', { tracking_code: 'UC1', status: 'pending' }]]) }).items.length, 0);
});
test('TN: sin respuesta de UrbanCity no se descarta lo que tiene etiqueta', () => {
  const { items } = build({ orders: [tnOrder(1)], ucShipments: null, sales: new Map([['1', { tracking_code: 'UC1', status: 'pending' }]]) });
  assert.deepStrictEqual(items.map((i) => [i.trackingCode, i.labelState]), [['UC1', 'unconfirmed']]);
});
test('TN: cambios programados, atrasados y envíos ajenos', () => {
  const { items, unlinked } = build({ ucShipments: [uc('A', 'lupohub-tn-1-cambio-1', { ship_date: '2026-12-24' }), uc('B', 'lupohub-tn-2-cambio-1', { ship_date: '2026-12-22' }), uc('C', null)] });
  assert.deepStrictEqual(items.map((i) => [i.id, i.late]), [['B', true]]);
  assert.strictEqual(unlinked, 1);
});
test('TN: orden archivada con etiqueta pendiente usa los datos de UrbanCity', () => {
  const { items } = build({ ucShipments: [uc('UC5', 'lupohub-tn-5')], sales: new Map([['5', { order_number: '2005' }]]) });
  assert.deepStrictEqual([items[0].number, items[0].customer, items[0].units], ['2005', 'R', null]);
});
test('TN: lo de hoy que ya salió sigue en la lista, con su estado', () => {
  const orders = [1, 2, 3, 4].map((n) => tnOrder(n, { shippingStatus: 'shipped' }));
  const { items } = build({ orders, ucShipments: [uc('UC1', 'lupohub-tn-1', { status: 'in_transit' }), uc('UC2', 'lupohub-tn-2', { status: 'delivered' }), uc('UC3', 'lupohub-tn-3')] });
  assert.deepStrictEqual(items.map((i) => [i.id, i.shipState]).sort(), [['1', 'in_transit'], ['2', 'delivered'], ['3', 'pending'], ['4', 'in_transit']]);
});
test('TN: vendida ayer y despachada hoy es de hoy; despachada ayer no', () => {
  const createdAt = '2026-12-22T20:00:00-03:00';
  const old = { status: 'delivered', ship_date: '2026-12-22', created_at: '2026-12-22T23:30:00Z', delivered_at: '2026-12-22T23:50:00Z' };
  const { items } = build({
    orders: [1, 2, 3].map((n) => tnOrder(n, { createdAt, shippingStatus: 'shipped' })),
    ucShipments: [uc('UC1', 'lupohub-tn-1', { status: 'in_transit' }), uc('UC2', 'lupohub-tn-2', old)],
  });
  assert.deepStrictEqual(items.map((i) => i.id), ['1']);
});
test('TN: envío cancelado y rehecho cuenta una vez, con el nuevo', () => {
  const { items } = build({ orders: [tnOrder(1, { shippingStatus: 'shipped' })], ucShipments: [uc('UC1', 'lupohub-tn-1', { status: 'cancelled' }), uc('UC2', 'lupohub-tn-1-r55')] });
  assert.deepStrictEqual(items.map((i) => i.trackingCode), ['UC2']);
});
console.log(`\n${passed} pruebas OK`);
