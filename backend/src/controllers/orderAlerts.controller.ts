import { Request, Response } from 'express';
import {
  getOrderAlertsConfigForUi,
  saveOrderAlertsConfig,
  testOrderAlertsWebhook,
} from '../services/orderAlerts.service';

export const getOrderAlertsConfigEndpoint = async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    if (!user || user.role !== 'ADMIN') {
      return res.status(403).json({ message: 'Solo administradores pueden ver la configuración de alertas' });
    }
    const config = await getOrderAlertsConfigForUi(true);
    res.json(config);
  } catch (error: any) {
    console.error('getOrderAlertsConfig:', error);
    res.status(500).json({ message: error?.message || 'Error obteniendo configuración' });
  }
};

export const saveOrderAlertsConfigEndpoint = async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    if (!user || user.role !== 'ADMIN') {
      return res.status(403).json({ message: 'Solo administradores pueden modificar la configuración de alertas' });
    }
    const body = req.body as {
      enabled?: boolean;
      webhookUrl?: string;
      webhookSecret?: string;
      regenerateWebhookSecret?: boolean;
      clearWebhookSecret?: boolean;
      notifyOnSellerOrder?: boolean;
      notifyOnCustomerOrder?: boolean;
      notifyOnAdminOrder?: boolean;
      emailRecipients?: string[];
    };
    const config = await saveOrderAlertsConfig(body);
    res.json({ ok: true, config });
  } catch (error: any) {
    console.error('saveOrderAlertsConfig:', error);
    res.status(500).json({ message: error?.message || 'Error guardando configuración' });
  }
};

export const testOrderAlertsWebhookEndpoint = async (req: Request, res: Response) => {
  try {
    const user = (req as any).user;
    if (!user || user.role !== 'ADMIN') {
      return res.status(403).json({ message: 'Solo administradores pueden probar el webhook' });
    }
    const result = await testOrderAlertsWebhook();
    res.json(result);
  } catch (error: any) {
    console.error('testOrderAlertsWebhook:', error);
    res.status(500).json({ ok: false, message: error?.message || 'Error probando webhook' });
  }
};
