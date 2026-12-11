import { Request, Response } from 'express';
import { get } from '../database/db';
import {
  ShowroomCartError,
  closeShowroomCart,
  discardShowroomCart,
  getShowroomCart,
  scanIntoShowroomCart,
  setShowroomCartPayment,
  setShowroomCartQuantity,
} from '../services/showroomCart.service';

function fail(res: Response, err: any, fallback: string) {
  if (err instanceof ShowroomCartError) return res.status(err.statusCode).json({ message: err.message });
  console.error('[showroomCart]', err?.message || err);
  return res.status(500).json({ message: err?.message || fallback });
}

/** GET /showroom-cart?v=N — si la versión no cambió responde corto (lo consultan el celular y la PC cada segundo y medio). */
export const getCart = async (req: Request, res: Response) => {
  try {
    const known = req.query.v != null ? Number(req.query.v) : NaN;
    if (Number.isFinite(known)) {
      const row = await get(`SELECT version FROM showroom_cart WHERE id = 1`);
      if (row && Number(row.version) === known) return res.json({ unchanged: true, version: known });
    }
    res.json(await getShowroomCart());
  } catch (err) {
    fail(res, err, 'No se pudo leer el pedido del showroom');
  }
};

export const scan = async (req: any, res: Response) => {
  try {
    res.json(await scanIntoShowroomCart({ code: req.body?.code, variantId: req.body?.variantId }, req.user));
  } catch (err) {
    fail(res, err, 'No se pudo sumar al pedido');
  }
};

export const setQuantity = async (req: Request, res: Response) => {
  try {
    res.json(await setShowroomCartQuantity(String(req.params.lineId), Number(req.body?.quantity)));
  } catch (err) {
    fail(res, err, 'No se pudo cambiar la cantidad');
  }
};

export const setPayment = async (req: Request, res: Response) => {
  try {
    const payment = req.body?.payment === 'card' ? 'card' : 'transfer';
    res.json(await setShowroomCartPayment(payment));
  } catch (err) {
    fail(res, err, 'No se pudo cambiar el medio de pago');
  }
};

export const close = async (req: any, res: Response) => {
  try {
    res.json(await closeShowroomCart(req.user));
  } catch (err) {
    fail(res, err, 'No se pudo cerrar la venta');
  }
};

export const discard = async (_req: Request, res: Response) => {
  try {
    res.json(await discardShowroomCart());
  } catch (err) {
    fail(res, err, 'No se pudo vaciar el pedido');
  }
};
