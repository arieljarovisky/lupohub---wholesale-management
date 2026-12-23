/** Reglas puras de "Envíos del día" (sin red ni base de datos). */

export type LabelState = 'printed' | 'unprinted' | 'unconfirmed' | 'not_ready';

export type SameDayService = 'Flex' | 'Express' | 'Turbo' | 'Cambio';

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
  labelState: LabelState;
  labelDetail?: string | null;
  printedAt?: string | null;
  trackingCode?: string | null;
  order?: any;
};

const arYmd = (d: Date): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

export function isLate(createdAt: string, now: Date): boolean {
  const d = new Date(createdAt);
  return !Number.isNaN(d.getTime()) && arYmd(d) < arYmd(now);
}

/** Lo vendido antes de hoy primero; dentro de cada grupo, lo más viejo primero. */
export function sortSameDay(items: SameDayItem[]): SameDayItem[] {
  return [...items].sort(
    (a, b) => Number(b.late) - Number(a.late) || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
}

const lower = (v: unknown) => String(v ?? '').trim().toLowerCase();

export const mlLogisticType = (shipment: any): string => lower(shipment?.logistic?.type || shipment?.logistic_type);

const ML_LEFT_SUBSTATUS = new Set(['picked_up', 'dropped_off', 'in_hub', 'authorized_by_carrier', 'in_packing_list']);

/** El envío ya no va a volver a interesar: no es Flex, o ya salió / se canceló. */
export function mlShipmentIsDone(shipment: any): boolean {
  const type = mlLogisticType(shipment);
  if (type && type !== 'self_service') return true;
  return ['shipped', 'delivered', 'not_delivered', 'cancelled'].includes(lower(shipment?.status));
}

/** Estado de la etiqueta de un envío Flex pendiente; null si no va en la lista. */
export function mlLabelState(shipment: any): LabelState | null {
  if (mlLogisticType(shipment) !== 'self_service' || mlShipmentIsDone(shipment)) return null;
  const status = lower(shipment?.status);
  const sub = lower(shipment?.substatus);
  if (status === 'pending' || status === 'handling') return 'not_ready';
  if (status !== 'ready_to_ship') return 'unconfirmed';
  if (ML_LEFT_SUBSTATUS.has(sub)) return null;
  if (sub === 'printed') return 'printed';
  if (sub === 'ready_to_print') return 'unprinted';
  return 'unconfirmed';
}

/** `order` viene de mapTiendaNubeOrder. */
export function tnIsPendingSameDay(order: any): boolean {
  return (
    order?.hasExpressShipping === true &&
    order.isPaid === true &&
    lower(order.status) !== 'cancelled' &&
    !['shipped', 'delivered'].includes(lower(order.shippingStatus))
  );
}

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

/**
 * Pendientes de Tienda Nube. Al cargarle el seguimiento, Tienda Nube marca la orden como enviada aunque el
 * paquete siga acá; por eso, si hay etiqueta, manda UrbanCity: "pending" es que todavía no salió.
 * `ucPending` es null si no se pudo consultar UrbanCity.
 */
export function buildTnItems(input: {
  orders: any[];
  ucPending: UcShipment[] | null;
  sales: Map<string, any>;
  exchanges: Map<string, any>;
  prints: Map<string, any>;
  now: Date;
}): { items: SameDayItem[]; unlinked: number } {
  const { ucPending, sales, exchanges, prints, now } = input;
  const orders = new Map(input.orders.map((o) => [String(o.id), o]));
  const items: SameDayItem[] = [];
  const withLabel = new Set<string>();
  let unlinked = 0;

  const saleItem = (orderId: string, code: string | null, uc?: UcShipment): SameDayItem => {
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
      late: isLate(createdAt, now),
      labelState,
      printedAt: labelState === 'printed' ? print?.updated_at || null : null,
      trackingCode: code,
      order: o,
    };
  };

  for (const uc of ucPending || []) {
    const code = String(uc.tracking_code);
    const ref = parseUcExternalId(uc.external_id);
    if (!ref) {
      unlinked += 1;
      continue;
    }
    if (!ref.exchange) {
      if (withLabel.has(ref.orderId)) continue;
      withLabel.add(ref.orderId);
      items.push(saleItem(ref.orderId, code, uc));
      continue;
    }
    const shipDate = String(uc.ship_date || '').slice(0, 10);
    if (shipDate > arYmd(now)) continue; // cambio programado para otro día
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
      late: shipDate ? shipDate < arYmd(now) : isLate(uc.created_at, now),
      labelState,
      printedAt: labelState === 'printed' ? print?.updated_at || null : null,
      trackingCode: code,
    });
  }

  for (const o of input.orders) {
    const id = String(o.id);
    if (withLabel.has(id) || !tnIsPendingSameDay(o)) continue;
    const sale = sales.get(id);
    const code = sale?.tracking_code && lower(sale.status) !== 'cancelled' ? String(sale.tracking_code) : null;
    // Tiene etiqueta y UrbanCity ya no la da como pendiente: salió.
    if (code && ucPending) continue;
    items.push(saleItem(id, code));
  }
  return { items: sortSameDay(items), unlinked };
}
