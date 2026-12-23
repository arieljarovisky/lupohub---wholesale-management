/** Reglas puras de "Envíos del día" (sin red ni base de datos). */

export type LabelState = 'printed' | 'unprinted' | 'unconfirmed' | 'not_ready';

export type SameDayService = 'Flex' | 'Express' | 'Turbo' | 'Cambio';

/** pending: todavía no salió. */
export type ShipState = 'pending' | 'in_transit' | 'delivered' | 'failed';

export type SameDayItem = {
  channel: 'ML' | 'TN';
  service: SameDayService;
  /** ML: id del envío. TN: id de la orden, o código de UrbanCity si es un cambio. */
  id: string;
  number: string;
  customer: string;
  createdAt: string;
  /** null: no se conoce (cambios, órdenes archivadas). */
  units: number | null;
  late: boolean;
  shipState: ShipState;
  labelState: LabelState;
  labelDetail?: string | null;
  printedAt?: string | null;
  trackingCode?: string | null;
  order?: any;
};

const arYmd = (d: Date): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

export function isToday(date: unknown, now: Date): boolean {
  if (!date) return false;
  const d = new Date(String(date));
  return !Number.isNaN(d.getTime()) && arYmd(d) === arYmd(now);
}

export function isLate(createdAt: string, now: Date): boolean {
  const d = new Date(createdAt);
  return !Number.isNaN(d.getTime()) && arYmd(d) < arYmd(now);
}

/** Lo que falta salir primero, y ahí lo atrasado arriba; dentro de cada grupo, lo más viejo primero. */
export function sortSameDay(items: SameDayItem[]): SameDayItem[] {
  return [...items].sort(
    (a, b) => Number(a.shipState !== 'pending') - Number(b.shipState !== 'pending') || Number(b.late) - Number(a.late) || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
}

const lower = (v: unknown) => String(v ?? '').trim().toLowerCase();

export const mlLogisticType = (shipment: any): string => lower(shipment?.logistic?.type || shipment?.logistic_type);

const ML_LEFT_SUBSTATUS = new Set(['picked_up', 'dropped_off', 'in_hub', 'authorized_by_carrier', 'in_packing_list']);

/** Dónde está un envío Flex; null si no es Flex o se canceló. */
export function mlShipState(shipment: any): ShipState | null {
  if (mlLogisticType(shipment) !== 'self_service') return null;
  const status = lower(shipment?.status);
  if (status === 'cancelled') return null;
  if (status === 'delivered') return 'delivered';
  if (status === 'not_delivered') return 'failed';
  if (status === 'shipped' || (status === 'ready_to_ship' && ML_LEFT_SUBSTATUS.has(lower(shipment?.substatus)))) return 'in_transit';
  return 'pending';
}

/** Los que ya salieron se muestran si se vendieron hoy o salieron hoy. */
export function mlBelongsToToday(shipment: any, createdAt: string, now: Date): boolean {
  if (mlShipState(shipment) === 'pending') return true;
  return isToday(createdAt, now) || isToday(shipment?.status_history?.date_shipped || shipment?.last_updated, now);
}

/** Estado de la etiqueta de un envío Flex que no salió; null si ya salió o no corresponde. */
export function mlLabelState(shipment: any): LabelState | null {
  if (mlShipState(shipment) !== 'pending') return null;
  const status = lower(shipment?.status);
  const sub = lower(shipment?.substatus);
  if (status === 'pending' || status === 'handling') return 'not_ready';
  if (status !== 'ready_to_ship') return 'unconfirmed';
  if (sub === 'printed') return 'printed';
  if (sub === 'ready_to_print') return 'unprinted';
  return 'unconfirmed';
}

/** Orden paga con envío en el día. `order` viene de mapTiendaNubeOrder. */
export const tnIsSameDay = (order: any): boolean =>
  order?.hasExpressShipping === true && order.isPaid === true && lower(order.status) !== 'cancelled';

export const tnIsPendingSameDay = (order: any): boolean =>
  tnIsSameDay(order) && !['shipped', 'delivered'].includes(lower(order.shippingStatus));

export const tnService = (order: any): SameDayService => (order?.isTurboShipping === true ? 'Turbo' : 'Express');

export type TnPrintRow = { printed: number | boolean; tracking_code?: string | null };
export type UcSaleRow = { tracking_code?: string | null; status?: string | null };

export function tnLabelState(print: TnPrintRow | undefined, sale: UcSaleRow | undefined): LabelState {
  const code = sale?.tracking_code && lower(sale.status) !== 'cancelled' ? String(sale.tracking_code) : null;
  // Una impresión de un envío que después se rehízo no vale para la etiqueta nueva.
  const applies = !!print && (!print.tracking_code || String(print.tracking_code) === code);
  if (applies) return print!.printed ? 'printed' : 'unprinted';
  return code ? 'unconfirmed' : 'unprinted';
}

export type UcShipment = {
  tracking_code: string;
  status: string;
  delivered_at?: string | null;
  external_id?: string | null;
  recipient_name?: string | null;
  ship_date?: string | null;
  created_at: string;
};

/** Los envíos creados desde LupoHub llevan la orden de Tienda Nube en external_id. */
export function parseUcExternalId(externalId: unknown): { orderId: string; exchange: boolean } | null {
  const m = /^lupohub-tn-(\d+)(-cambio-\d+)?/.exec(String(externalId ?? ''));
  return m ? { orderId: m[1], exchange: !!m[2] } : null;
}

const ucShipState = (status: unknown): ShipState | null => {
  const s = lower(status);
  return s === 'pending' || s === 'in_transit' || s === 'delivered' || s === 'failed' ? s : null;
};

/**
 * Envíos del día de Tienda Nube: todo lo que falta salir, más lo de hoy que ya salió. Al cargarle el seguimiento,
 * Tienda Nube marca la orden como enviada aunque el paquete siga acá; por eso, si hay etiqueta, manda UrbanCity.
 * `ucShipments` es null si no se pudo consultar UrbanCity.
 */
export function buildTnItems(input: {
  orders: any[];
  ucShipments: UcShipment[] | null;
  sales: Map<string, any>;
  exchanges: Map<string, any>;
  prints: Map<string, any>;
  now: Date;
}): { items: SameDayItem[]; unlinked: number } {
  const { ucShipments, sales, exchanges, prints, now } = input;
  const orders = new Map(input.orders.map((o) => [String(o.id), o]));
  const items: SameDayItem[] = [];
  const withLabel = new Set<string>();
  let unlinked = 0;

  const saleItem = (orderId: string, code: string | null, shipState: ShipState, uc?: UcShipment): SameDayItem => {
    const o = orders.get(orderId);
    const print = prints.get(orderId);
    const labelState = tnLabelState(print, code ? { tracking_code: code } : undefined);
    const createdAt = String(o?.createdAt || uc?.created_at || '');
    return {
      channel: 'TN',
      service: tnService(o),
      id: orderId,
      number: String(o?.number || sales.get(orderId)?.order_number || orderId),
      customer: String(o?.customer?.name || uc?.recipient_name || 'Sin nombre'),
      createdAt,
      units: o ? (o.products || []).reduce((n: number, p: any) => n + (Number(p.quantity) || 0), 0) : null,
      late: shipState === 'pending' && isLate(createdAt, now),
      shipState,
      labelState,
      printedAt: labelState === 'printed' ? print?.updated_at || null : null,
      trackingCode: code,
      order: o,
    };
  };

  const today = arYmd(now);
  // Si un envío se rehízo, el pendiente manda sobre los anteriores.
  const shipments = [...(ucShipments || [])].sort((a, b) => Number(lower(a.status) !== 'pending') - Number(lower(b.status) !== 'pending'));
  for (const uc of shipments) {
    const code = String(uc.tracking_code);
    const shipState = ucShipState(uc.status);
    if (!shipState) continue; // cancelado
    const ref = parseUcExternalId(uc.external_id);
    const shipDate = String(uc.ship_date || '').slice(0, 10);
    const forToday =
      shipState === 'pending' || shipDate === today || isToday(uc.created_at, now) || isToday(uc.delivered_at, now) ||
      (!!ref && !ref.exchange && isToday(orders.get(ref.orderId)?.createdAt, now));
    if (!ref) {
      if (forToday) unlinked += 1;
      continue;
    }
    if (!ref.exchange) {
      if (withLabel.has(ref.orderId)) continue;
      withLabel.add(ref.orderId);
      if (forToday) items.push(saleItem(ref.orderId, code, shipState, uc));
      continue;
    }
    if (!forToday || shipDate > today) continue; // cambio programado para otro día
    const print = prints.get(code);
    const labelState = tnLabelState(print, { tracking_code: code });
    items.push({
      channel: 'TN',
      service: 'Cambio',
      id: code,
      number: String(exchanges.get(code)?.order_number || orders.get(ref.orderId)?.number || ref.orderId),
      customer: String(uc.recipient_name || 'Sin nombre'),
      createdAt: uc.created_at,
      units: null,
      late: shipState === 'pending' && (shipDate ? shipDate < today : isLate(uc.created_at, now)),
      shipState,
      labelState,
      printedAt: labelState === 'printed' ? print?.updated_at || null : null,
      trackingCode: code,
    });
  }

  for (const o of input.orders) {
    const id = String(o.id);
    const soldToday = isToday(o.createdAt, now);
    if (withLabel.has(id) || !tnIsSameDay(o)) continue;
    const pendingInTn = tnIsPendingSameDay(o);
    if (!pendingInTn && !soldToday) continue;
    const sale = sales.get(id);
    const code = sale?.tracking_code && lower(sale.status) !== 'cancelled' ? String(sale.tracking_code) : null;
    // Con etiqueta, de otro día, y UrbanCity ya no la informa como pendiente: salió.
    if (code && ucShipments && !soldToday) continue;
    // Con etiqueta y sin respuesta de UrbanCity no sabemos si salió: queda como pendiente.
    const shipState: ShipState = pendingInTn || (code && !ucShipments) ? 'pending' : lower(o.shippingStatus) === 'delivered' ? 'delivered' : 'in_transit';
    items.push(saleItem(id, code, shipState));
  }
  return { items: sortSameDay(items), unlinked };
}
