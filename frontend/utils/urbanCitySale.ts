/** Datos para crear el envío VENTA en UrbanCity a partir de una orden de Tienda Nube. */
export function buildUrbanCitySaleBody(order: any, amountToCharge = 0): Record<string, any> {
  const a = order.shippingAddress;
  const units = (order.products || []).reduce((n: number, p: any) => n + Math.max(0, Number(p.quantity) || 0), 0);
  return {
    orderNumber: String(order.number),
    recipientName: order.customer?.name || '',
    recipientPhone: order.customer?.phone || '',
    recipientAddress: a ? [[a.address, a.number].filter(Boolean).join(' '), [a.floor, a.apartment].filter(Boolean).join(' ')].filter(Boolean).join(' ') : '',
    recipientReference: a ? [a.betweenStreets ? 'Entre ' + a.betweenStreets : '', a.locality, a.zipcode ? 'CP ' + a.zipcode : ''].filter(Boolean).join(' · ') : '',
    locality: a?.locality || '', city: a?.city || '', province: a?.province || '',
    notes: `Pedido TN #${order.number} · ${units} u.`,
    amountToCharge,
  };
}
