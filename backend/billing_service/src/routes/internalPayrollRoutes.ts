import { Router } from 'express';
import { postPayrollPayment, upsertPayrollExpense } from '../controllers/payrollExpenseController';
const router = Router();
router.post('/payroll-expense', upsertPayrollExpense);
router.post('/payroll-payment', postPayrollPayment);
export default router;
