export enum Role {
  ADMIN = 'ADMIN',
  SELLER = 'SELLER',
  WAREHOUSE = 'WAREHOUSE',
  DEPOSITO = 'DEPOSITO',
  CUSTOMER = 'CUSTOMER',
  MARKETING = 'MARKETING'
}

export enum OrderStatus {
  DRAFT = 'Borrador',
  PENDING_ADMIN_CONFIRMATION = 'Pendiente confirmación admin',
  CONFIRMED = 'Confirmado',
  PREPARING = 'Preparando',
  PENDING_CONTROL = 'Falta controlar',
  CONTROLLED = 'Controlado',
  DISPATCHED = 'Despachado',
  CANCELLED = 'Cancelado'
}

export interface Attribute {
  id: string;
  type: 'color' | 'size';
  name: string;
  value?: string; // Hex code for colors
}

export interface ProductIntegrations {
  tiendaNube: boolean;
  mercadoLibre: boolean;
  local: boolean;
}

export interface ExternalIds {
  tiendaNube?: string; // ID del producto en TN
  tiendaNubeVariant?: string; // ID de la variante en TN
  mercadoLibre?: string; // ID del item en ML (ej: MLA...)
}

export interface Product {
  id: string;
  sku: string;
  /** SKU del artículo padre (desde backend); usado para agrupar variantes */
  base_sku?: string;
  /** ID del producto padre en products (desde backend) */
  product_id?: string;
  name: string;
  category: string;
  size: string;
  color: string;
  stock: number;
  price: number;
  description?: string;
  integrations?: ProductIntegrations;
  externalIds?: ExternalIds; // Link to external platforms
  /** Unidades por pack en venta mayorista (default 1 = solo por unidad) */
  mayorista_pack_size?: number;
  /** EAN/GTIN de la variante (talle + color) */
  barcode?: string | null;
  /** Fechas del artículo padre (desde API / inventario) */
  product_created_at?: string | null;
  product_updated_at?: string | null;
}

export interface ApiConfig {
  tiendaNube: {
    accessToken: string;
    storeId: string;
    userAgent: string; // Required by TN (Email)
  };
  mercadoLibre: {
    accessToken: string;
    userId: string;
  };
}

/** Express / transporte por donde se despachan pedidos al cliente */
export interface Transporte {
  id: string;
  name: string;
  /** Dirección donde hay que despachar el paquete (sucursal o domicilio del transporte) */
  address?: string;
}

/** Sucursal u otro punto de entrega del cliente (para elegir en el remito). */
export interface CustomerDeliveryAddress {
  id: string;
  label: string;
  address: string;
  city: string;
}

/** Datos del remitente para remitos y factura (guardado en localStorage) */
export interface RemitenteConfig {
  businessName: string;
  address?: string;
  city?: string;
  cuit?: string;
  ingresosBrutos?: string;
  inicioActividad?: string;
  email?: string;
  phone?: string;
  /** URL del logo de la empresa (para factura/remito) */
  logoUrl?: string;
  /** C.A.I. para remitos (Código de Autorización de Impresión, como en Tango) */
  caiRemito?: string;
  /** Fecha de vencimiento del C.A.I. (YYYY-MM-DD) */
  caiRemitoVencimiento?: string;
}

export interface Customer {
  id: string;
  sellerId?: string;
  /** % de comisión del vendedor asignado para este cliente. Si no se define, usa users.commission_percentage. */
  sellerCommissionPercentage?: number | null;
  userId?: string;
  name: string;
  businessName: string; // Razón Social
  email: string;
  address: string;
  city: string;
  /** CUIT/CUIL del cliente (para facturación electrónica Argentina) */
  cuit?: string;
  /** Teléfono (empresa o contacto) */
  phone?: string;
  /** Número de transporte para facturación */
  transportNumber?: string;
  /** Número de remito por cliente */
  remitoNumber?: string;
  /** Condición de venta (ej. cuenta corriente, contado) */
  saleCondition?: string;
  /** Condición de IVA (ej. Responsable Inscripto, Monotributo, Consumidor Final) */
  condicionIva?: string;
  /** Cliente del exterior — emite Factura E (WSFEX). */
  isExportClient?: boolean;
  /** Código AFIP país destino (Dst_cmp) para exportación. */
  exportDstCmp?: number;
  /** Nombre del país (referencia interna). */
  exportCountryName?: string;
  /** Identificación tributaria en el exterior (Id_impositivo). */
  foreignTaxId?: string;
  /** CUIT país cliente AFIP (alternativa a foreignTaxId). */
  exportCuitPaisCliente?: number;
  /** Transportes (express) asignados para despachar pedidos a este cliente */
  transportes?: Transporte[];
  /** Solo actualización PATCH: ids de transportes a vincular al cliente. */
  transporteIds?: string[];
  /** Sucursales u otras direcciones de entrega (además de `address` / `city` principal). */
  deliveryAddresses?: CustomerDeliveryAddress[];
  priceListId?: string;
  /** Código de cliente en sistema legacy (ej. Multimedias: 000809) */
  legacyCode?: string;
  /** Zona de cuenta corriente (ej. "01 - Caba") */
  accountZone?: string;
  /** Vendedor habitual en historial (ej. "27 - Colombo") */
  accountSellerLabel?: string;
  /** Saldo de arranque manual (cuenta corriente desde una fecha). Solo admin. */
  openingBalance?: number | null;
  /** Fecha desde la cual cuentan movimientos LupoHub (YYYY-MM-DD). */
  openingBalanceDate?: string | null;
  /** Si el CUIT figura en padrón AGIP del último período importado. */
  shouldRetainIibb?: boolean;
  /** Período AGIP (YYYYMM) usado para la validación de retención. */
  agipPadronPeriod?: string;
  /** Alícuota IIBB del padrón AGIP para el período evaluado. */
  iibbAlicuota?: number;
}

export interface OrderItem {
  productId?: string;   // id del producto (para mostrar en picking)
  variantId?: string;   // id de la variante (guardado en BD)
  quantity: number;
  picked?: number;      // Quantity prepared by warehouse
  priceAtMoment: number;
  isBackorder?: boolean;
  /** Si true, quantity está en packs (se descontarán quantity × mayoristaPackSize unidades del stock) */
  sellAsPack?: boolean;
  /** Unidades por pack en mayorista (desde backend o producto); solo relevante si sellAsPack es true */
  mayoristaPackSize?: number;
  /** Datos de display desde el backend (getOrders) */
  sku?: string;
  productName?: string;
  sizeCode?: string;
  colorName?: string;
  /** Código Tango del color (tabla colors.code), ej. 111 */
  colorCode?: string;
  /** EAN de la variante (viene en getOrders). */
  barcode?: string;
  /** Despacho de importación elegido para esta línea (varias líneas mismo SKU con distinto despacho) */
  despachoId?: string;
  /** Número de despacho (línea o, si no hay, el último del producto) */
  numeroDespacho?: string;
}

/** Factura AFIP asociada a un pedido (viene en getOrders). */
export interface OrderInvoice {
  cae: string;
  caeFchVto?: string;
  puntoVta?: number;
  cbteDesde: number;
  cbteHasta: number;
  cbteTipo: number;
  /** Fecha de emisión del comprobante (ISO); se usa para mostrar en la factura. */
  createdAt?: string;
  /** Retención/percepción AGIP guardada al emitir (si aplica). */
  agipAlicuota?: number;
  agipRetPer?: number;
  /** Factura E: moneda y datos de exportación */
  monedaId?: string;
  monedaCtz?: number;
  exportDstCmp?: number;
  exportIncoterms?: string;
  exportTipoExpo?: number;
}

export interface Order {
  id: string;
  customerId: string;
  /** Nombre del cliente (viene del backend para no depender de la lista visible) */
  customerBusinessName?: string;
  sellerId?: string | null; // null = pedido directo (cliente directo)
  /** Usuario que creó el pedido (sesión al guardar) */
  createdBy?: string;
  createdByName?: string;
  createdByRole?: string;
  /** Nombre del vendedor asignado al pedido (join server) */
  sellerName?: string;
  pickedBy?: string; // Usuario de depósito que preparó/despachó
  dispatchedAt?: string; // Fecha/hora en que se despachó
  items: OrderItem[];
  total: number;
  status: OrderStatus;
  date: string;
  /** Factura electrónica AFIP emitida para este pedido */
  invoice?: OrderInvoice;
  /** Cantidad de notas de crédito emitidas para este pedido (desde backend) */
  creditNotesCount?: number;
  /** Nota de crédito emitida sobre el total del pedido */
  creditNotesTotalCount?: number;
  /** Nota de crédito emitida sobre ítems (parcial) */
  creditNotesItemCount?: number;
  /** Suma de montos netos creditados por NC del pedido (sin IVA), todas las filas `credit_notes` del pedido. */
  creditNotesNetoCredited?: number;
  /** Cantidad de notas de débito AFIP del pedido. */
  debitNotesCount?: number;
  /**
   * NC por el total que **sigue** anulando el CAE actual del pedido (0 tras NC + nueva factura / reemisión con IIBB).
   * Si el backend no lo envía, el front asume el comportamiento antiguo (`creditNotesTotalCount`).
   */
  creditNotesActiveTotalVoidCount?: number;
  /** Última NC total: comprobante anulado + datos de la NC (para la franja “Secuencia fiscal”). */
  lastTotalCreditNoteFiscal?: {
    voidedInvoice?: { cae: string; puntoVta?: number; cbteTipo?: number; cbteDesde: number };
    creditNote: { cae: string; puntoVta: number; cbteTipo: number; cbteDesde: number };
    supersededByReinvoice?: boolean;
  };
  /** Si está archivado (oculto de la lista por defecto) */
  archived?: boolean;
  /** Cobro del pedido mayorista (cuenta corriente / saldos pendientes) */
  paymentStatus?: 'pendiente' | 'pagado';
  /** Si true, el pedido suma al saldo aunque no esté facturado (marcado desde Pedidos). */
  includeInSaldo?: boolean;
  /** Si true, este pedido no debe impactar stock (facturación administrativa). */
  noStockImpact?: boolean;
  /**
   * Venta showroom / mostrador: al crear, queda Controlado con picked=qty, pagado y stock descontado
   * (sin pasar por picking de depósito) para poder emitir AFIP de inmediato.
   */
  showroomSale?: boolean;
  /** Descontado en inventario (movimiento PEDIDO_MAYORISTA). */
  mayoristaStockApplied?: boolean;
  /** Stock ya devuelto al inventario (restauración manual o cancelación). */
  mayoristaStockRestored?: boolean;
  /** Avisos al guardar: líneas que quedaron (total o parcial) sin despacho. */
  despachoWarnings?: string[];
  /** N° de remito único asignado a este pedido (secuencia incremental que arranca en 31457). */
  remitoNumber?: number;
  /** Etiqueta opcional (p. ej. import Excel matriz: a facturar vs pendiente). */
  matrixImportLabel?: string;
  /** Pedido del showroom: se lista en "Pedidos showroom", no en Pedidos Mayoristas. */
  isShowroom?: boolean;
  /** Nota interna (sucursal, referencia) para distinguir pedidos del mismo cliente. */
  notes?: string;
  /** Lista de precios usada para armar y facturar el pedido. null = precio base. */
  priceListId?: string | null;
  /** Nombre de esa lista en el momento del pedido. */
  priceListName?: string | null;
}

/** Nota de crédito AFIP asociada a un pedido (lista desde API). */
export interface CreditNote {
  id: string;
  orderId: string;
  invoiceId: string;
  cae: string;
  caeFchVto?: string;
  puntoVta: number;
  cbteTipo: number;
  cbteDesde: number;
  cbteHasta: number;
  amountCredited: number;
  /** 'total' = NC por todo el pedido; 'item' = NC por un ítem (o varios); 'monto' = importe o porcentaje */
  scope?: 'total' | 'item' | 'monto';
  /** Índice del ítem cuando scope === 'item' (primer ítem creditado, compat) */
  itemIndex?: number;
  /** Lista de índices de ítems cuando la NC se emitió sobre varios artículos. */
  itemIndexes?: number[];
  /** Monto neto creditado por índice de ítem. */
  amountByItemIndex?: Record<number, number>;
  /** Cantidad creditada por índice de ítem (calculada por backend). */
  quantityByItemIndex?: Record<number, number>;
  /** Texto del renglón cuando la NC es por monto o porcentaje. */
  description?: string;
  createdAt?: string;
  /** Comprobante de factura que esta NC anuló (snapshot al emitir). */
  voidedInvoice?: { cae: string; puntoVta?: number; cbteTipo?: number; cbteDesde: number };
  /** True si esta NC total quedó seguida de una nueva factura en el mismo pedido (reemisión con IIBB). */
  supersededByReinvoice?: boolean;
}

/** Nota de débito AFIP asociada a un pedido (lista desde API). */
export interface DebitNote {
  id: string;
  orderId: string;
  invoiceId: string;
  cae: string;
  caeFchVto?: string;
  puntoVta: number;
  cbteTipo: number;
  cbteDesde: number;
  cbteHasta: number;
  amountDebited: number;
  agipAlicuota?: number;
  agipRetPer?: number;
  scope?: 'total' | 'item' | 'iibb' | 'monto';
  itemIndex?: number;
  itemIndexes?: number[];
  amountByItemIndex?: Record<number, number>;
  quantityByItemIndex?: Record<number, number>;
  description?: string;
  createdAt?: string;
}

export interface Visit {
  id: string;
  sellerId: string;
  customerId: string;
  date: string;
  notes: string;
  outcome: 'Sale' | 'No Sale' | 'Follow Up';
}

export interface User {
  id: string;
  name: string;
  role: Role;
  email: string;
  password?: string; // New field for authentication
  commissionPercentage?: number; // Admin configurable
  priceListId?: string;
}

export interface PriceList {
  id: string;
  name: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface UserTask {
  id: string;
  message: string;
  assignedToEmail: string;
  createdByEmail: string;
  expiresAt: string;
  createdAt?: string;
}

export interface ArielIdea {
  id: string;
  text: string;
  createdAt?: string;
  updatedAt?: string;
}

/** Pago / recibo cargado para un cliente (cuenta corriente). */
export interface Payment {
  id: string;
  source?: 'system' | 'imported';
  importedLineOrder?: number;
  customerId: string;
  customerBusinessName?: string;
  sellerId?: string;
  sellerName?: string;
  orderId?: string;
  orderIds?: string[];
  invoiceId?: string;
  invoiceIds?: string[];
  /** Facturas imputadas: monto de este recibo + saldo que aún debe la factura. */
  invoiceLinks?: Array<{
    invoiceId: string;
    label: string;
    amountApplied: number;
    invoiceOutstanding: number;
  }>;
  /** Pedidos sin factura imputados. */
  orderLinks?: Array<{
    orderId: string;
    label: string;
    amountApplied: number;
    orderOutstanding: number;
  }>;
  receiptNumber: string;
  date: string; // YYYY-MM-DD
  amount: number;
  /** Retenciones incluidas en el total del recibo (ganancias, IVA, IIBB, etc.). */
  retentionAmount?: number;
  /** Cargo banco: transferencia | echeq | efectivo | deposito */
  paymentMethod?: 'transferencia' | 'echeq' | 'efectivo' | 'deposito' | string;
  notes?: string;
  createdAt?: string;
  invoice?: { puntoVta?: number; cbteTipo?: number; cbteDesde?: number };
}