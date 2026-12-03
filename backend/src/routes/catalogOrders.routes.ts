import { Router } from 'express';
import { catalogStockAuth } from '../controllers/catalogStock.controller';
import { createCatalogOrder } from '../controllers/catalogOrders.controller';

const router = Router();

router.post('/', catalogStockAuth, createCatalogOrder);

export default router;
