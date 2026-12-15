/**
 * Exportación de pedidos mayorista a Excel con el mismo formato que la planilla de carga:
 * Código | Color | una columna por talle | Total.
 * Con `includePrices`: además Precio (unitario) e Importe de cada fila.
 */
import ExcelJS from 'exceljs';
import type { Order, OrderItem, Product } from '../types';
import { enrichOrderItem } from './wholesaleInvoiceHtml';
import { codigoTalleParaSku, labelTalle, sortOrderFormSizeCodes } from './tallesTango';
import { articleCodeForOrderRow, resolveDisplayArticleCode } from './articleCodeUtils';
import { tryYmdArgentina } from './formatDate';

const BORDER = { style: 'thin' as const, color: { argb: 'FF000000' } };
const ALL_BORDERS = { top: BORDER, left: BORDER, bottom: BORDER, right: BORDER };
const ARTICLE_TOP_BORDER = { style: 'medium' as const, color: { argb: 'FF000000' } };
const HEADER_FILL = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFD9D9D9' } };
/** Cantidades: enteros sin decimales (evita 2,0 en Numbers/Excel AR). */
const QTY_FMT = '0';
/** Importes: dos decimales, sumables en Excel. */
const MONEY_FMT = '#,##0.00';

/** Código de talle numérico (130, 140…) desde el ítem o el SKU de la variante. */
function sizeCodeForItem(item: OrderItem): string {
  const direct = String(item.sizeCode ?? '').trim();
  if (direct) {
    const numLead = direct.match(/^(\d{1,3})\b/);
    if (numLead) return numLead[1];
    const fromName = codigoTalleParaSku(direct);
    if (fromName) return fromName;
  }
  const sku = String(item.sku ?? '').trim();
  const parts = sku.split('-').filter(Boolean);
  if (parts.length >= 3 && /^\d{1,3}$/.test(parts[1])) return parts[1];
  if (sku && !sku.includes('-')) {
    const digits = sku.replace(/\D/g, '');
    if (digits.length >= 11 && digits.length <= 17) return digits.slice(-6, -3);
  }
  return direct.toUpperCase();
}

/** Código de artículo como se ve en la planilla de carga (ej. 0127501). */
function articleCodeForItem(item: OrderItem, products: Product[]): string {
  const variantId = item.variantId ?? item.productId;
  const p = variantId ? products.find((x) => x.id === variantId) : undefined;
  const base = String((p as { base_sku?: string } | undefined)?.base_sku ?? '').trim();
  if (base) return resolveDisplayArticleCode(base);
  const sku = String(p?.sku ?? item.sku ?? '').trim();
  return articleCodeForOrderRow(undefined, sku) || resolveDisplayArticleCode(sku) || sku;
}

/** Color como en la planilla: "111 - Blanco". */
function colorCellForItem(item: OrderItem): string {
  const code = String(item.colorCode ?? '').trim();
  const name = String(item.colorName ?? '').trim();
  if (code && name && name !== code) return `${code} - ${name}`;
  return name || code || '—';
}

/** Misma regla que factura/AFIP: post-picking usa pickeado si hay; si picked=0, la cantidad pedida. */
function lineQuantity(item: OrderItem, order: Order): number {
  const q = Number(item.quantity) || 0;
  const postPicking =
    !order.noStockImpact &&
    ['Falta controlar', 'Controlado', 'Despachado'].includes(String(order.status || ''));
  if (!postPicking) return q;
  const picked = Math.max(0, Number(item.picked) || 0);
  return picked > 0 ? Math.min(q, picked) : q;
}

function formatShortDateHeader(dateStr: string): string {
  const ymd = tryYmdArgentina(dateStr);
  if (!ymd) return dateStr || '';
  const [y, m, d] = ymd.split('-');
  return `${Number(d)}/${Number(m)}/${y.slice(-2)}`;
}

export type BuildOrderExportSheetOptions = {
  products: Product[];
  /** Si true, agrega columnas Precio (unitario) e Importe. */
  includePrices?: boolean;
  /** Ya no se usa; se mantiene por compatibilidad. */
  orderNetoFromItems?: (order: Order) => number;
};

type MatrixRow = {
  articleCode: string;
  productName: string;
  color: string;
  qtyBySize: Map<string, number>;
  /** Suma de cantidad × precio unitario de las líneas de esta fila. */
  amount: number;
  /** Precios unitarios distintos (redondeados a 2 decimales) presentes en la fila. */
  unitPrices: Set<number>;
};

export async function addOrderExportWorksheet(
  workbook: ExcelJS.Workbook,
  order: Order,
  sheetName: string,
  options: BuildOrderExportSheetOptions
): Promise<void> {
  const { products, includePrices = false } = options;
  const ws = workbook.addWorksheet(sheetName.slice(0, 31), {
    views: [{ state: 'frozen', xSplit: 2, ySplit: 1 }],
  });

  // Agrupar ítems en filas artículo + color con cantidades por talle (igual que la planilla).
  const rowsByKey = new Map<string, MatrixRow>();
  const usedSizes = new Set<string>();
  for (const raw of order.items) {
    const item = enrichOrderItem(raw, products);
    const qty = Math.max(0, Math.round(lineQuantity(item, order)));
    if (qty <= 0) continue;
    const sizeCode = sizeCodeForItem(item);
    if (!sizeCode) continue;
    const articleCode = articleCodeForItem(item, products);
    const color = colorCellForItem(item);
    const key = `${articleCode}__${color.toLowerCase()}`;
    let row = rowsByKey.get(key);
    if (!row) {
      row = {
        articleCode,
        productName: String(item.productName ?? '').trim(),
        color,
        qtyBySize: new Map(),
        amount: 0,
        unitPrices: new Set(),
      };
      rowsByKey.set(key, row);
    }
    row.qtyBySize.set(sizeCode, (row.qtyBySize.get(sizeCode) || 0) + qty);
    const unit = Math.round(Number(item.priceAtMoment ?? 0) * 100) / 100;
    row.unitPrices.add(unit);
    row.amount = Math.round((row.amount + Math.round(qty * unit * 100) / 100) * 100) / 100;
    usedSizes.add(sizeCode);
  }

  const sizeCols = [...usedSizes].sort(sortOrderFormSizeCodes);
  const matrixRows = [...rowsByKey.values()].sort((a, b) => {
    const byCode = a.articleCode.localeCompare(b.articleCode, undefined, { numeric: true, sensitivity: 'base' });
    if (byCode !== 0) return byCode;
    return a.color.localeCompare(b.color, undefined, { numeric: true, sensitivity: 'base' });
  });

  const firstSizeCol = 3;
  const totalCol = firstSizeCol + sizeCols.length;
  const priceCol = includePrices ? totalCol + 1 : 0;
  const amountCol = includePrices ? totalCol + 2 : 0;
  const metaCol = includePrices ? amountCol + 1 : totalCol + 1;

  ws.columns = [
    { width: 14 },
    { width: 26 },
    ...sizeCols.map(() => ({ width: 9 })),
    { width: 10 },
    ...(includePrices ? [{ width: 14 }, { width: 16 }] : []),
    { width: 16 },
  ];

  const styleRow = (row: ExcelJS.Row, opts: { bold?: boolean; fill?: boolean; topThick?: boolean }) => {
    for (let col = 1; col <= metaCol; col++) {
      const cell = row.getCell(col);
      cell.border = opts.topThick ? { ...ALL_BORDERS, top: ARTICLE_TOP_BORDER } : ALL_BORDERS;
      const isMoney = includePrices && (col === priceCol || col === amountCol);
      cell.alignment = {
        vertical: 'middle',
        horizontal: col <= 2 ? 'left' : isMoney ? 'right' : 'center',
        wrapText: true,
      };
      if (opts.bold) cell.font = { bold: true };
      if (opts.fill) cell.fill = HEADER_FILL;
      if (col >= firstSizeCol && col <= totalCol) cell.numFmt = QTY_FMT;
      if (isMoney) cell.numFmt = MONEY_FMT;
    }
  };

  const dateLabel = formatShortDateHeader(order.date);
  const noteLabel = String(order.notes ?? '').trim();
  const header = ws.addRow([
    'Código',
    'Color',
    ...sizeCols.map((c) => labelTalle(c) || c),
    'Total',
    ...(includePrices ? ['Precio', 'Importe'] : []),
    noteLabel || dateLabel,
  ]);
  styleRow(header, { bold: true, fill: true });
  for (let col = 1; col <= metaCol; col++) {
    header.getCell(col).alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  }
  if (includePrices) {
    const listName = String(order.priceListName ?? '').trim();
    header.getCell(priceCol).note = listName
      ? `Precio unitario del pedido (lista: ${listName}).`
      : 'Precio unitario del pedido.';
  }

  const totalsBySize = new Map<string, number>();
  let grandTotal = 0;
  let grandAmount = 0;
  let prevArticle: string | null = null;

  matrixRows.forEach((mr, idx) => {
    const isFirstOfArticle = mr.articleCode !== prevArticle;
    prevArticle = mr.articleCode;
    let rowTotal = 0;
    const sizeValues = sizeCols.map((c) => {
      const q = mr.qtyBySize.get(c) || 0;
      rowTotal += q;
      if (q > 0) totalsBySize.set(c, (totalsBySize.get(c) || 0) + q);
      return q > 0 ? q : '';
    });
    grandTotal += rowTotal;
    grandAmount = Math.round((grandAmount + mr.amount) * 100) / 100;
    const unitPrice =
      mr.unitPrices.size === 1
        ? [...mr.unitPrices][0]
        : rowTotal > 0
          ? Math.round((mr.amount / rowTotal) * 100) / 100
          : '';

    const row = ws.addRow([
      isFirstOfArticle ? mr.articleCode : '',
      mr.color,
      ...sizeValues,
      rowTotal,
      ...(includePrices ? [unitPrice, mr.amount] : []),
      idx === 0 && noteLabel ? dateLabel : '',
    ]);
    styleRow(row, { topThick: isFirstOfArticle && idx > 0 });
    row.getCell(totalCol).font = { bold: true };
    if (includePrices) {
      row.getCell(amountCol).font = { bold: true };
      if (mr.unitPrices.size > 1) {
        row.getCell(priceCol).note = 'Hay talles con distinto precio. El importe es la suma exacta de cada línea.';
      }
    }
    if (isFirstOfArticle) {
      row.getCell(1).font = { bold: true };
      if (mr.productName) row.getCell(1).note = mr.productName;
    }
  });

  const totalRow = ws.addRow([
    'TOTAL',
    '',
    ...sizeCols.map((c) => totalsBySize.get(c) || ''),
    grandTotal,
    ...(includePrices ? ['', grandAmount] : []),
    '',
  ]);
  styleRow(totalRow, { bold: true, fill: true, topThick: true });
}

async function downloadWorkbook(workbook: ExcelJS.Workbook, filename: string): Promise<void> {
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export async function downloadOneOrderExcel(
  order: Order,
  options: BuildOrderExportSheetOptions & { sheetName: string; filename: string }
): Promise<void> {
  const wb = new ExcelJS.Workbook();
  await addOrderExportWorksheet(wb, order, options.sheetName, options);
  await downloadWorkbook(wb, options.filename);
}

export async function downloadOrdersExcel(
  orders: Order[],
  options: BuildOrderExportSheetOptions & {
    sheetNameForOrder: (order: Order, index: number) => string;
    filename: string;
  }
): Promise<void> {
  const wb = new ExcelJS.Workbook();
  const used = new Set<string>();
  for (let i = 0; i < orders.length; i++) {
    const order = orders[i];
    let name = options.sheetNameForOrder(order, i).slice(0, 31);
    if (used.has(name)) name = `${name.slice(0, 28)}_${i}`.slice(0, 31);
    used.add(name);
    await addOrderExportWorksheet(wb, order, name, options);
  }
  await downloadWorkbook(wb, options.filename);
}
