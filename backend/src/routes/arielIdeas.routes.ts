import { Router } from 'express';
import { authMiddleware } from '../middleware/auth';
import {
  createArielIdea,
  deleteArielIdea,
  listArielIdeas,
  updateArielIdea,
} from '../controllers/arielIdeas.controller';

const router = Router();

router.use(authMiddleware);

router.get('/', listArielIdeas);
router.post('/', createArielIdea);
router.patch('/:id', updateArielIdea);
router.delete('/:id', deleteArielIdea);

export default router;
