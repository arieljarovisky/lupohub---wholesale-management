import crypto from 'crypto';
import axios from 'axios';
import { execute, get } from '../database/db';

export type OrderAlertsConfigUi = {
  enabled: boolean;
  webhookUrl: string;
  hasWebhookSecret: boolean;
  webhookSecretMasked: string;
  notifyOnSellerOrder: boolean;
  notifyOnCustomerOrder: boolean;
  notifyOnAdminOrder: boolean;
  emailRecipients: string[];
};

type OrderAlertsConfigRow = {
  id: number;
  enabled: number;
  webhook_url: string | null;
  webhook_secret: string | null;
  notify_on_seller_order: number;
  notify_on_customer_order: number;
  notify_on_admin_order: number;
  email_recipients: string | null;
};

function maskSecret(value: string | null): string {
  if (!value || value.length < 8) return '';
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

async function readConfigRow(): Promise<OrderAlertsConfigRow | null> {
  return get('SELECT * FROM order_alerts_config WHERE id = 1');
}

export async function getOrderAlertsConfigForUi(
  includeSecrets = false
): Promise<OrderAlertsConfigUi> {
  const row = await readConfigRow();
  if (!row) {
    return {
      enabled: false,
      webhookUrl: '',
      hasWebhookSecret: false,
      webhookSecretMasked: '',
      notifyOnSellerOrder: true,
      notifyOnCustomerOrder: false,
      notifyOnAdminOrder: false,
      emailRecipients: [],
    };
  }
  return {
    enabled: !!row.enabled,
    webhookUrl: includeSecrets ? (row.webhook_url || '') : (row.webhook_url ? '(configurado)' : ''),
    hasWebhookSecret: !!row.webhook_secret,
    webhookSecretMasked: maskSecret(row.webhook_secret),
    notifyOnSellerOrder: !!row.notify_on_seller_order,
    notifyOnCustomerOrder: !!row.notify_on_customer_order,
    notifyOnAdminOrder: !!row.notify_on_admin_order,
    emailRecipients: row.email_recipients
      ? row.email_recipients.split(',').map((e) => e.trim()).filter(Boolean)
      : [],
  };
}

export async function saveOrderAlertsConfig(input: {
  enabled?: boolean;
  webhookUrl?: string;
  webhookSecret?: string;
  regenerateWebhookSecret?: boolean;
  clearWebhookSecret?: boolean;
  notifyOnSellerOrder?: boolean;
  notifyOnCustomerOrder?: boolean;
  notifyOnAdminOrder?: boolean;
  emailRecipients?: string[];
}): Promise<OrderAlertsConfigUi> {
  const row = await readConfigRow();
  if (!row) throw new Error('Configuración de alertas no inicializada');

  let webhookSecret = row.webhook_secret;
  if (input.clearWebhookSecret) {
    webhookSecret = null;
  } else if (input.regenerateWebhookSecret) {
    webhookSecret = crypto.randomBytes(24).toString('hex');
  } else if (input.webhookSecret?.trim()) {
    webhookSecret = input.webhookSecret.trim();
  }

  const webhookUrl = input.webhookUrl !== undefined
    ? (input.webhookUrl?.trim() || null)
    : row.webhook_url;

  const emailRecipients = input.emailRecipients !== undefined
    ? input.emailRecipients.filter(Boolean).join(',')
    : row.email_recipients;

  await execute(
    `UPDATE order_alerts_config SET
      enabled = ?,
      webhook_url = ?,
      webhook_secret = ?,
      notify_on_seller_order = ?,
      notify_on_customer_order = ?,
      notify_on_admin_order = ?,
      email_recipients = ?
     WHERE id = 1`,
    [
      input.enabled != null ? (input.enabled ? 1 : 0) : row.enabled,
      webhookUrl,
      webhookSecret,
      input.notifyOnSellerOrder != null ? (input.notifyOnSellerOrder ? 1 : 0) : row.notify_on_seller_order,
      input.notifyOnCustomerOrder != null ? (input.notifyOnCustomerOrder ? 1 : 0) : row.notify_on_customer_order,
      input.notifyOnAdminOrder != null ? (input.notifyOnAdminOrder ? 1 : 0) : row.notify_on_admin_order,
      emailRecipients || null,
    ]
  );
  return getOrderAlertsConfigForUi(true);
}

export type OrderAlertPayload = {
  event: 'order_created';
  orderId: string;
  orderTotal: number;
  orderStatus: string;
  orderDate: string;
  customerId: string;
  customerName: string;
  customerBusinessName?: string;
  sellerId?: string;
  sellerName?: string;
  createdByUserId?: string;
  createdByUserName?: string;
  createdByUserRole?: string;
  itemCount: number;
  timestamp: string;
};

export async function sendOrderCreatedAlert(payload: OrderAlertPayload): Promise<{ sent: boolean; error?: string }> {
  const row = await readConfigRow();
  if (!row || !row.enabled) {
    return { sent: false, error: 'Alertas deshabilitadas' };
  }

  const creatorRole = payload.createdByUserRole?.toUpperCase() || '';

  const shouldNotify =
    (creatorRole === 'SELLER' && row.notify_on_seller_order) ||
    (creatorRole === 'CUSTOMER' && row.notify_on_customer_order) ||
    (['ADMIN', 'WAREHOUSE', 'DEPOSITO'].includes(creatorRole) && row.notify_on_admin_order);

  if (!shouldNotify) {
    return { sent: false, error: `No se notifica para rol ${creatorRole}` };
  }

  if (!row.webhook_url) {
    return { sent: false, error: 'No hay webhook URL configurada' };
  }

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'LupoHub-OrderAlerts/1.0',
    };

    if (row.webhook_secret) {
      const signature = crypto
        .createHmac('sha256', row.webhook_secret)
        .update(JSON.stringify(payload))
        .digest('hex');
      headers['X-LupoHub-Signature'] = `sha256=${signature}`;
    }

    await axios.post(row.webhook_url, payload, {
      headers,
      timeout: 10000,
      validateStatus: (status) => status < 500,
    });

    return { sent: true };
  } catch (error: any) {
    console.error('[orderAlerts] Error enviando webhook:', error?.message);
    return { sent: false, error: error?.message || 'Error desconocido' };
  }
}

export async function testOrderAlertsWebhook(): Promise<{ ok: boolean; message: string }> {
  const row = await readConfigRow();
  if (!row) {
    return { ok: false, message: 'Configuración no inicializada' };
  }
  if (!row.webhook_url) {
    return { ok: false, message: 'No hay webhook URL configurada' };
  }

  const testPayload: OrderAlertPayload = {
    event: 'order_created',
    orderId: 'test-order-id',
    orderTotal: 15000,
    orderStatus: 'Borrador',
    orderDate: new Date().toISOString().split('T')[0],
    customerId: 'test-customer-id',
    customerName: 'Cliente de Prueba',
    customerBusinessName: 'Negocio de Prueba S.A.',
    sellerId: 'test-seller-id',
    sellerName: 'Vendedor de Prueba',
    createdByUserId: 'test-user-id',
    createdByUserName: 'Usuario de Prueba',
    createdByUserRole: 'SELLER',
    itemCount: 3,
    timestamp: new Date().toISOString(),
  };

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'LupoHub-OrderAlerts/1.0',
      'X-LupoHub-Test': 'true',
    };

    if (row.webhook_secret) {
      const signature = crypto
        .createHmac('sha256', row.webhook_secret)
        .update(JSON.stringify(testPayload))
        .digest('hex');
      headers['X-LupoHub-Signature'] = `sha256=${signature}`;
    }

    const response = await axios.post(row.webhook_url, testPayload, {
      headers,
      timeout: 10000,
      validateStatus: () => true,
    });

    if (response.status >= 200 && response.status < 300) {
      return { ok: true, message: `Webhook respondió con status ${response.status}` };
    } else {
      return { ok: false, message: `Webhook respondió con status ${response.status}` };
    }
  } catch (error: any) {
    return { ok: false, message: error?.message || 'Error de conexión' };
  }
}
