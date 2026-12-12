import { Router } from 'express';
import { CommunicationController } from '../controllers/communicationController';

const router = Router();
const controller = new CommunicationController();
router.get('/whatsapp', controller.verifyWhatsApp);
router.post('/whatsapp', controller.inboundWhatsApp);
router.post('/email', controller.inboundEmail);
export default router;
