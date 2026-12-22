/** Cuentas que ven el resumen de precios ML / TN en el inventario. */
const ALLOWED_EMAILS = ['ariel@lupo.ar', 'trinidad@lupo.ar'];

export function canViewInventoryChannelPrices(email: unknown): boolean {
  const normalized = String(email || '').trim().toLowerCase();
  return normalized.length > 0 && ALLOWED_EMAILS.includes(normalized);
}
