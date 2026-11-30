import { Router } from 'express';
import {
  getOrders,
  getLinkableOrdersForPayment,
  createOrder,
  markShowroomReady,
  updateOrderStatus,
  scanOrderAssembly,
  getOrderAssemblyState,
  resetOrderAssembly,
  getAssemblyQueue,
  updateOrder,
  deleteOrder,
  archiveOrder,
  getOrderInvoice,
  recalculateStoredInvoiceAgip,
  reemitirFacturaConAgip,
  emitirFactura,
  getOrderCreditNotes,
  emitirNotaCredito,
  getOrderDebitNotes,
  emitirNotaDebito,
  patchOrderPaymentStatus,
  patchOrderIncludeInSaldo,
  applyMayoristaStockDeduction,
  restoreMayoristaStockDeduction,
  exportTopWholesaleProductsMetricsXlsx,
  getOrderItemsMissingDespacho,
  assignDespachosToOrderItems,
  assignRemitoNumber,
  importOrdersFromMatrix,
} from '../controllers/orders.controller';
import { optionalAuthMiddleware, authMiddleware, adminOrDepositoMiddleware } from '../middleware/auth';

const router = Router();
router.use(optionalAuthMiddleware);

router.get('/', getOrders);
router.get('/linkable-for-payment', authMiddleware, getLinkableOrdersForPayment);
router.get('/assembly-queue', authMiddleware, adminOrDepositoMiddleware, getAssemblyQueue);
router.post('/import-matrix', authMiddleware, importOrdersFromMatrix);
router.post('/', createOrder);
router.post('/:id/mark-showroom-ready', authMiddleware, markShowroomReady);
router.patch('/:id/payment-status', authMiddleware, patchOrderPaymentStatus);
router.patch('/:id/include-in-saldo', authMiddleware, patchOrderIncludeInSaldo);
router.post('/:id/apply-mayorista-stock', authMiddleware, applyMayoristaStockDeduction);
router.post('/:id/restore-mayorista-stock', authMiddleware, restoreMayoristaStockDeduction);
router.patch('/:id/status', authMiddleware, updateOrderStatus);
router.post('/:id/assembly-scan', authMiddleware, adminOrDepositoMiddleware, scanOrderAssembly);
router.post('/:id/assembly-reset', authMiddleware, adminOrDepositoMiddleware, resetOrderAssembly);
router.get('/:id/assembly-state', authMiddleware, adminOrDepositoMiddleware, getOrderAssemblyState);
router.put('/:id', updateOrder);
router.patch('/:id/archive', authMiddleware, archiveOrder);
router.delete('/:id', authMiddleware, deleteOrder);
router.get('/:id/invoice', getOrderInvoice);
router.post('/:id/invoice/recalculate-agip', authMiddleware, recalculateStoredInvoiceAgip);
router.post('/:id/invoice/reemitir-con-agip', authMiddleware, reemitirFacturaConAgip);
router.get('/:id/credit-notes', getOrderCreditNotes);
router.post('/:id/emitir-factura', authMiddleware, emitirFactura);
router.post('/:id/emitir-nota-credito', authMiddleware, emitirNotaCredito);
router.get('/:id/debit-notes', getOrderDebitNotes);
router.post('/:id/emitir-nota-debito', authMiddleware, emitirNotaDebito);
router.get('/:id/items-missing-despacho', getOrderItemsMissingDespacho);
router.put('/:id/assign-despachos', authMiddleware, assignDespachosToOrderItems);
router.post('/:id/remito-number/assign', assignRemitoNumber);
router.get('/metrics/top-products/export', authMiddleware, exportTopWholesaleProductsMetricsXlsx);

export default router;
