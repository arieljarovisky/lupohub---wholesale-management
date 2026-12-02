import { Router } from 'express';
import { registerShowroomSale, searchShowroomProducts, showroomBotAuth } from '../controllers/showroomBot.controller';

const router = Router();

router.get('/products', showroomBotAuth, searchShowroomProducts);
router.post('/sale', showroomBotAuth, registerShowroomSale);

export default router;
