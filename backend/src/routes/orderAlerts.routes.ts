import { Router } from 'express';
import {
  getOrderAlertsConfigEndpoint,
  saveOrderAlertsConfigEndpoint,
  testOrderAlertsWebhookEndpoint,
} from '../controllers/orderAlerts.controller';
import { authMiddleware } from '../middleware/auth';

const router = Router();

router.get('/config', authMiddleware, getOrderAlertsConfigEndpoint);
router.put('/config', authMiddleware, saveOrderAlertsConfigEndpoint);
router.post('/config/test', authMiddleware, testOrderAlertsWebhookEndpoint);

export default router;
