import { Request, Response, NextFunction } from 'express';
import { Source } from '../config/dataSource';
import { ExpenseEntry } from '../entities/expenseEntryEntity';
import { CashbookEntry } from '../entities/cashbookEntryEntity';
import { AppError } from '../errors/appError';
import { postCashbookEntry } from '../services/cashbookService';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Employee Service calls this only after an approved batch. The source reference
 * is unique, so delivery retries cannot duplicate the accounting expense. */
export async function upsertPayrollExpense(req: Request, res: Response, next: NextFunction) {
  try {
    if (
      !process.env.BILLING_INTERNAL_PAYROLL_SECRET ||
      req.headers['x-payroll-internal-secret'] !== process.env.BILLING_INTERNAL_PAYROLL_SECRET
    ) {
      throw new AppError('Unauthorized', 401);
    }
    const {
      batchId,
      referenceNumber,
      branchId,
      month,
      year,
      periodStart,
      periodEnd,
      amount,
      currency = 'AED',
      approvedBy,
    } = req.body || {};
    if (
      !batchId ||
      !referenceNumber ||
      !branchId ||
      !periodStart ||
      !periodEnd ||
      !Number.isFinite(Number(amount)) ||
      Number(amount) < 0
    )
      throw new AppError('Invalid payroll expense payload', 400);
    const sourceReference = `PAYROLL_BATCH:${batchId}`;
    const result = await Source.transaction(async (manager) => {
      const repo = manager.getRepository(ExpenseEntry);
      let entry = await repo.findOne({ where: { sourceReference } });
      if (entry) return entry;
      entry = repo.create({
        expenseNo: `PAY-${String(year)}${String(month).padStart(2, '0')}-${String(batchId).slice(0, 8).toUpperCase()}`,
        date: new Date(periodEnd),
        category: 'SALARY',
        description: `Payroll batch ${referenceNumber} (${periodStart} to ${periodEnd})`,
        branchId,
        amount: Number(amount),
        netAmount: Number(amount),
        vatAmount: 0,
        currency,
        status: 'APPROVED',
        approvedBy: approvedBy || undefined,
        createdBy: approvedBy || '00000000-0000-0000-0000-000000000000',
        sourceReference,
        notes: `Payroll source: ${sourceReference}. Employee-level payroll payments remain the settlement authority.`,
      });
      return repo.save(entry);
    });
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

/**
 * Settle one employee's approved salary.  The employee payroll UUID is deliberately
 * the cashbook source id: a retry after Employee Service has timed out returns the
 * already-created movement instead of debiting the bank a second time.
 */
export async function postPayrollPayment(req: Request, res: Response, next: NextFunction) {
  try {
    if (
      !process.env.BILLING_INTERNAL_PAYROLL_SECRET ||
      req.headers['x-payroll-internal-secret'] !== process.env.BILLING_INTERNAL_PAYROLL_SECRET
    ) {
      throw new AppError('Unauthorized', 401);
    }
    const {
      batchId,
      employeePayrollId,
      branchId,
      amount,
      paymentDate,
      paymentMethod,
      paymentReference,
      paidFrom,
      paidBy,
    } = req.body || {};
    if (
      !UUID.test(String(batchId)) ||
      !UUID.test(String(employeePayrollId)) ||
      !branchId ||
      !UUID.test(String(paidBy)) ||
      !Number.isFinite(Number(amount)) ||
      Number(amount) <= 0
    ) {
      throw new AppError('Invalid payroll payment payload', 400);
    }
    if (
      String(paymentMethod || '')
        .trim()
        .toLowerCase() === 'cheque'
    ) {
      throw new AppError(
        'Cheque salary payments must be cleared through Finance before they can be recorded',
        400,
      );
    }

    const expense = await Source.getRepository(ExpenseEntry).findOne({
      where: { sourceReference: `PAYROLL_BATCH:${batchId}` },
    });
    if (!expense) throw new AppError('The approved payroll salary expense was not found', 409);
    if (expense.branchId !== branchId)
      throw new AppError('Payroll payment branch does not match its salary expense', 400);

    const cashbook = await postCashbookEntry({
      date: paymentDate || new Date(),
      entryType: 'PAYMENT',
      amount: Number(amount),
      category: 'SALARY',
      branchId,
      createdBy: paidBy,
      paymentMode: paymentMethod || 'Bank Transfer',
      accountId: paidFrom || undefined,
      linkedExpenseId: expense.id,
      description: `Salary payment for payroll batch ${expense.expenseNo}`,
      notes: paymentReference ? `Payment reference: ${paymentReference}` : undefined,
      sourceType: 'SALARY_PAYMENT',
      sourceId: employeePayrollId,
    });

    // The aggregate expense remains an accrued, approved cost until every employee
    // payment has left cash/bank.  We derive this from the immutable day-book rather
    // than trusting a separately maintained counter.
    const updatedExpense = await Source.transaction(async (manager) => {
      const expenseRepo = manager.getRepository(ExpenseEntry);
      const locked = await expenseRepo.findOne({
        where: { id: expense.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new AppError('Payroll salary expense no longer exists', 409);
      const totals = await manager
        .getRepository(CashbookEntry)
        .createQueryBuilder('entry')
        .select('COALESCE(SUM(entry.amount), 0)', 'paid')
        .where('entry.linkedExpenseId = :expenseId', { expenseId: locked.id })
        .andWhere("entry.entryType = 'PAYMENT'")
        .andWhere("entry.sourceType = 'SALARY_PAYMENT'")
        .getRawOne<{ paid: string }>();
      const paid = Number(totals?.paid || 0);
      if (paid > Number(locked.netAmount) + 0.01) {
        throw new AppError('Salary payments exceed the approved payroll expense', 409);
      }
      if (paid >= Number(locked.netAmount) - 0.01) locked.status = 'PAID';
      await expenseRepo.save(locked);
      return { expense: locked, paidAmount: paid };
    });
    res.status(201).json({ success: true, data: { cashbook, ...updatedExpense } });
  } catch (error) {
    next(error);
  }
}
