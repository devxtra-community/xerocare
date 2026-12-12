import { Router } from 'express';
import { PayrollController } from '../controllers/payrollController';
import { authMiddleware } from '../middleware/authMiddleware';
import { requireRole } from '../middleware/roleMiddleware';

const router = Router();

router.get('/summary', authMiddleware, PayrollController.getPayrollSummary);
router.get('/attendance-summary', authMiddleware, PayrollController.getAttendanceSummary);
router.get('/stats', authMiddleware, PayrollController.getPayrollStats);
router.get('/history/:employeeId', authMiddleware, PayrollController.getEmployeePayrollHistory);
router.get('/my-history', authMiddleware, PayrollController.getMyPayrollHistory);
router.get(
  '/batches',
  authMiddleware,
  requireRole('HR', 'FINANCE', 'ADMIN', 'MANAGER'),
  PayrollController.listBatches,
);
router.post(
  '/batches/draft',
  authMiddleware,
  requireRole('HR', 'ADMIN', 'MANAGER'),
  PayrollController.createDraftBatch,
);
router.get(
  '/batches/:id',
  authMiddleware,
  requireRole('HR', 'FINANCE', 'ADMIN', 'MANAGER'),
  PayrollController.getBatch,
);
router.patch(
  '/batches/:id/employees/:employeeId',
  authMiddleware,
  requireRole('HR', 'ADMIN', 'MANAGER'),
  PayrollController.updateBatchEmployee,
);
router.patch(
  '/batches/:id/bulk-update',
  authMiddleware,
  requireRole('HR', 'ADMIN', 'MANAGER'),
  PayrollController.bulkUpdateBatch,
);
router.post(
  '/batches/:id/submit',
  authMiddleware,
  requireRole('HR', 'ADMIN', 'MANAGER'),
  PayrollController.submitBatch,
);
router.post(
  '/batches/:id/resubmit',
  authMiddleware,
  requireRole('HR', 'ADMIN', 'MANAGER'),
  PayrollController.submitBatch,
);
router.post(
  '/batches/:id/approve',
  authMiddleware,
  requireRole('FINANCE', 'ADMIN'),
  PayrollController.approveBatch,
);
router.post(
  '/batches/:id/reject',
  authMiddleware,
  requireRole('FINANCE', 'ADMIN'),
  PayrollController.rejectBatch,
);
router.post(
  '/batches/:id/employees/:employeeId/payment',
  authMiddleware,
  requireRole('FINANCE', 'ADMIN'),
  PayrollController.recordPayment,
);
router.post(
  '/',
  authMiddleware,
  requireRole('HR', 'ADMIN', 'MANAGER'),
  PayrollController.createPayroll,
);
router.put(
  '/:id',
  authMiddleware,
  requireRole('HR', 'ADMIN', 'MANAGER'),
  PayrollController.updatePayroll,
);

export default router;
