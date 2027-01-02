/**
 * Pruebas de la lógica pura del motor de stock (no necesitan base de datos ni internet).
 * Ejecutar: npm run test:stock-engine
 */
import assert from 'assert';
import { dropRemovedLinks, HOLD_MS, holdAction, holdMatchesSale, isBeforeCutover, linkKey, mlStockOwner, ML_SHIPMENT_WAIT_MS, narrowBySku, normalizeMercadoLibreOrder, normalizeTiendaNubeOrder } from '../stockEngine/channelOrders';
import { decideMlCancelStock, mapReturnPayload, returnArrivedAtSellerDepot } from '../stockEngine/mlReturnPolicy';
import { computeWholesaleDeltas, isPickingDone, itemUnits } from '../stockEngine/wholesale';
import { otherProductsOnly, sharedWith } from '../stockEngine/sharedLinks';
import { mlOrderIdOf, pendingFullRecovery, RecoveryMovement } from '../stockEngine/fullRecovery';
import { computeNextStock } from '../stockEngine/ledger';
import { unitsForListing } from '../stockEngine/targets';
import { filterTnPublicationsForSync, VariantMlLinkContext } from '../services/variantPublicationFilter';
import { backoffSeconds } from '../stockEngine/syncQueue';
import { mlSingleItemMatchesVariant, resolveMlStockForVariantLink } from '../utils/mlVariationMatch';

let passed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

console.log('Ventas de Tienda Nube');
test('pagada → descontar', () => {
  const o = normalizeTiendaNubeOrder({ id: 1, number: 1909, status: 'open', payment_status: 'paid', products: [] });
  assert.strictEqual(o.intent, 'apply');
  assert.strictEqual(o.orderNumber, '1909');
});
test('pendiente de pago → reservar', () => {
  assert.strictEqual(normalizeTiendaNubeOrder({ id: 1, status: 'open', payment_status: 'pending' }).intent, 'hold');
  assert.strictEqual(normalizeTiendaNubeOrder({ id: 1, status: 'open', payment_status: 'abandoned' }).intent, 'ignore');
});
test('la reserva dura 1 hora desde que se creó la orden', () => {
  const createdAt = new Date('2026-12-26T13:51:56Z');
  const t = createdAt.getTime();
  const order = { intent: 'hold' as const, createdAt };
  assert.strictEqual(holdAction('new', order, t + 1000), 'reserve');
  assert.strictEqual(holdAction('reserved', order, t + HOLD_MS - 1), 'none');
  assert.strictEqual(holdAction('reserved', order, t + HOLD_MS), 'release');
  // Vencida: no se vuelve a reservar.
  assert.strictEqual(holdAction('pending', order, t + HOLD_MS), 'none');
  assert.strictEqual(holdAction('applied', order, t + 1000), 'none');
  assert.strictEqual(holdAction('reserved', { intent: 'ignore', createdAt }, t + 1000), 'release');
  assert.strictEqual(holdAction('new', { intent: 'hold', createdAt: null }, t), 'none');
});
test('la reserva pasa a venta solo si cubre justo lo pagado', () => {
  const held = [{ lineKey: 'l1', variantId: 'a', units: 2, need: 2 }];
  assert.ok(holdMatchesSale(held, [{ lineKey: 'l1', variantId: 'a', units: 2 }]));
  assert.ok(!holdMatchesSale(held, [{ lineKey: 'l1', variantId: 'a', units: 3 }]));
  assert.ok(!holdMatchesSale(held, [{ lineKey: 'l1', variantId: 'b', units: 2 }]));
  assert.ok(!holdMatchesSale(held, []));
  assert.ok(!holdMatchesSale([{ ...held[0], units: 1 }], [{ lineKey: 'l1', variantId: 'a', units: 2 }]));
});
test('cancelada → devolver (aunque figure pagada)', () => {
  assert.strictEqual(normalizeTiendaNubeOrder({ id: 1, status: 'cancelled', payment_status: 'paid' }).intent, 'revert');
});
test('reembolsada o anulada → devolver', () => {
  assert.strictEqual(normalizeTiendaNubeOrder({ id: 1, status: 'open', payment_status: 'refunded' }).intent, 'revert');
  assert.strictEqual(normalizeTiendaNubeOrder({ id: 1, status: 'open', payment_status: 'voided' }).intent, 'revert');
});
test('líneas: id estable, cantidad entera, sin negativos', () => {
  const o = normalizeTiendaNubeOrder({
    id: 5,
    payment_status: 'paid',
    products: [
      { id: 77, product_id: 10, variant_id: 20, sku: ' ABC ', name: 'Body', variant_values: ['Negro', 'M'], quantity: '2' },
      { product_id: 11, variant_id: 21, quantity: -3 },
    ],
  });
  assert.strictEqual(o.lines[0].lineKey, 'l77');
  assert.strictEqual(o.lines[0].sku, 'ABC');
  assert.strictEqual(o.lines[0].quantity, 2);
  assert.strictEqual(o.lines[0].title, 'Body — Negro / M');
  assert.strictEqual(o.lines[1].lineKey, 'l1');
  assert.strictEqual(o.lines[1].quantity, 0);
});

console.log('Recuperar ventas Full ya descontadas');
const mov = (type: string, change: number, day: number, orderId: string | null, over: Partial<RecoveryMovement> = {}): RecoveryMovement => ({
  variantId: 'v',
  type,
  change,
  at: new Date(Date.UTC(2026, 11, day)),
  orderId,
  reference: '',
  ...over,
});
const full = new Set(['1', '2']);
test('número de orden: del motor nuevo y del sistema viejo; el histórico importado no movió stock', () => {
  assert.strictEqual(mlOrderIdOf({ source: 'mercadolibre', source_id: '55', reference: 'x' }), '55');
  assert.strictEqual(mlOrderIdOf({ source: null, source_id: null, reference: 'Orden ML: 77 · MLA1' }), '77');
  assert.strictEqual(mlOrderIdOf({ source: null, source_id: null, reference: 'Orden ML-88 (histórico)' }), null);
});
test('solo ventas Full, netas de lo que ya volvió por cancelación', () => {
  const r = pendingFullRecovery(
    [
      mov('VENTA_MERCADO_LIBRE', -3, 1, '1'),
      mov('VENTA_MERCADO_LIBRE', -2, 2, '2'),
      mov('CANCEL_VENTA_MERCADO_LIBRE', 2, 3, '2'),
      mov('VENTA_MERCADO_LIBRE', -5, 4, '9'),
    ],
    full,
    []
  );
  assert.deepStrictEqual(r.map((x) => [x.variantId, x.units, x.recounted]), [['v', 3, false]]);
});
test('lo ya recuperado no se vuelve a sumar', () => {
  const r = pendingFullRecovery([mov('VENTA_MERCADO_LIBRE', -3, 1, '1'), mov('RECUPERO_VENTA_FULL', 3, 5, '1')], full, []);
  assert.strictEqual(r.length, 0);
});
test('si después de la venta se cargó el stock a mano, va aparte', () => {
  const r = pendingFullRecovery(
    [mov('VENTA_MERCADO_LIBRE', -3, 1, '1'), mov('AJUSTE_MANUAL', 10, 2, null), mov('VENTA_MERCADO_LIBRE', -1, 3, '2')],
    full,
    []
  );
  assert.deepStrictEqual(r.map((x) => [x.units, x.recounted]).sort(), [[1, false], [3, true]]);
});
test('un ingreso por despacho suma: no cuenta como recuento', () => {
  const r = pendingFullRecovery(
    [mov('VENTA_MERCADO_LIBRE', -3, 1, '1'), mov('IMPORTACION_DESPACHO_GRID', 10, 2, null, { reference: 'Ingreso por despacho' })],
    full,
    []
  );
  assert.strictEqual(r[0].recounted, false);
});
test('lo que después se vendió sin stock ya salió: se resta de lo que vuelve', () => {
  const day = (d: number) => new Date(Date.UTC(2026, 11, d));
  const sale = [mov('VENTA_MERCADO_LIBRE', -3, 2, '1')];
  const short = [{ variantId: 'v', at: day(3), units: 1, orderId: null }];
  const r = pendingFullRecovery(sale, full, short);
  assert.strictEqual(r[0].units, 2);
  assert.strictEqual(r[0].oversold, 1);
  assert.strictEqual(r[0].entries.reduce((n, e) => n + e.units, 0), 2);
  // Un faltante anterior a la venta, o de otra venta Full, no cuenta.
  assert.strictEqual(pendingFullRecovery(sale, full, [{ ...short[0], at: day(1) }])[0].units, 3);
  assert.strictEqual(pendingFullRecovery(sale, full, [{ ...short[0], orderId: '2' }])[0].units, 3);
});

console.log('Ventas de Mercado Libre');
test('paid → descontar; cancelled/invalid → candidato a devolver; otros → nada', () => {
  assert.strictEqual(normalizeMercadoLibreOrder({ id: 1, status: 'paid' }).intent, 'apply');
  assert.strictEqual(normalizeMercadoLibreOrder({ id: 1, status: 'cancelled' }).intent, 'revert');
  assert.strictEqual(normalizeMercadoLibreOrder({ id: 1, status: 'invalid' }).intent, 'revert');
  assert.strictEqual(normalizeMercadoLibreOrder({ id: 1, status: 'payment_required' }).intent, 'ignore');
  assert.strictEqual(normalizeMercadoLibreOrder({ id: 1, status: 'partially_refunded' }).intent, 'ignore');
});
test('Full: la mercadería sale del depósito de Mercado Libre → no toca el stock propio', () => {
  const o = normalizeMercadoLibreOrder({ id: 1, status: 'paid', shipping: { id: 99 } });
  assert.strictEqual(o.shipmentId, '99');
  assert.strictEqual(mlStockOwner(o, { logistic: { type: 'fulfillment' } }, 0), 'full');
  assert.strictEqual(mlStockOwner(o, { logistic_type: 'fulfillment' }, 0), 'full');
});
test('Flex, correo y colecta → se descuentan del stock propio', () => {
  const o = normalizeMercadoLibreOrder({ id: 1, status: 'paid', shipping: { id: 99 } });
  for (const type of ['self_service', 'drop_off', 'xd_drop_off', 'cross_docking']) {
    assert.strictEqual(mlStockOwner(o, { logistic: { type } }, 0), 'hub');
  }
  // El envío no existe en Mercado Libre: no puede ser Full.
  assert.strictEqual(mlStockOwner(o, null, 0), 'hub');
});
test('si no se pudo leer el envío → esperar, no adivinar', () => {
  const o = normalizeMercadoLibreOrder({ id: 1, status: 'paid', shipping: { id: 99 } });
  assert.strictEqual(mlStockOwner(o, 'error', Date.now()), 'wait');
});
test('sin envío: acordado con el comprador se descuenta ya; si todavía no se creó, se espera un rato', () => {
  const agreed = normalizeMercadoLibreOrder({ id: 1, status: 'paid', tags: ['no_shipping'], shipping: { id: null } });
  assert.strictEqual(mlStockOwner(agreed, null, 0), 'hub');
  const date = '2027-01-02T10:00:00Z';
  const t = new Date(date).getTime();
  const fresh = normalizeMercadoLibreOrder({ id: 1, status: 'paid', date_created: date, payments: [{ date_approved: date }] });
  assert.strictEqual(mlStockOwner(fresh, null, t + 1000), 'wait');
  assert.strictEqual(mlStockOwner(fresh, null, t + ML_SHIPMENT_WAIT_MS), 'hub');
});
test('cancelación sin despacho → el stock vuelve enseguida', () => {
  const d = decideMlCancelStock({
    outbound: { status: 'ready_to_ship', substatus: 'printed', status_history: {} },
    returns: [],
  });
  assert.strictEqual(d.action, 'revert_now');
  assert.strictEqual(d.because, 'never_left');
});
test('cancelación con envío en camino → no reponer hasta que llegue la devolución', () => {
  const d = decideMlCancelStock({
    outbound: { status: 'delivered', status_history: { date_delivered: '2026-11-01T00:00:00Z' } },
    returns: [mapReturnPayload({ status: 'shipped', subtype: 'return_total', shipments: [{ status: 'shipped', type: 'return', destination: { name: 'seller_address' } }] })],
  });
  assert.strictEqual(d.action, 'await_return');
});
test('devolución entregada en el depósito del vendedor → reponer', () => {
  const ret = mapReturnPayload({
    status: 'delivered',
    subtype: 'return_total',
    shipments: [{ status: 'delivered', type: 'return', destination: { name: 'seller_address' } }],
  });
  assert.strictEqual(returnArrivedAtSellerDepot(ret), true);
  const d = decideMlCancelStock({
    outbound: { status: 'delivered', status_history: { date_shipped: '2026-11-01T00:00:00Z' } },
    returns: [ret],
  });
  assert.strictEqual(d.action, 'revert_now');
  assert.strictEqual(d.because, 'return_arrived');
});
test('llegó al depósito de Mercado Libre pero todavía no al vendedor → no reponer', () => {
  const ret = mapReturnPayload({
    status: 'delivered',
    subtype: 'return_total',
    intermediate_check: true,
    shipments: [
      { status: 'delivered', type: 'return', destination: { name: 'warehouse' } },
      { status: 'pending', type: 'return_from_triage', destination: { name: 'seller_address' } },
    ],
  });
  assert.strictEqual(returnArrivedAtSellerDepot(ret), false);
});
test('low cost no devuelve la mercadería → no reponer', () => {
  const ret = mapReturnPayload({ status: 'delivered', subtype: 'low_cost', shipments: [] });
  assert.strictEqual(returnArrivedAtSellerDepot(ret), false);
});
test('envío original ya devuelto al vendedor → reponer', () => {
  const d = decideMlCancelStock({
    outbound: { status: 'not_delivered', substatus: 'returned', status_history: { date_shipped: '2026-11-01T00:00:00Z' } },
    returns: [],
  });
  assert.strictEqual(d.action, 'revert_now');
  assert.strictEqual(d.because, 'back_to_sender');
});
test('si no se puede consultar la devolución y ya salió → no reponer todavía', () => {
  const d = decideMlCancelStock({
    outbound: { status: 'shipped', status_history: { date_shipped: '2026-11-01T00:00:00Z' } },
    returns: null,
  });
  assert.strictEqual(d.action, 'await_return');
  assert.strictEqual(d.because, 'unknown');
});
test('líneas: clave por posición + ítem + variación; SKU del vendedor', () => {
  const o = normalizeMercadoLibreOrder({
    id: 9,
    status: 'paid',
    order_items: [
      { item: { id: 'MLA1', variation_id: 55, seller_sku: 'X1', title: 'Body', variation_attributes: [{ value_name: 'Rojo' }] }, quantity: 3 },
      { item: { id: 'MLA2' }, quantity: 1 },
    ],
  });
  assert.strictEqual(o.lines[0].lineKey, '0:MLA1:55');
  assert.strictEqual(o.lines[0].variantExtId, '55');
  assert.strictEqual(o.lines[0].sku, 'X1');
  assert.strictEqual(o.lines[0].title, 'Body — Rojo');
  assert.strictEqual(o.lines[1].lineKey, '1:MLA2:0');
});
test('fecha de pago = el último pago aprobado', () => {
  const o = normalizeMercadoLibreOrder({
    id: 1,
    status: 'paid',
    date_created: '2026-10-01T10:00:00Z',
    payments: [{ date_approved: '2026-10-02T10:00:00Z' }, { date_approved: '2026-10-03T10:00:00Z' }, { date_approved: null }],
  });
  assert.strictEqual(o.paidAt?.toISOString(), '2026-10-03T10:00:00.000Z');
});

console.log('Ventas anteriores al motor nuevo');
const cut = new Date('2026-10-16T12:00:00Z');
test('pagada antes del corte → la manejó el sistema viejo', () => {
  assert.strictEqual(isBeforeCutover({ createdAt: new Date('2026-10-10T00:00:00Z'), paidAt: new Date('2026-10-11T00:00:00Z') }, cut), true);
});
test('creada antes pero pagada después del corte → la maneja el motor nuevo', () => {
  assert.strictEqual(isBeforeCutover({ createdAt: new Date('2026-10-10T00:00:00Z'), paidAt: new Date('2026-10-17T00:00:00Z') }, cut), false);
});
test('sin fecha de pago usa la de creación', () => {
  assert.strictEqual(isBeforeCutover({ createdAt: new Date('2026-10-10T00:00:00Z'), paidAt: null }, cut), true);
  assert.strictEqual(isBeforeCutover({ createdAt: new Date('2026-10-20T00:00:00Z'), paidAt: null }, cut), false);
});
test('sin ninguna fecha → se procesa (no se pierde la venta)', () => {
  assert.strictEqual(isBeforeCutover({ createdAt: null, paidAt: null }, cut), false);
});

console.log('Pedidos mayoristas');
test('estados de armado terminado', () => {
  assert.ok(isPickingDone('Falta controlar'));
  assert.ok(isPickingDone('Controlado'));
  assert.ok(isPickingDone('Despachado'));
  assert.ok(!isPickingDone('Preparación'));
  assert.ok(!isPickingDone('Confirmado'));
  assert.ok(!isPickingDone(null));
});
test('unidades: armado parcial y packs', () => {
  assert.strictEqual(itemUnits(10, 7, false, 1, true), 7);
  assert.strictEqual(itemUnits(10, 12, false, 1, true), 10, 'nunca más que lo pedido');
  assert.strictEqual(itemUnits(10, 7, false, 1, false), 10, 'sin armado: lo pedido');
  assert.strictEqual(itemUnits(3, 3, true, 6, true), 18, 'pack x6');
  assert.strictEqual(itemUnits(-2, 5, false, 1, false), 0);
});
test('diferencias: primer descuento', () => {
  const d = computeWholesaleDeltas(new Map(), new Map([['a', 5], ['b', 2]]));
  assert.deepStrictEqual(d, [
    { variantId: 'a', take: 5, desired: 5 },
    { variantId: 'b', take: 2, desired: 2 },
  ]);
});
test('diferencias: recalcular igual no mueve nada (idempotente)', () => {
  assert.deepStrictEqual(computeWholesaleDeltas(new Map([['a', 5]]), new Map([['a', 5]])), []);
});
test('diferencias: cancelar devuelve exactamente lo tomado', () => {
  assert.deepStrictEqual(computeWholesaleDeltas(new Map([['a', 5], ['b', 2]]), new Map()), [
    { variantId: 'a', take: -5, desired: 0 },
    { variantId: 'b', take: -2, desired: 0 },
  ]);
});
test('diferencias: editar el pedido ajusta solo lo que cambió', () => {
  assert.deepStrictEqual(computeWholesaleDeltas(new Map([['a', 5], ['b', 2]]), new Map([['a', 3], ['c', 1], ['b', 2]])), [
    { variantId: 'a', take: -2, desired: 3 },
    { variantId: 'c', take: 1, desired: 1 },
  ]);
});
test('diferencias: nunca se "desea" stock negativo', () => {
  assert.deepStrictEqual(computeWholesaleDeltas(new Map([['a', 1]]), new Map([['a', -4]])), [{ variantId: 'a', take: -1, desired: 0 }]);
});

console.log('El stock no baja de cero');
test('descontar más de lo que hay deja el stock en 0 y anota lo que faltó', () => {
  assert.deepStrictEqual(computeNextStock(2, { delta: -5 }), { next: 0, deducted: 2, shortfall: 3 });
});
test('sin stock no se descuenta nada', () => {
  assert.deepStrictEqual(computeNextStock(0, { delta: -4 }), { next: 0, deducted: 0, shortfall: 4 });
});
test('un saldo que ya era negativo se trata como cero', () => {
  assert.deepStrictEqual(computeNextStock(-3, { delta: -1 }), { next: 0, deducted: 0, shortfall: 1 });
  assert.deepStrictEqual(computeNextStock(-3, { delta: 4 }), { next: 4, deducted: 0, shortfall: 0 });
});
test('fijar un valor negativo queda en cero', () => {
  assert.deepStrictEqual(computeNextStock(8, { setTo: -2 }), { next: 0, deducted: 0, shortfall: 2 });
});
test('descontar menos de lo disponible no toca el piso', () => {
  assert.deepStrictEqual(computeNextStock(10, { delta: -4 }), { next: 6, deducted: 4, shortfall: 0 });
});

console.log('Publicaciones y cola');
test('stock publicado por pack (se redondea para abajo, nunca negativo)', () => {
  assert.strictEqual(unitsForListing(10, 1), 10);
  assert.strictEqual(unitsForListing(10, 3), 3);
  assert.strictEqual(unitsForListing(2, 3), 0);
  assert.strictEqual(unitsForListing(-5, 1), 0, 'stock negativo se publica como 0');
  assert.strictEqual(unitsForListing(7, 0), 7, 'pack inválido = 1');
});
test('reintentos: 30 s, 1 min, 2 min… hasta 1 hora; error permanente cada 6 h', () => {
  assert.strictEqual(backoffSeconds(1, false), 30);
  assert.strictEqual(backoffSeconds(2, false), 60);
  assert.strictEqual(backoffSeconds(3, false), 120);
  assert.strictEqual(backoffSeconds(50, false), 3600);
  assert.strictEqual(backoffSeconds(1, true), 6 * 3600);
});
test('publicación ML única: mismo artículo con código de color desfasado igual empareja por talle/color', () => {
  const item = {
    available_quantity: 1,
    attributes: [
      { id: 'SELLER_SKU', value_name: '4090001130111' },
      { id: 'COLOR', value_name: 'Blanco' },
      { id: 'SIZE', value_name: 'P' },
    ],
  };
  const link = { sku: '4090001130112', color: 'Blanco', size: '130' };
  assert.strictEqual(mlSingleItemMatchesVariant(item, link), true);
  assert.strictEqual(resolveMlStockForVariantLink(item, link), 1);
});
test('publicación ML única: otro artículo no se pisa aunque el color coincida', () => {
  const item = {
    available_quantity: 9,
    attributes: [
      { id: 'SELLER_SKU', value_name: '4080001130111' },
      { id: 'COLOR', value_name: 'Blanco' },
      { id: 'SIZE', value_name: 'P' },
    ],
  };
  assert.strictEqual(
    mlSingleItemMatchesVariant(item, { sku: '4090001130112', color: 'Blanco', size: '130' }),
    false
  );
});

console.log('Vínculos con Tienda Nube y Mercado Libre');
const tnCtx = (over: Partial<VariantMlLinkContext> = {}): VariantMlLinkContext => ({
  variantId: 'v1',
  ownItemId: null,
  ownVarId: null,
  parentItemId: null,
  ownTnVariantId: 'A',
  siblingOwnItemIds: new Set(),
  siblingTnVariantIds: new Set(),
  ...over,
});
const tnPub = (id: string) => ({ platform: 'tiendanube', external_product_id: `p${id}`, external_variant_id: id });
test('el stock va a todas las publicaciones de TN vinculadas, no solo a la original', () => {
  const out = filterTnPublicationsForSync([tnPub('A'), tnPub('B')], tnCtx());
  assert.deepStrictEqual(out.map((p) => p.external_variant_id), ['A', 'B']);
});
test('no se manda stock a la publicación propia de otro producto', () => {
  const ctx = tnCtx({ siblingTnVariantIds: new Set(['B']), otherOwnersTnVariantIds: new Set(['C']) });
  const out = filterTnPublicationsForSync([tnPub('A'), tnPub('B'), tnPub('C'), tnPub('D')], ctx);
  assert.deepStrictEqual(out.map((p) => p.external_variant_id), ['A', 'D']);
});
test('vínculo reemplazado: gana el que eligió el usuario', () => {
  const key = linkKey('tiendanube', '10', '20');
  const rows = [{ id: 'viejo', key }, { id: 'nuevo', key }];
  assert.deepStrictEqual(dropRemovedLinks(rows, new Set([`viejo|${key}`])).map((r) => r.id), ['nuevo']);
  assert.strictEqual(dropRemovedLinks(rows, new Set()).length, 2);
  assert.strictEqual(dropRemovedLinks([rows[0]], new Set([`viejo|${key}`])).length, 1);
});
test('dos productos vinculados: el SKU exacto de la venta decide, sin adivinar', () => {
  const rows = [{ id: 'a' }, { id: 'b' }];
  assert.deepStrictEqual(narrowBySku(rows, ['b']), [{ id: 'b' }]);
  assert.strictEqual(narrowBySku(rows, []).length, 2);
  assert.strictEqual(narrowBySku(rows, ['a', 'b']).length, 2);
});
test('clave del vínculo igual a la de la sincronización', () => {
  assert.strictEqual(linkKey('mercadolibre', 'MLA1', ''), 'ml:MLA1/-');
  assert.strictEqual(linkKey('mercadolibre', 'MLA1', '5'), 'ml:MLA1/5');
  assert.strictEqual(linkKey('tiendanube', '1', '5'), 'tn:1/5');
});
test('publicación también vinculada a otro producto: se avisa con cuál', () => {
  const tn = { platform: 'tiendanube', external_product_id: '1', external_variant_id: '5' };
  const other = { ...tn, variant_id: 'b', label: 'Faja clásica' };
  assert.deepStrictEqual(sharedWith(tn, [other], new Set()), ['Faja clásica']);
  assert.deepStrictEqual(sharedWith(tn, [{ ...other, external_variant_id: '6' }], new Set()), []);
  assert.deepStrictEqual(sharedWith(tn, [{ ...other, platform: 'mercadolibre' }], new Set()), []);
});
test('publicación compartida: no cuenta un vínculo que el usuario ya quitó', () => {
  const tn = { platform: 'tiendanube', external_product_id: '1', external_variant_id: '5' };
  const other = { ...tn, variant_id: 'b', label: 'Faja clásica' };
  assert.deepStrictEqual(sharedWith(tn, [other], new Set(['b|tn:1/5'])), []);
});
test('publicación compartida: otro talle del mismo artículo no es otro producto', () => {
  const rows = [{ product_id: 'p1' }, { product_id: 'p2' }];
  assert.deepStrictEqual(otherProductsOnly(rows, 'p1'), [{ product_id: 'p2' }]);
});
test('publicación de ML compartida: el mismo ítem escrito distinto cuenta como el mismo', () => {
  const ml = { platform: 'mercadolibre', external_product_id: 'MLA-123', external_variant_id: '' };
  const other = { platform: 'mercadolibre', external_product_id: 'MLA123', external_variant_id: '', variant_id: 'b', label: 'Boxer' };
  assert.deepStrictEqual(sharedWith(ml, [other], new Set()), ['Boxer']);
});

console.log(`\n${passed} pruebas OK`);
