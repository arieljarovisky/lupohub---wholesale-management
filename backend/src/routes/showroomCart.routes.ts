import { Router } from 'express';
import { authMiddleware } from '../middleware/auth';
import { close, discard, getCart, scan, setPayment, setQuantity } from '../controllers/showroomCart.controller';

const router = Router();
router.use(authMiddleware);

router.get('/', getCart);
router.post('/scan', scan);
router.patch('/lines/:lineId', setQuantity);
router.patch('/payment', setPayment);
router.post('/close', close);
router.post('/discard', discard);

export default router;
