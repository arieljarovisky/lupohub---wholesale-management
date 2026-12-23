import { Router } from 'express';
import {
  getIntegrationStatus,
  getMercadoLibreAuthUrl,
  handleMercadoLibreCallback,
  getTiendaNubeAuthUrl,
  handleTiendaNubeCallback,
  syncProductsFromTiendaNube,
  normalizeSizesInTiendaNube,
  normalizeColorsInTiendaNube,
  syncSkusToTiendaNube,
  disconnectIntegration,
  testMercadoLibreConnection,
  syncProductsFromMercadoLibre,
  debugMercadoLibreItem,
  handleTiendaNubeWebhook,
  handleMercadoLibreWebhook,
  syncAllStockToTiendaNube,
  syncAllStockToMercadoLibre,
  getTiendaNubeStockSyncStatus,
  getMercadoLibreStockSyncStatus,
  exportStockSyncFailuresXlsx,
  syncSelectedStockToTiendaNube,
  syncSelectedStockToMercadoLibre,
  syncAllStockFromMercadoLibre,
  runAutoSyncMLtoTN,
  getMlTnSyncIssues,
  importStockFromMercadoLibre,
  getTiendaNubeOrders,
  assignTiendaNubeExpressTracking,
  updateTiendaNubeExpressTrackingStatus,
  getTiendaNubeStock,
  getTiendaNubeStockTotals,
  getTiendaNubeProductVariants,
  getTiendaNubeStoreLinks,
  getMercadoLibreOrders,
  getMercadoLibreQuestions,
  getMercadoLibreStock,
  getMercadoLibreStockTotals,
  getMercadoLibreItemVariations,
  getVariantExternalStocks,
  getMLAutoMessageConfig,
  saveMLAutoMessageConfig,
  getMLQuestionsAiConfig,
  saveMLQuestionsAiConfig,
  processMLQuestionsAi,
  suggestMLQuestionAi,
  answerMLQuestion,
  rejectMLQuestionSuggestion,
  getMLQuestionsAiMetrics,
  importProductFromMercadoLibre,
  importProductFromTiendaNube,
  createTiendaNubeProduct,
  duplicateTiendaNubeProduct,
  testTiendaNubeOrder,
  syncTiendaNubeOrdersFromDate,
  syncMercadoLibreOrdersFromDate,
  testMercadoLibreOrder,
  invoiceTiendaNubeOrdersBulk,
  invoiceMercadoLibreOrdersBulk,
  getExternalInvoicesHistory,
  getExternalInvoicePrintData,
  emitirNotaCreditoExternalInvoice,
  getMercadoLibreProductAdsAdvertisers,
  getMercadoLibreProductAdsCampaigns,
  getMercadoLibreProductAdsAds,
  getMercadoLibreBrandAdsAdvertisers,
  getMercadoLibreBrandAdsCampaigns,
  getMercadoLibreDisplayAdsAdvertisers,
  getMercadoLibreDisplayAdsCampaigns
} from '../controllers/integrations.controller';
import { createMercadoLibreVariants, previewMercadoLibreVariants } from '../controllers/mlVariantCreate.controller';
import { exportMercadolibrePublicationsXlsx } from '../controllers/mercadolibrePublicationsExport.controller';
import { exportMercadoLibreToTiendaNube } from '../controllers/mlToTiendaNubeExport.controller';
import {
  previewTiendaNubeToMercadoLibre,
  publishTiendaNubeToMercadoLibre
} from '../controllers/tnToMercadoLibrePublish.controller';
import { getVariantChannelPrices, bulkUpdateChannelPrices, clearTiendaNubePromotionalPrices } from '../controllers/channelPrices.controller';
import { getChannelMargins, exportChannelMarginsXlsx, getChannelPriceSummary } from '../controllers/channelMargins.controller';
import {
  exportMlPeriodProfitXlsx,
  getMlPeriodInvoice,
  getMlPeriodProfit,
  putMlPeriodInvoice,
} from '../controllers/mlPeriodProfit.controller';
import { exportTiendaNubeSalesReportXlsx } from '../controllers/tiendanubeSalesReport.controller';
import { exportTiendaNubeProductsCsv } from '../controllers/tiendanubeProductsCsvExport.controller';
import { exportMercadoLibreSalesReportXlsx } from '../controllers/mercadolibreSalesReport.controller';
import { exportMarketingTopProductsXlsx } from '../controllers/marketingTopProductsExport.controller';
import { getMercadoLibreReviews, exportMercadoLibreReviewsXlsx, exportMercadoLibreReviewsTiendaNubeCsv } from '../controllers/mercadolibreReviews.controller';
import {
  listTiendaNubeCategoryMatches,
  downloadTiendaNubeCategoryImagesZip,
} from '../controllers/tiendanubeCategoryImages.controller';
import {
  getTiendaNubeProductImagesEndpoint,
  previewTiendaNubeImageMatchesEndpoint,
  saveTiendaNubeProductImagesEndpoint,
  uploadTnProductImagesMiddleware,
} from '../controllers/tiendanubeProductImages.controller';
import { getTiendaNubeCatalog } from '../controllers/tiendanubeCatalog.controller';
import { getShowroomPriceList, lookupShowroomPrice } from '../controllers/showroomPriceList.controller';
import {
  getTiendaNubeCatalogConfig,
  saveTiendaNubeCatalogConfig,
} from '../controllers/tiendanubeCatalogConfig.controller';
import {
  getTiendaNubeExpressTrackingPageConfig,
  saveTiendaNubeExpressTrackingPageConfig,
} from '../controllers/tiendanubeExpressTrackingPage.controller';
import {
  getLupoWebhookConfigEndpoint,
  saveLupoWebhookConfigEndpoint,
  testLupoWebhookEndpoint,
  syncLupoShopMlStockToShopEndpoint,
} from '../controllers/lupoWebhookSettings.controller';
import { scanMercadoLibreLabel, getMercadoLibreShipmentLabelPdf } from '../controllers/mercadolibreLabelScan.controller';
import { getMercadoLibreLabelsPdf, getSameDayShipments, setTiendaNubeLabelPrinted } from '../controllers/sameDayShipments.controller';
import { authMiddleware, adminOrDepositoMiddleware, marketingAdsAccessMiddleware } from '../middleware/auth';
import { getUrbanCityLocalities, listUrbanCityExchanges, countUrbanCityExchanges, createUrbanCityExchange, getUrbanCityShipment, getUrbanCityShipmentPdf, cancelUrbanCityShipment, listUrbanCitySales, ensureUrbanCitySale, getUrbanCityLabelsPdf } from '../controllers/urbancityExchange.controller';
import {
  disconnectGoogleAdsEndpoint,
  disconnectMetaAdsEndpoint,
  getAdsIntegrationsStatus,
  getGoogleAdsCampaignsEndpoint,
  getGoogleAdsConfigEndpoint,
  getMetaAdsCampaignsEndpoint,
  getMetaAdSetsEndpoint,
  getMetaAdsForAdSetEndpoint,
  getMetaAdsConfigEndpoint,
  saveGoogleAdsConfigEndpoint,
  saveMetaAdsConfigEndpoint
} from '../controllers/adsIntegrations.controller';

import { createMlAdsChangeNote, getMlAdsChangeLog, runMlAdsChangeCheck } from '../controllers/mlAdsChangeLog.controller';

const router = Router();

router.get('/status', getIntegrationStatus);

// LupoShop (stubs: integración removida; evita 404 en Settings)
router.get('/luposhop/webhook-config', authMiddleware, getLupoWebhookConfigEndpoint);
router.post('/luposhop/webhook-config', authMiddleware, saveLupoWebhookConfigEndpoint);
router.post('/luposhop/webhook-test', authMiddleware, testLupoWebhookEndpoint);
router.post('/luposhop/sync-ml-stock-to-shop', authMiddleware, syncLupoShopMlStockToShopEndpoint);

// Mercado Libre
router.get('/mercadolibre/auth', getMercadoLibreAuthUrl);
router.get('/mercadolibre/callback', handleMercadoLibreCallback);
router.get('/mercadolibre/test', testMercadoLibreConnection);
router.get('/mercadolibre/debug', debugMercadoLibreItem);
router.get('/mercadolibre/orders', getMercadoLibreOrders);
router.get('/mercadolibre/label-scan', authMiddleware, adminOrDepositoMiddleware, scanMercadoLibreLabel);
router.get('/mercadolibre/shipments/:shipmentId/label', authMiddleware, adminOrDepositoMiddleware, getMercadoLibreShipmentLabelPdf);
router.get('/same-day-shipments', authMiddleware, adminOrDepositoMiddleware, getSameDayShipments);
router.post('/same-day-shipments/mercadolibre/labels-pdf', authMiddleware, adminOrDepositoMiddleware, getMercadoLibreLabelsPdf);
router.put('/same-day-shipments/tiendanube/:orderId/printed', authMiddleware, adminOrDepositoMiddleware, setTiendaNubeLabelPrinted);
router.get('/mercadolibre/questions', getMercadoLibreQuestions);
router.get('/mercadolibre/reviews', authMiddleware, getMercadoLibreReviews);
router.get('/mercadolibre/reviews-export', authMiddleware, exportMercadoLibreReviewsXlsx);
router.get('/mercadolibre/reviews-export-tiendanube', authMiddleware, exportMercadoLibreReviewsTiendaNubeCsv);
router.get('/mercadolibre/stock', getMercadoLibreStock);
router.get('/mercadolibre/stock/totals', getMercadoLibreStockTotals);
/** Métricas Mercado Ads (Product Ads): anunciantes, campañas y anuncios por publicación. */
router.get('/mercadolibre/product-ads/advertisers', getMercadoLibreProductAdsAdvertisers);
router.get('/mercadolibre/product-ads/campaigns', getMercadoLibreProductAdsCampaigns);
router.get('/mercadolibre/product-ads/ads', getMercadoLibreProductAdsAds);
/** Historial de cambios de Product Ads (detectados automáticamente + notas manuales). */
router.get('/mercadolibre/product-ads/changes', authMiddleware, getMlAdsChangeLog);
router.post('/mercadolibre/product-ads/changes/check', authMiddleware, runMlAdsChangeCheck);
router.post('/mercadolibre/product-ads/changes/notes', authMiddleware, createMlAdsChangeNote);
router.get('/mercadolibre/brand-ads/advertisers', getMercadoLibreBrandAdsAdvertisers);
router.get('/mercadolibre/brand-ads/campaigns', getMercadoLibreBrandAdsCampaigns);
router.get('/mercadolibre/display-ads/advertisers', getMercadoLibreDisplayAdsAdvertisers);
router.get('/mercadolibre/display-ads/campaigns', getMercadoLibreDisplayAdsCampaigns);
/** Excel: publicaciones ML + precio mayorista + último FOB por variante (requiere login). */
router.get('/mercadolibre/publications-export', authMiddleware, exportMercadolibrePublicationsXlsx);
router.get('/mercadolibre/sales-report-export', authMiddleware, exportMercadoLibreSalesReportXlsx);
router.get('/mercadolibre/items/:itemId/variations', getMercadoLibreItemVariations);
router.get('/mercadolibre/variant-create-preview', authMiddleware, previewMercadoLibreVariants);
router.post('/mercadolibre/variants', authMiddleware, adminOrDepositoMiddleware, createMercadoLibreVariants);
router.post('/variant-external-stocks', getVariantExternalStocks);
router.post('/variant-channel-prices', authMiddleware, getVariantChannelPrices);
router.get('/channel-price-summary', authMiddleware, getChannelPriceSummary);
router.post('/variant-channel-prices/bulk', authMiddleware, bulkUpdateChannelPrices);
router.post('/tiendanube/clear-promotional-prices', authMiddleware, adminOrDepositoMiddleware, clearTiendaNubePromotionalPrices);
router.get('/channel-margins', authMiddleware, getChannelMargins);
router.get('/channel-margins/export', authMiddleware, exportChannelMarginsXlsx);
router.get('/channel-margins/ml-invoice', authMiddleware, getMlPeriodInvoice);
router.put('/channel-margins/ml-invoice', authMiddleware, putMlPeriodInvoice);
router.get('/channel-margins/ml-period', authMiddleware, getMlPeriodProfit);
router.get('/channel-margins/ml-period/export', authMiddleware, exportMlPeriodProfitXlsx);
router.get('/mercadolibre/auto-message', getMLAutoMessageConfig);
router.post('/mercadolibre/auto-message', saveMLAutoMessageConfig);
router.get('/mercadolibre/questions-ai', authMiddleware, getMLQuestionsAiConfig);
router.post('/mercadolibre/questions-ai', authMiddleware, saveMLQuestionsAiConfig);
router.post('/mercadolibre/questions-ai/process', authMiddleware, processMLQuestionsAi);
router.post('/mercadolibre/questions-ai/suggest', authMiddleware, suggestMLQuestionAi);
router.post('/mercadolibre/questions-ai/answer', authMiddleware, answerMLQuestion);
router.post('/mercadolibre/questions-ai/reject', authMiddleware, rejectMLQuestionSuggestion);
router.get('/mercadolibre/questions-ai/metrics', authMiddleware, getMLQuestionsAiMetrics);
router.post('/mercadolibre/sync', syncProductsFromMercadoLibre);
router.post('/mercadolibre/sync-stock', syncAllStockToMercadoLibre);
router.get('/mercadolibre/sync-stock/status', getMercadoLibreStockSyncStatus);
router.get('/stock-sync/failures-export', exportStockSyncFailuresXlsx);
router.post('/mercadolibre/sync-stock-selected', syncSelectedStockToMercadoLibre);
router.post('/mercadolibre/sync-from-ml', syncAllStockFromMercadoLibre);
router.post('/mercadolibre/import-stock', importStockFromMercadoLibre);
router.post('/mercadolibre/import-product', importProductFromMercadoLibre);
router.post('/mercadolibre/export-to-tiendanube', authMiddleware, exportMercadoLibreToTiendaNube);
router.post('/mercadolibre/sync-ml-to-tn', (req, res) => runAutoSyncMLtoTN().then(r => res.json({ message: 'ML → TN ejecutado', ...r })).catch(e => res.status(500).json({ message: e.message })));
router.get('/mercadolibre/sync-issues', authMiddleware, getMlTnSyncIssues);
router.post('/mercadolibre/webhook', handleMercadoLibreWebhook);
/** Descontar stock de ventas ML desde una fecha (ej. fromDate=2026-03-09). Idempotente. */
router.post('/mercadolibre/sync-orders-from-date', authMiddleware, syncMercadoLibreOrdersFromDate);
router.get('/mercadolibre/sync-orders-from-date', authMiddleware, syncMercadoLibreOrdersFromDate);
/** Probar descuento de stock por una orden ML: POST { "orderId": "200..." } o GET ?orderId=200... (requiere login) */
router.post('/mercadolibre/test-order', authMiddleware, testMercadoLibreOrder);
router.get('/mercadolibre/test-order', authMiddleware, testMercadoLibreOrder);
router.post('/mercadolibre/invoice-bulk', authMiddleware, invoiceMercadoLibreOrdersBulk);

// Tienda Nube
router.get('/tiendanube/auth', getTiendaNubeAuthUrl);
router.get('/tiendanube/callback', handleTiendaNubeCallback);
router.get('/tiendanube/orders', getTiendaNubeOrders);
router.post('/tiendanube/orders/:orderId/express-tracking/assign', authMiddleware, assignTiendaNubeExpressTracking);
router.patch('/tiendanube/orders/:orderId/express-tracking/status', authMiddleware, updateTiendaNubeExpressTrackingStatus);
router.get('/urbancity/localities', authMiddleware, getUrbanCityLocalities);
router.get('/urbancity/exchange-counts', authMiddleware, countUrbanCityExchanges);
router.get('/urbancity/shipments/:code', authMiddleware, getUrbanCityShipment);
router.get('/urbancity/shipments/:code/pdf', authMiddleware, getUrbanCityShipmentPdf);
router.delete('/urbancity/shipments/:code', authMiddleware, cancelUrbanCityShipment);
router.get('/tiendanube/orders/:orderId/urbancity-exchanges', authMiddleware, listUrbanCityExchanges);
router.post('/tiendanube/orders/:orderId/urbancity-exchanges', authMiddleware, createUrbanCityExchange);
router.get('/urbancity/sales', authMiddleware, listUrbanCitySales);
router.post('/urbancity/labels-pdf', authMiddleware, getUrbanCityLabelsPdf);
router.post('/tiendanube/orders/:orderId/urbancity-shipment', authMiddleware, ensureUrbanCitySale);
router.get('/tiendanube/stock', getTiendaNubeStock);
router.get('/tiendanube/stock/totals', getTiendaNubeStockTotals);
router.get('/tiendanube/sales-report-export', authMiddleware, exportTiendaNubeSalesReportXlsx);
router.get('/tiendanube/products-csv-export', authMiddleware, exportTiendaNubeProductsCsv);
/** Marketing: más vendidos con unidades por plataforma (TN / ML / Mayorista). */
router.get('/marketing/top-products-export', authMiddleware, exportMarketingTopProductsXlsx);
router.get('/tiendanube/category-images/preview', authMiddleware, listTiendaNubeCategoryMatches);
router.get('/tiendanube/category-images/download', authMiddleware, downloadTiendaNubeCategoryImagesZip);
router.get('/tiendanube/catalog', authMiddleware, getTiendaNubeCatalog);
router.get('/tiendanube/showroom-prices', authMiddleware, getShowroomPriceList);
router.get('/tiendanube/showroom-prices/lookup/:code', authMiddleware, lookupShowroomPrice);
router.get('/tiendanube/catalog/config', authMiddleware, getTiendaNubeCatalogConfig);
router.put('/tiendanube/catalog/config', authMiddleware, saveTiendaNubeCatalogConfig);
router.get('/tiendanube/express-tracking-page/config', authMiddleware, getTiendaNubeExpressTrackingPageConfig);
router.put('/tiendanube/express-tracking-page/config', authMiddleware, saveTiendaNubeExpressTrackingPageConfig);
router.get('/tiendanube/store-links', getTiendaNubeStoreLinks);
router.get('/tiendanube/products/:productId/variants', getTiendaNubeProductVariants);
router.post('/tiendanube/products/images/match-preview', authMiddleware, previewTiendaNubeImageMatchesEndpoint);
router.get('/tiendanube/products/:productId/images', authMiddleware, getTiendaNubeProductImagesEndpoint);
router.post(
  '/tiendanube/products/:productId/images',
  authMiddleware,
  uploadTnProductImagesMiddleware,
  saveTiendaNubeProductImagesEndpoint
);
router.post('/tiendanube/products', createTiendaNubeProduct);
router.post('/tiendanube/products/:productId/duplicate', duplicateTiendaNubeProduct);
router.get('/tiendanube/products/:productId/mercadolibre-preview', authMiddleware, previewTiendaNubeToMercadoLibre);
router.post('/tiendanube/products/:productId/publish-mercadolibre', authMiddleware, publishTiendaNubeToMercadoLibre);
router.post('/tiendanube/sync', syncProductsFromTiendaNube);
router.post('/tiendanube/sync-stock', syncAllStockToTiendaNube);
router.get('/tiendanube/sync-stock/status', getTiendaNubeStockSyncStatus);
router.post('/tiendanube/sync-stock-selected', syncSelectedStockToTiendaNube);
router.post('/tiendanube/import-product', importProductFromTiendaNube);
router.post('/tiendanube/normalize-sizes', normalizeSizesInTiendaNube);
router.post('/tiendanube/normalize-colors', normalizeColorsInTiendaNube);
router.post('/tiendanube/sync-skus', syncSkusToTiendaNube);
router.post('/tiendanube/webhook', handleTiendaNubeWebhook);
/** Probar descuento de stock por una orden TN: POST { "orderId": "123" } o GET ?orderId=123 (requiere login) */
router.post('/tiendanube/test-order', authMiddleware, testTiendaNubeOrder);
router.get('/tiendanube/test-order', authMiddleware, testTiendaNubeOrder);
/** Descontar stock de ventas TN desde una fecha (ej. fromDate=2026-03-09). Idempotente. */
router.post('/tiendanube/sync-orders-from-date', authMiddleware, syncTiendaNubeOrdersFromDate);
router.get('/tiendanube/sync-orders-from-date', authMiddleware, syncTiendaNubeOrdersFromDate);
router.post('/tiendanube/invoice-bulk', authMiddleware, invoiceTiendaNubeOrdersBulk);
router.get('/invoices/external', authMiddleware, getExternalInvoicesHistory);
router.get('/invoices/external/:id/print-data', authMiddleware, getExternalInvoicePrintData);
router.post('/invoices/external/:id/credit-note', authMiddleware, emitirNotaCreditoExternalInvoice);

router.delete('/:platform/disconnect', disconnectIntegration);

/** Meta Ads y Google Ads — configuración (admin) y campañas (admin + marketing). */
router.get('/ads/status', authMiddleware, getAdsIntegrationsStatus);
router.get('/meta-ads/config', authMiddleware, getMetaAdsConfigEndpoint);
router.put('/meta-ads/config', authMiddleware, saveMetaAdsConfigEndpoint);
router.post('/meta-ads/config', authMiddleware, saveMetaAdsConfigEndpoint);
router.delete('/meta-ads/config', authMiddleware, disconnectMetaAdsEndpoint);
router.get('/meta-ads/campaigns', authMiddleware, marketingAdsAccessMiddleware, getMetaAdsCampaignsEndpoint);
router.get('/meta-ads/campaigns/:campaignId/adsets', authMiddleware, marketingAdsAccessMiddleware, getMetaAdSetsEndpoint);
router.get('/meta-ads/adsets/:adsetId/ads', authMiddleware, marketingAdsAccessMiddleware, getMetaAdsForAdSetEndpoint);
router.get('/google-ads/config', authMiddleware, getGoogleAdsConfigEndpoint);
router.put('/google-ads/config', authMiddleware, saveGoogleAdsConfigEndpoint);
router.post('/google-ads/config', authMiddleware, saveGoogleAdsConfigEndpoint);
router.delete('/google-ads/config', authMiddleware, disconnectGoogleAdsEndpoint);
router.get('/google-ads/campaigns', authMiddleware, marketingAdsAccessMiddleware, getGoogleAdsCampaignsEndpoint);

export default router;
