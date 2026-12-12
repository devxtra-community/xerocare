import { Request, Response } from 'express';
import { Source } from '../config/dataSource';
import { Employee, EmployeeStatus } from '../entities/employeeEntities';
import { Payroll } from '../entities/payrollEntity';
import { PayrollStatus } from '../constants/payrollStatus';
import { PayrollBatch, PayrollBatchStatus } from '../entities/payrollBatchEntity';
import { LeaveApplication } from '../entities/leaveApplicationEntity';
import { LateMark } from '../entities/lateMarkEntity';
import { LeaveStatus } from '../constants/leaveStatus';
import { AppError } from '../errors/appError';
import { Notification } from '../entities/notificationEntity';
import { logger } from '../config/logger';
import { AccessTokenPayload } from '../types/jwt';

// HR-visibility helper — Manager/Admin can also create/update payroll records
// (see payrollRouter.ts), so HR needs its own notification to stay aware of
// activity it didn't personally perform. Skipped when HR is the actor, to
// avoid notifying HR about its own action.
async function notifyHrOfPayrollEvent(
  actingRole: string | undefined,
  title: string,
  message: string,
  data: Record<string, unknown>,
) {
  if (actingRole === 'HR') return;
  try {
    const employeeRepo = Source.getRepository(Employee);
    const notificationRepo = Source.getRepository(Notification);
    const hrEmployees = await employeeRepo.find({ where: { role: 'HR' as never } });
    if (hrEmployees.length === 0) return;
    await notificationRepo.save(
      hrEmployees.map((hr) =>
        notificationRepo.create({ employee_id: hr.id, title, message, type: 'PAYROLL', data }),
      ),
    );
  } catch (err) {
    logger.error('Failed to notify HR of payroll event:', err);
  }
}

export class PayrollController {
  private static isFinance(user: AccessTokenPayload) {
    return user.role === 'FINANCE' || user.role === 'ADMIN';
  }
  private static isHr(user: AccessTokenPayload) {
    return user.role === 'HR' || user.role === 'ADMIN' || user.role === 'MANAGER';
  }
  private static async batchDetail(batch: PayrollBatch, manager = Source.manager) {
    const rows = await manager
      .getRepository(Payroll)
      .find({
        where: { batch_id: batch.id },
        relations: ['employee'],
        order: { employee_id: 'ASC' },
      });
    return {
      ...batch,
      total_unpaid_salary: Number(batch.total_approved_salary) - Number(batch.total_paid_salary),
      employees: rows,
    };
  }
  private static validateRow(row: Partial<Payroll>) {
    for (const k of ['present_days', 'leave_days', 'late_marks'] as const)
      if (row[k] !== undefined && (!Number.isInteger(Number(row[k])) || Number(row[k]) < 0))
        throw new AppError(`${k} must be a non-negative whole number`, 400);
    for (const k of ['proposed_salary', 'approved_salary'] as const)
      if (row[k] !== undefined && Number(row[k]) < 0)
        throw new AppError(`${k} cannot be negative`, 400);
    if (row.period_start && row.period_end && new Date(row.period_start) > new Date(row.period_end))
      throw new AppError('Payroll start date cannot be after end date', 400);
  }
  private static async notifyEmployees(
    rows: Payroll[],
    title: string,
    message: (row: Payroll) => string,
    type: string,
  ) {
    if (!rows.length) return;
    const notifications = Source.getRepository(Notification);
    await notifications.save(
      rows.map((row) =>
        notifications.create({
          employee_id: row.employee_id,
          title,
          message: message(row),
          type,
          data: {
            payroll_id: row.id,
            month: row.month,
            year: row.year,
            period_start: row.period_start,
            period_end: row.period_end,
            present_days: row.present_days,
            leave_days: row.leave_days,
            late_marks: row.late_marks,
            proposed_salary: row.proposed_salary,
            approved_salary: row.approved_salary,
            status: row.status,
          },
        }),
      ),
    );
  }
  private static calculateProposedSalary(row: Partial<Payroll>) {
    const base = Number(row.base_salary_snapshot ?? row.salary_amount ?? 0);
    const start = row.period_start ? new Date(row.period_start) : null;
    const end = row.period_end ? new Date(row.period_end) : null;
    if (!start || !end || Number.isNaN(+start) || Number.isNaN(+end)) return base;
    const periodDays = Math.max(
      1,
      Math.floor(
        (Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()) -
          Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())) /
          86_400_000,
      ) + 1,
    );
    const unpaidDays = Number(row.leave_days || 0) + Number(row.late_marks || 0);
    return Math.max(
      0,
      Number(((base * Math.max(0, periodDays - unpaidDays)) / periodDays).toFixed(2)),
    );
  }

  static async createDraftBatch(req: Request, res: Response) {
    try {
      const user = req.user as AccessTokenPayload;
      if (!PayrollController.isHr(user))
        return res.status(403).json({ message: 'HR access required' });
      const { month, year, period_start, period_end, branch_id } = req.body;
      const branchId = user.role === 'ADMIN' ? branch_id || user.branchId : user.branchId;
      if (
        !branchId ||
        !Number.isInteger(Number(month)) ||
        Number(month) < 1 ||
        Number(month) > 12 ||
        !Number.isInteger(Number(year))
      )
        throw new AppError('Valid branch, month and year are required', 400);
      const start = new Date(period_start || `${year}-${String(month).padStart(2, '0')}-01`);
      const end = new Date(period_end || new Date(Number(year), Number(month), 0));
      if (Number.isNaN(+start) || Number.isNaN(+end) || start > end)
        throw new AppError('Invalid payroll period', 400);
      const detail = await Source.transaction(async (manager) => {
        const batches = manager.getRepository(PayrollBatch);
        const records = manager.getRepository(Payroll);
        let batch = await batches.findOne({
          where: { branch_id: branchId, month: Number(month), year: Number(year) },
          lock: { mode: 'pessimistic_write' },
        });
        if (batch) {
          // A draft can be reopened after an employee salary is entered or
          // corrected. Refresh its base snapshot from the employee profile,
          // while preserving attendance fields already marked by HR.
          if ([PayrollBatchStatus.DRAFT, PayrollBatchStatus.REJECTED].includes(batch.status)) {
            const employees = await manager
              .getRepository(Employee)
              .find({ where: { branch_id: branchId, status: EmployeeStatus.ACTIVE } });
            const existingRows = await records.find({ where: { batch_id: batch.id } });
            const employeesById = new Map(employees.map((employee) => [employee.id, employee]));
            for (const row of existingRows) {
              const employee = employeesById.get(row.employee_id);
              if (!employee) continue;
              row.base_salary_snapshot = Number(employee.salary || 0);
              row.salary_amount = Number(employee.salary || 0);
              row.proposed_salary = PayrollController.calculateProposedSalary(row);
              row.status = PayrollStatus.PENDING;
              row.paid_amount = 0;
              row.paid_date = null;
              row.paid_by = null;
            }
            await records.save(existingRows);
            batch.total_employees = existingRows.length;
            batch.total_proposed_salary = existingRows.reduce(
              (sum, row) => sum + Number(row.proposed_salary ?? row.salary_amount),
              0,
            );
            batch.total_approved_salary = 0;
            batch.total_paid_salary = 0;
            await batches.save(batch);
          }
          return PayrollController.batchDetail(batch, manager);
        }
        batch = batches.create({
          reference_number: `PAY-${year}${String(month).padStart(2, '0')}-${branchId.slice(0, 8).toUpperCase()}`,
          branch_id: branchId,
          month: Number(month),
          year: Number(year),
          period_start: start,
          period_end: end,
          status: PayrollBatchStatus.DRAFT,
        });
        batch = await batches.save(batch);
        const employees = await manager
          .getRepository(Employee)
          .find({ where: { branch_id: branchId, status: EmployeeStatus.ACTIVE } });
        for (const employee of employees) {
          const leaves = await manager
            .getRepository(LeaveApplication)
            .createQueryBuilder('l')
            .where(
              'l.employee_id = :employeeId AND l.status = :status AND l.start_date <= :end AND l.end_date >= :start',
              { employeeId: employee.id, status: LeaveStatus.APPROVED, start: end, end: start },
            )
            .getMany();
          // The existing system has no working-day calendar. Count only the overlap
          // interval here; HR can correct it before submission rather than applying
          // an invented weekend/leave-deduction policy.
          const leaveDays = leaves.reduce((total, leave) => {
            const overlapStart = new Date(Math.max(+new Date(leave.start_date), +start));
            const overlapEnd = new Date(Math.min(+new Date(leave.end_date), +end));
            return total + Math.max(0, Math.floor((+overlapEnd - +overlapStart) / 86_400_000) + 1);
          }, 0);
          const lateMarks = await manager
            .getRepository(LateMark)
            .createQueryBuilder('l')
            .where('l.employee_id = :employeeId AND l.date BETWEEN :start AND :end', {
              employeeId: employee.id,
              start,
              end,
            })
            .getCount();
          const existing = await records.findOne({
            where: { employee_id: employee.id, month: Number(month), year: Number(year) },
          });
          if (existing) {
            // A batch is a snapshot of the employee's configured base salary.  Older
            // standalone payroll rows did not have this field, which made the HR
            // batch display show zero even though the employee has a salary.
            existing.batch_id = batch.id;
            existing.period_start = start;
            existing.period_end = end;
            existing.base_salary_snapshot = Number(employee.salary || 0);
            existing.salary_amount = Number(employee.salary || 0);
            if (existing.proposed_salary === null || existing.proposed_salary === undefined) {
              existing.proposed_salary = Number(employee.salary || 0);
            }
            await records.save(existing);
            continue;
          }
          const row = records.create({
            employee_id: employee.id,
            branch_id: branchId,
            month: Number(month),
            year: Number(year),
            batch_id: batch.id,
            period_start: start,
            period_end: end,
            salary_amount: Number(employee.salary || 0),
            base_salary_snapshot: Number(employee.salary || 0),
            proposed_salary: 0,
            work_days: 0,
            present_days: 0,
            leave_days: leaveDays,
            system_leave_days: leaveDays,
            late_marks: lateMarks,
            system_late_marks: lateMarks,
            status: PayrollStatus.PENDING,
            paid_date: null,
          });
          row.proposed_salary = PayrollController.calculateProposedSalary(row);
          await records.save(row);
        }
        batch.total_employees = employees.length;
        batch.total_proposed_salary = employees.reduce(
          (sum, employee) => sum + Number(employee.salary || 0),
          0,
        );
        await batches.save(batch);
        return PayrollController.batchDetail(batch, manager);
      });
      res.status(201).json({ success: true, data: detail });
    } catch (error) {
      logger.error('Failed to create payroll draft', error);
      res
        .status(error instanceof AppError ? error.statusCode : 500)
        .json({ message: error instanceof Error ? error.message : 'Internal server error' });
    }
  }

  static async listBatches(req: Request, res: Response) {
    const user = req.user as AccessTokenPayload;
    const where: Record<string, unknown> =
      user.role === 'ADMIN' ? {} : { branch_id: user.branchId };
    if (req.query.status) where.status = req.query.status;
    const batches = await Source.getRepository(PayrollBatch).find({
      where,
      order: { year: 'DESC', month: 'DESC' },
    });
    res.json({ success: true, data: batches });
  }

  static async getBatch(req: Request, res: Response) {
    const user = req.user as AccessTokenPayload;
    const batch = await Source.getRepository(PayrollBatch).findOne({
      where: { id: req.params.id as string },
    });
    if (!batch) return res.status(404).json({ message: 'Payroll batch not found' });
    if (user.role !== 'ADMIN' && batch.branch_id !== user.branchId)
      return res.status(403).json({ message: 'Access denied' });
    res.json({ success: true, data: await PayrollController.batchDetail(batch) });
  }

  static async updateBatchEmployee(req: Request, res: Response) {
    try {
      const user = req.user as AccessTokenPayload;
      if (!PayrollController.isHr(user))
        return res.status(403).json({ message: 'HR access required' });
      const batch = await Source.getRepository(PayrollBatch).findOne({
        where: { id: req.params.id as string },
      });
      if (!batch) throw new AppError('Payroll batch not found', 404);
      if (user.role !== 'ADMIN' && batch.branch_id !== user.branchId)
        throw new AppError('Access denied', 403);
      if (![PayrollBatchStatus.DRAFT, PayrollBatchStatus.REJECTED].includes(batch.status))
        throw new AppError('Submitted payroll cannot be edited', 409);
      const payroll = await Source.getRepository(Payroll).findOne({
        where: { batch_id: batch.id, employee_id: req.params.employeeId as string },
      });
      if (!payroll) throw new AppError('Employee payroll record not found', 404);
      PayrollController.validateRow(req.body);
      const fields = [
        'period_start',
        'period_end',
        'present_days',
        'leave_days',
        'late_marks',
      ] as const;
      for (const field of fields)
        if (req.body[field] !== undefined)
          (payroll as unknown as Record<string, unknown>)[field] = req.body[field];
      if (req.body.mark_present) {
        const start = new Date(payroll.period_start || batch.period_start);
        const end = new Date(payroll.period_end || batch.period_end);
        const periodDays = Math.max(
          0,
          Math.floor(
            (Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()) -
              Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())) /
              86_400_000,
          ) + 1,
        );
        payroll.present_days = Math.max(0, periodDays - Number(payroll.leave_days || 0));
      }
      if (req.body.unmark_present) payroll.present_days = 0;
      PayrollController.validateRow(payroll);
      payroll.proposed_salary =
        req.body.proposed_salary !== undefined
          ? Number(req.body.proposed_salary)
          : PayrollController.calculateProposedSalary(payroll);
      PayrollController.validateRow(payroll);
      await Source.getRepository(Payroll).save(payroll);
      await PayrollController.refreshTotals(batch);
      res.json({ success: true, data: payroll });
    } catch (error) {
      res
        .status(error instanceof AppError ? error.statusCode : 500)
        .json({ message: error instanceof Error ? error.message : 'Internal server error' });
    }
  }

  static async bulkUpdateBatch(req: Request, res: Response) {
    try {
      const user = req.user as AccessTokenPayload;
      if (!PayrollController.isHr(user))
        return res.status(403).json({ message: 'HR access required' });
      const batch = await Source.getRepository(PayrollBatch).findOne({
        where: { id: req.params.id as string },
      });
      if (!batch) throw new AppError('Payroll batch not found', 404);
      if (user.role !== 'ADMIN' && batch.branch_id !== user.branchId)
        throw new AppError('Access denied', 403);
      if (![PayrollBatchStatus.DRAFT, PayrollBatchStatus.REJECTED].includes(batch.status))
        throw new AppError('Submitted payroll cannot be edited', 409);
      PayrollController.validateRow(req.body);
      const ids =
        Array.isArray(req.body.employeeIds) && req.body.employeeIds.length
          ? req.body.employeeIds
          : undefined;
      const repo = Source.getRepository(Payroll);
      const rows = await repo.find({ where: { batch_id: batch.id } });
      for (const row of rows.filter((item) => !ids || ids.includes(item.employee_id))) {
        if (req.body.mark_all) {
          const start = new Date(row.period_start || batch.period_start);
          const end = new Date(row.period_end || batch.period_end);
          const periodDays = Math.max(
            0,
            Math.floor(
              (Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()) -
                Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())) /
                86_400_000,
            ) + 1,
          );
          row.present_days = Math.max(0, periodDays - Number(row.leave_days || 0));
        }
        if (req.body.unmark_all) row.present_days = 0;
        for (const field of [
          'period_start',
          'period_end',
          'present_days',
          'leave_days',
          'late_marks',
        ] as const)
          if (req.body[field] !== undefined)
            (row as unknown as Record<string, unknown>)[field] = req.body[field];
        PayrollController.validateRow(row);
        row.proposed_salary = PayrollController.calculateProposedSalary(row);
      }
      await repo.save(rows);
      await PayrollController.refreshTotals(batch);
      res.json({ success: true, data: await PayrollController.batchDetail(batch) });
    } catch (error) {
      res
        .status(error instanceof AppError ? error.statusCode : 500)
        .json({ message: error instanceof Error ? error.message : 'Internal server error' });
    }
  }

  private static async refreshTotals(batch: PayrollBatch) {
    const repo = Source.getRepository(Payroll);
    const rows = await repo.find({ where: { batch_id: batch.id } });
    batch.total_employees = rows.length;
    batch.total_proposed_salary = rows.reduce(
      (s, r) => s + Number(r.proposed_salary ?? r.salary_amount),
      0,
    );
    batch.total_approved_salary = rows.reduce((s, r) => s + Number(r.approved_salary || 0), 0);
    batch.total_paid_salary = rows.reduce((s, r) => s + Number(r.paid_amount || 0), 0);
    await Source.getRepository(PayrollBatch).save(batch);
  }
  private static async syncApprovedExpense(batch: PayrollBatch) {
    const baseUrl = (process.env.BILLING_SERVICE_URL || 'http://localhost:3004').replace(/\/$/, '');
    const secret = process.env.BILLING_INTERNAL_PAYROLL_SECRET;
    if (!baseUrl || !secret)
      throw new AppError('Billing payroll integration is not configured', 503);
    const response = await fetch(`${baseUrl}/internal/payroll-expense`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-payroll-internal-secret': secret },
      body: JSON.stringify({
        batchId: batch.id,
        referenceNumber: batch.reference_number,
        branchId: batch.branch_id,
        month: batch.month,
        year: batch.year,
        periodStart: batch.period_start,
        periodEnd: batch.period_end,
        amount: Number(batch.total_approved_salary),
        approvedBy: batch.approved_by,
      }),
    });
    if (!response.ok)
      throw new AppError('Approved payroll could not be synchronized to Finance expenses', 502);
  }
  private static async syncSalaryPayment(
    batch: PayrollBatch,
    payroll: Payroll,
    userId: string,
    body: Record<string, unknown>,
  ) {
    const baseUrl = (process.env.BILLING_SERVICE_URL || 'http://localhost:3004').replace(/\/$/, '');
    const secret = process.env.BILLING_INTERNAL_PAYROLL_SECRET;
    if (!baseUrl || !secret)
      throw new AppError('Billing payroll integration is not configured', 503);
    const response = await fetch(`${baseUrl}/internal/payroll-payment`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-payroll-internal-secret': secret },
      body: JSON.stringify({
        batchId: batch.id,
        employeePayrollId: payroll.id,
        branchId: batch.branch_id,
        amount: Number(body.amount),
        paymentDate: body.payment_date,
        paymentMethod: body.payment_method,
        paymentReference: body.payment_reference,
        paidFrom: body.paid_from,
        paidBy: userId,
      }),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as { message?: string } | null;
      throw new AppError(
        payload?.message || 'Salary payment could not be posted to Finance cashbook',
        response.status >= 400 && response.status < 500 ? response.status : 502,
      );
    }
  }

  static async submitBatch(req: Request, res: Response) {
    try {
      const user = req.user as AccessTokenPayload;
      if (!PayrollController.isHr(user))
        return res.status(403).json({ message: 'HR access required' });
      const result = await Source.transaction(async (manager) => {
        const batch = await manager
          .getRepository(PayrollBatch)
          .findOne({ where: { id: req.params.id as string }, lock: { mode: 'pessimistic_write' } });
        if (!batch) throw new AppError('Payroll batch not found', 404);
        if (user.role !== 'ADMIN' && batch.branch_id !== user.branchId)
          throw new AppError('Access denied', 403);
        if (![PayrollBatchStatus.DRAFT, PayrollBatchStatus.REJECTED].includes(batch.status))
          throw new AppError('Only draft or rejected payroll can be submitted', 409);
        const rows = await manager.getRepository(Payroll).find({ where: { batch_id: batch.id } });
        if (!rows.length) throw new AppError('Payroll batch has no employees', 400);
        rows.forEach((row) => PayrollController.validateRow(row));
        batch.status = PayrollBatchStatus.SUBMITTED;
        batch.submitted_by = user.userId;
        batch.submitted_at = new Date();
        batch.audit_history = [
          ...(batch.audit_history || []),
          { action: 'SUBMITTED', by: user.userId, at: new Date().toISOString() },
        ];
        batch.total_employees = rows.length;
        batch.total_proposed_salary = rows.reduce(
          (s, r) => s + Number(r.proposed_salary ?? r.salary_amount),
          0,
        );
        await manager.save(batch);
        return { batch, rows };
      });
      await PayrollController.notifyEmployees(
        result.rows,
        'Salary submitted',
        (row) =>
          `HR submitted your salary for ${row.month}/${row.year}. Proposed amount: ${Number(row.proposed_salary || 0).toLocaleString()}.`,
        'SALARY_SUBMITTED',
      );
      res.json({ success: true, data: result.batch });
    } catch (error) {
      res
        .status(error instanceof AppError ? error.statusCode : 500)
        .json({ message: error instanceof Error ? error.message : 'Internal server error' });
    }
  }

  static async approveBatch(req: Request, res: Response) {
    try {
      const user = req.user as AccessTokenPayload;
      if (!PayrollController.isFinance(user))
        return res.status(403).json({ message: 'Finance access required' });
      const result = await Source.transaction(async (manager) => {
        const batch = await manager
          .getRepository(PayrollBatch)
          .findOne({ where: { id: req.params.id as string }, lock: { mode: 'pessimistic_write' } });
        if (!batch) throw new AppError('Payroll batch not found', 404);
        if (user.role !== 'ADMIN' && batch.branch_id !== user.branchId)
          throw new AppError('Access denied', 403);
        if (batch.status === PayrollBatchStatus.PAID) return { batch, rows: [] as Payroll[] };
        if (batch.status !== PayrollBatchStatus.SUBMITTED)
          throw new AppError('Only submitted payroll can be approved', 409);
        const rows = await manager.getRepository(Payroll).find({ where: { batch_id: batch.id } });
        const approvedAt = new Date();
        rows.forEach((row) => {
          const approved = Number(row.proposed_salary ?? row.salary_amount);
          row.approved_salary = approved;
          row.paid_amount = 0;
          row.approved_by = user.userId;
          row.approved_at = approvedAt;
          row.paid_by = null;
          row.paid_date = null;
          row.status = PayrollStatus.PENDING;
        });
        await manager.save(rows);
        batch.status = PayrollBatchStatus.APPROVED;
        batch.approved_by = user.userId;
        batch.approved_at = approvedAt;
        batch.total_approved_salary = rows.reduce(
          (s, row) => s + Number(row.approved_salary || 0),
          0,
        );
        batch.total_paid_salary = 0;
        batch.audit_history = [
          ...(batch.audit_history || []),
          { action: 'APPROVED', by: user.userId, at: approvedAt.toISOString() },
        ];
        await manager.save(batch);
        return { batch, rows };
      });
      await PayrollController.syncApprovedExpense(result.batch);
      await PayrollController.notifyEmployees(
        result.rows,
        'Salary approved',
        (row) =>
          `Finance approved your salary for ${row.month}/${row.year}. Payment will be recorded separately.`,
        'SALARY_APPROVED',
      );
      res.json({ success: true, data: result.batch });
    } catch (error) {
      res
        .status(error instanceof AppError ? error.statusCode : 500)
        .json({ message: error instanceof Error ? error.message : 'Internal server error' });
    }
  }

  static async rejectBatch(req: Request, res: Response) {
    try {
      const user = req.user as AccessTokenPayload;
      if (!PayrollController.isFinance(user))
        return res.status(403).json({ message: 'Finance access required' });
      const reason = String(req.body?.reason || '').trim();
      if (!reason) throw new AppError('Rejection reason is required', 400);
      const batch = await Source.getRepository(PayrollBatch).findOne({
        where: { id: req.params.id as string },
      });
      if (!batch) throw new AppError('Payroll batch not found', 404);
      if (user.role !== 'ADMIN' && batch.branch_id !== user.branchId)
        throw new AppError('Access denied', 403);
      if (batch.status !== PayrollBatchStatus.SUBMITTED)
        throw new AppError('Only submitted payroll can be rejected', 409);
      batch.status = PayrollBatchStatus.REJECTED;
      batch.rejected_by = user.userId;
      batch.rejected_at = new Date();
      batch.rejection_reason = reason;
      batch.audit_history = [
        ...(batch.audit_history || []),
        { action: 'REJECTED', by: user.userId, reason, at: new Date().toISOString() },
      ];
      await Source.getRepository(PayrollBatch).save(batch);
      res.json({ success: true, data: batch });
    } catch (error) {
      res
        .status(error instanceof AppError ? error.statusCode : 500)
        .json({ message: error instanceof Error ? error.message : 'Internal server error' });
    }
  }

  static async recordPayment(req: Request, res: Response) {
    try {
      const user = req.user as AccessTokenPayload;
      if (!PayrollController.isFinance(user))
        return res.status(403).json({ message: 'Finance access required' });
      const amount = Number(req.body.amount);
      if (!Number.isFinite(amount) || amount <= 0)
        throw new AppError('A positive payment amount is required', 400);
      // Post cash first. The Finance endpoint is idempotent by payroll-record UUID,
      // so a timeout between services can safely be retried without a second debit.
      const pending = await Source.getRepository(PayrollBatch).findOne({
        where: { id: req.params.id as string },
      });
      if (!pending) throw new AppError('Payroll batch not found', 404);
      if (user.role !== 'ADMIN' && pending.branch_id !== user.branchId)
        throw new AppError('Access denied', 403);
      if (
        ![PayrollBatchStatus.APPROVED, PayrollBatchStatus.PARTIALLY_PAID].includes(pending.status)
      )
        throw new AppError('Approved payroll is required before payment', 409);
      const pendingPayroll = await Source.getRepository(Payroll).findOne({
        where: { batch_id: pending.id, employee_id: req.params.employeeId as string },
      });
      if (!pendingPayroll) throw new AppError('Employee payroll record not found', 404);
      if (
        Number(pendingPayroll.paid_amount || 0) + amount !==
        Number(pendingPayroll.approved_salary || 0)
      )
        throw new AppError(
          'Partial payments are not supported; payment must equal the remaining approved salary',
          400,
        );
      await PayrollController.syncSalaryPayment(
        pending,
        pendingPayroll,
        user.userId,
        req.body as Record<string, unknown>,
      );
      const result = await Source.transaction(async (manager) => {
        const batch = await manager
          .getRepository(PayrollBatch)
          .findOne({ where: { id: req.params.id as string }, lock: { mode: 'pessimistic_write' } });
        if (!batch) throw new AppError('Payroll batch not found', 404);
        if (user.role !== 'ADMIN' && batch.branch_id !== user.branchId)
          throw new AppError('Access denied', 403);
        if (
          ![PayrollBatchStatus.APPROVED, PayrollBatchStatus.PARTIALLY_PAID].includes(batch.status)
        )
          throw new AppError('Approved payroll is required before payment', 409);
        const payroll = await manager
          .getRepository(Payroll)
          .findOne({
            where: { batch_id: batch.id, employee_id: req.params.employeeId as string },
            lock: { mode: 'pessimistic_write' },
          });
        if (!payroll) throw new AppError('Employee payroll record not found', 404);
        const approved = Number(payroll.approved_salary || 0);
        if (Number(payroll.paid_amount || 0) + amount !== approved)
          throw new AppError(
            'Partial payments are not supported; payment must equal the remaining approved salary',
            400,
          );
        payroll.paid_amount = approved;
        payroll.paid_date = req.body.payment_date ? new Date(req.body.payment_date) : new Date();
        payroll.payment_method = req.body.payment_method || null;
        payroll.payment_reference = req.body.payment_reference || null;
        payroll.paid_by = user.userId;
        payroll.status = PayrollStatus.PAID;
        await manager.save(payroll);
        const rows = await manager.getRepository(Payroll).find({ where: { batch_id: batch.id } });
        batch.total_paid_salary = rows.reduce((sum, row) => sum + Number(row.paid_amount || 0), 0);
        batch.status = rows.every(
          (row) => Number(row.paid_amount || 0) >= Number(row.approved_salary || 0),
        )
          ? PayrollBatchStatus.PAID
          : PayrollBatchStatus.PARTIALLY_PAID;
        batch.audit_history = [
          ...(batch.audit_history || []),
          {
            action: 'EMPLOYEE_PAID',
            employeeId: payroll.employee_id,
            by: user.userId,
            amount,
            at: new Date().toISOString(),
          },
        ];
        await manager.save(batch);
        return { batch, payroll };
      });
      res.json({ success: true, data: result });
    } catch (error) {
      res
        .status(error instanceof AppError ? error.statusCode : 500)
        .json({ message: error instanceof Error ? error.message : 'Internal server error' });
    }
  }
  static async getPayrollSummary(req: Request, res: Response) {
    try {
      const user = req.user as AccessTokenPayload;
      const branchId = user.branchId;
      const isAdmin = user.role === 'ADMIN';
      const effectiveBranchId = isAdmin ? undefined : branchId;

      if (!effectiveBranchId && !isAdmin) {
        return res.status(400).json({ message: 'Branch ID not found in user session' });
      }

      const employeeRepo = Source.getRepository(Employee);

      const employees = await employeeRepo.find({
        where: {
          status: EmployeeStatus.ACTIVE,
          ...(effectiveBranchId ? { branch_id: effectiveBranchId } : {}),
        },
        relations: ['branch'],
      });

      const payrollRepo = Source.getRepository(Payroll);
      const now = new Date();
      const currentMonth = req.query.month ? Number(req.query.month) : now.getMonth() + 1;
      const currentYear = req.query.year ? Number(req.query.year) : now.getFullYear();
      if (
        !Number.isInteger(currentMonth) ||
        currentMonth < 1 ||
        currentMonth > 12 ||
        !Number.isInteger(currentYear)
      ) {
        return res.status(400).json({ message: 'A valid payroll month and year are required' });
      }

      const payrollData = await Promise.all(
        employees.map(async (emp) => {
          const record = await payrollRepo.findOne({
            where: {
              employee_id: emp.id,
              month: currentMonth,
              year: currentYear,
            },
          });

          return {
            id: emp.id,
            name:
              `${emp.first_name || ''} ${emp.last_name || ''}`.trim() || emp.email.split('@')[0],
            email: emp.email,
            role: emp.role,
            branch_name: emp.branch?.name || 'N/A',
            department: (() => {
              if (emp.role === 'HR') return 'HR';
              if (emp.role === 'MANAGER') return 'Management';
              if (emp.role === 'ADMIN') return 'Administration';

              const jobLabels: Record<string, string> = {
                SALES: 'Sales',
                RENT_LEASE: 'Rent & Lease',
                CRM: 'CRM',
                MANAGER: 'Manager',
                FINANCE_SALES: 'Finance - Sales',
                FINANCE_RENT_LEASE: 'Finance - Rent & Lease',
                FINANCE_MANAGER: 'Finance Manager',
              };

              const job = emp.employee_job || emp.finance_job;
              return job ? jobLabels[job] || job : emp.role;
            })(),
            // Employee salary is the authoritative base salary.  A payroll row
            // is a monthly calculation and must not overwrite the salary that
            // was entered when the employee was created.
            salary:
              emp.salary !== null && emp.salary !== undefined
                ? emp.salary
                : (record?.base_salary_snapshot ?? record?.salary_amount ?? 0),
            leave_days: record ? record.leave_days : 2,
            status: record ? record.status : PayrollStatus.PENDING,
            paid_date: record ? record.paid_date : null,
            payroll_id: record ? record.id : null,
          };
        }),
      );

      return res.status(200).json(payrollData);
    } catch (error) {
      logger.error('Error fetching payroll summary:', error);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async createPayroll(req: Request, res: Response) {
    try {
      const { employee_id, salary_amount, month, year } = req.body;

      if (!employee_id || !salary_amount) {
        return res.status(400).json({ message: 'Employee ID and salary amount are required' });
      }

      const employeeRepo = Source.getRepository(Employee);
      const employee = await employeeRepo.findOne({
        where: { id: employee_id },
      });

      if (!employee) {
        return res.status(404).json({ message: 'Employee not found' });
      }

      const employeeBranchId = employee.branch_id;
      if (!employeeBranchId) {
        return res.status(400).json({ message: 'Employee is not assigned to any branch' });
      }

      const payrollRepo = Source.getRepository(Payroll);

      const now = new Date();
      const payrollMonth = month || now.getMonth() + 1;
      const payrollYear = year || now.getFullYear();

      const existingPayroll = await payrollRepo.findOne({
        where: { employee_id, month: payrollMonth, year: payrollYear },
      });

      if (existingPayroll) {
        return res
          .status(400)
          .json({ message: 'Payroll record already exists for this month and year' });
      }

      const newPayroll = payrollRepo.create({
        employee_id,
        branch_id: employeeBranchId,
        month: payrollMonth,
        year: payrollYear,
        salary_amount: parseFloat(salary_amount),
        status: PayrollStatus.PENDING,
        paid_date: null,
        work_days: 25,
        leave_days: 0,
      });

      try {
        await payrollRepo.save(newPayroll);
      } catch (saveErr: unknown) {
        const pgErr = saveErr as { code?: string };
        if (pgErr.code === '23505') {
          return res
            .status(409)
            .json({ message: 'Payroll record already exists for this month and year' });
        }
        throw saveErr;
      }

      const actingRole = (req.user as AccessTokenPayload | undefined)?.role;
      const employeeName =
        `${employee.first_name || ''} ${employee.last_name || ''}`.trim() || employee.email;
      await notifyHrOfPayrollEvent(
        actingRole,
        'Payroll Record Created',
        `A payroll record for ${employeeName} (${payrollMonth}/${payrollYear}) was created with status ${newPayroll.status}.`,
        { payroll_id: newPayroll.id, employee_id, month: payrollMonth, year: payrollYear },
      );

      return res
        .status(201)
        .json({ message: 'Payroll record created successfully', payroll: newPayroll });
    } catch (error) {
      logger.error('Error creating payroll record:', error);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async updatePayroll(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { salary_amount, leave_days } = req.body;

      const payrollRepo = Source.getRepository(Payroll);
      const payroll = await payrollRepo.findOne({
        where: { id: id as string },
        relations: ['employee'],
      });

      if (!payroll) {
        return res.status(404).json({ message: 'Payroll record not found' });
      }

      if (salary_amount !== undefined) payroll.salary_amount = parseFloat(salary_amount);
      if (leave_days !== undefined) payroll.leave_days = parseInt(leave_days);

      await payrollRepo.save(payroll);

      return res.status(200).json({ message: 'Payroll record updated successfully', payroll });
    } catch (error) {
      logger.error('Error updating payroll record:', error);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

  /**
   * Payroll is the source of truth for the monthly HR attendance view.  We do
   * not manufacture daily attendance from random values: when HR marks a
   * payroll row, the table and both charts receive those exact totals.
   */
  static async getAttendanceSummary(req: Request, res: Response) {
    try {
      const user = req.user as AccessTokenPayload;
      const now = new Date();
      const month = Number(req.query.month || now.getMonth() + 1);
      const year = Number(req.query.year || now.getFullYear());
      if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year)) {
        throw new AppError('A valid month and year are required', 400);
      }
      const employeeWhere: Record<string, unknown> = { status: EmployeeStatus.ACTIVE };
      if (user.role !== 'ADMIN') {
        if (!user.branchId) throw new AppError('Branch ID not found in user session', 400);
        employeeWhere.branch_id = user.branchId;
      }
      const employees = await Source.getRepository(Employee).find({
        where: employeeWhere,
        relations: ['branch'],
        order: { first_name: 'ASC', last_name: 'ASC' },
      });
      const payrolls = await Source.getRepository(Payroll).find({ where: { month, year } });
      const byEmployee = new Map(payrolls.map((payroll) => [payroll.employee_id, payroll]));
      const rows = employees.map((employee) => {
        const payroll = byEmployee.get(employee.id);
        const presentDays = Number(payroll?.present_days || 0);
        const leaveDays = Number(payroll?.leave_days || 0);
        return {
          ...employee,
          attendanceCount: presentDays,
          leaveCount: leaveDays,
          lateCount: Number(payroll?.late_marks || 0),
          todayStatus: presentDays > 0 ? 'Present' : leaveDays > 0 ? 'On Leave' : 'Not marked',
        };
      });
      return res.json({ success: true, data: { month, year, employees: rows } });
    } catch (error) {
      logger.error('Error fetching attendance summary:', error);
      return res
        .status(error instanceof AppError ? error.statusCode : 500)
        .json({ message: error instanceof Error ? error.message : 'Internal server error' });
    }
  }

  static async getPayrollStats(req: Request, res: Response) {
    try {
      const user = req.user as AccessTokenPayload;
      const branchId = user.branchId;
      const isAdmin = user.role === 'ADMIN';

      if (!branchId && !isAdmin) {
        return res.status(400).json({ message: 'Branch ID not found in user session' });
      }

      const year = req.query.year ? parseInt(req.query.year as string, 10) : undefined;

      const payrollRepo = Source.getRepository(Payroll);
      const qb = payrollRepo
        .createQueryBuilder('payroll')
        .innerJoin('payroll.employee', 'employee')
        .where('payroll.status = :status', { status: PayrollStatus.PAID });

      if (branchId && branchId !== 'All') {
        qb.andWhere('employee.branch_id = :branchId', { branchId });
      }

      if (year) {
        qb.andWhere('payroll.year = :year', { year });
      }

      const totalRes = await qb.select('SUM(payroll.salary_amount)', 'total').getRawOne();

      const monthlyRes = await qb
        .select("TO_CHAR(MAKE_DATE(payroll.year, payroll.month, 1), 'YYYY-MM')", 'month')
        .addSelect('SUM(payroll.salary_amount)', 'total')
        .groupBy("TO_CHAR(MAKE_DATE(payroll.year, payroll.month, 1), 'YYYY-MM')")
        .orderBy('month', 'ASC')
        .getRawMany();

      return res.status(200).json({
        totalSalaries: parseFloat(totalRes?.total) || 0,
        monthlySalaries: monthlyRes.map((r) => ({
          month: r.month,
          total: parseFloat(r.total) || 0,
        })),
      });
    } catch (error) {
      logger.error('Error fetching payroll stats:', error);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async getEmployeePayrollHistory(req: Request, res: Response) {
    try {
      const { employeeId } = req.params;

      if (!employeeId) {
        return res.status(400).json({ message: 'Employee ID is required' });
      }

      const payrollRepo = Source.getRepository(Payroll);
      const history = await payrollRepo.find({
        where: { employee_id: employeeId as string },
        order: { year: 'DESC', month: 'DESC' },
      });

      return res.status(200).json(history);
    } catch (error) {
      logger.error('Error fetching employee payroll history:', error);
      return res.status(500).json({ message: 'Internal server error' });
    }
  }

  static async getMyPayrollHistory(req: Request, res: Response) {
    req.params.employeeId = (req.user as AccessTokenPayload).userId;
    return PayrollController.getEmployeePayrollHistory(req, res);
  }
}
