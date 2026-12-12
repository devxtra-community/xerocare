import { Router } from 'express';
import { CommunicationController } from '../controllers/communicationController';
import { authMiddleware } from '../middleware/authMiddleware';
import { requireRole } from '../middleware/roleMiddleware';

const router = Router();
const controller = new CommunicationController();

// Service-to-service callback from the notification worker. It is deliberately
// isolated from employee JWT routes and requires its own configured secret.
router.post('/internal/outbound', controller.recordWorkerOutbound);
router.get(
  '/leads/:id',
  authMiddleware,
  requireRole('EMPLOYEE', 'MANAGER', 'ADMIN'),
  controller.listLead,
);
router.post(
  '/leads/:id/manual',
  authMiddleware,
  requireRole('EMPLOYEE', 'MANAGER', 'ADMIN'),
  controller.recordManualLead,
);
router.get(
  '/customers/:id',
  authMiddleware,
  requireRole('EMPLOYEE', 'MANAGER', 'ADMIN', 'FINANCE'),
  controller.listCustomer,
);
router.post(
  '/',
  authMiddleware,
  requireRole('EMPLOYEE', 'MANAGER', 'ADMIN'),
  controller.recordOutbound,
);
router.patch(
  '/:providerMessageId/delivery-status',
  authMiddleware,
  requireRole('EMPLOYEE', 'MANAGER', 'ADMIN'),
  controller.updateDeliveryStatus,
);

export default router;
