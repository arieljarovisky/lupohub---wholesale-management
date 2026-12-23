/** Reglas puras de "Envíos del día" (sin red ni base de datos). */

export type LabelState = 'printed' | 'unprinted' | 'unconfirmed' | 'not_ready';

export type SameDayService = 'Flex' | 'Express' | 'Turbo';

export type SameDayItem = {
  channel: 'ML' | 'TN';
  service: SameDayService;
  /** ML: id del envío. TN: id de la orden. */
  id: string;
  number: string;
  customer: string;
  createdAt: string;
  units: number;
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
