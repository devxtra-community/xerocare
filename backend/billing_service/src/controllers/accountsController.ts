import { Request, Response, NextFunction } from 'express';
import { Source } from '../config/dataSource';
import { CashBankAccount } from '../entities/cashBankAccountEntity';
import { CashbookEntry } from '../entities/cashbookEntryEntity';
import { ExpenseEntry } from '../entities/expenseEntryEntity';
import { DepreciationBrandRule } from '../entities/depreciationBrandRuleEntity';
import { DepreciationModelRule } from '../entities/depreciationModelRuleEntity';
import { AssetDepreciationRegister } from '../entities/assetDepreciationRegisterEntity';
import { DepreciationJournalEntry } from '../entities/depreciationJournalEntryEntity';
import { DepreciationJournalLine } from '../entities/depreciationJournalLineEntity';
import { ManualReceivable } from '../entities/manualReceivableEntity';
import { assertSettleable } from '../utils/settlementGuard';
import {
  PaymentDirection,
  SettlementApprovalStatus,
  requiresSettlementApproval,
} from '../entities/settlementApproval';
import { ReceivablePayment } from '../entities/receivablePaymentEntity';
import { ManualPayable } from '../entities/manualPayableEntity';
import { PayablePayment } from '../entities/payablePaymentEntity';
import { EquityEntry, EquityType } from '../entities/equityEntryEntity';
import { Owner } from '../entities/ownerEntity';
import { assertOwnerUsableInBranch } from './ownerController';
import { Invoice } from '../entities/invoiceEntity';
import { CreditNote } from '../entities/creditNoteEntity';
import { PaymentTransaction } from '../entities/paymentTransactionEntity';
import { GuaranteeCheque } from '../entities/guaranteeChequeEntity';
import { PaymentLedger } from '../entities/paymentLedgerEntity';
import { ExchangeRate } from '../entities/exchangeRateEntity';
import { AccountReconciliation } from '../entities/accountReconciliationEntity';
import { AppError } from '../errors/appError';
import { generateDepreciationSchedule, depreciationForPeriod } from '../utils/depreciation';
import { applyBranchQB } from '../middlewares/branchFilterMiddleware';
import { CountryTaxRule } from '../entities/countryTaxRuleEntity';
import { VatRemittance } from '../entities/vatRemittanceEntity';
import { EmployeeExpenseRequest } from '../entities/employeeExpenseRequestEntity';
import {
  computeProfitAndLoss,
  computeBalanceSheet,
  ALL_TIME_START,
  getVatCreditBreakdown,
  internalGet,
  loadExchangeRates,
} from '../utils/accountsShared';
import { Cheque } from '../entities/chequeEntity';
import { SalePaymentRequest } from '../entities/salePaymentRequestEntity';
import { ContractAgreement } from '../entities/contractAgreementEntity';
import { UsageRecord } from '../entities/usageRecordEntity';

// Nil UUID used as createdBy when no real user ID is available (cashbook_entries.createdBy UUID NOT NULL).
const SYSTEM_UUID = '00000000-0000-0000-0000-000000000000';

// ─── INTERNAL SERVICE HELPER ──────────────────────────────────────────────────

async function internalFetchJSON<T>(
  url: string,
  options?: { method?: string; body?: string },
): Promise<T | null> {
  try {
    const { sign } = await import('jsonwebtoken');
    const token = sign(
      { userId: 'billing_service', role: 'ADMIN' },
      process.env.ACCESS_SECRET as string,
      { expiresIn: '1m' },
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, {
      method: options?.method ?? 'GET',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        'x-internal-service': 'billing',
        'Content-Type': 'application/json',
      },
      body: options?.body,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[Billing] internal call failed ${url}:`, msg);
    return null;
  }
}
import { postCashbookEntry, requireCashAccount } from '../services/cashbookService';
import { logger } from '../config/logger';
import { nowInBusinessTz, todayInBusinessTz } from '../utils/businessDate';

// Business-timezone calendar date of a naive timestamp column. Mirrors the helper in
// accountsShared.ts — see the long comment there for why a plain CAST(col AS DATE)
// silently drops every transaction recorded after ~21:30 business time.
const BUSINESS_TZ_SQL = process.env.BUSINESS_TIMEZONE ?? 'Asia/Qatar';
const bizDateSql = (col: string) =>
  `((${col} AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE '${BUSINESS_TZ_SQL}')::date`;

// ─── PERIOD HELPER ─────────────────────────────────────────────────────────────

function getPeriodRange(period?: string): { fromDate: string; toDate: string } {
  // Use business timezone so early-morning UTC moments land on the correct local month/year.
  // NOTE: Avoid toISOString() for date-only values — it converts to UTC which produces
  // off-by-one dates for UTC+ timezones (e.g. July 1 00:00 IST = June 30 18:30 UTC).
  const { year: y, month0: m } = nowInBusinessTz();
  const pad = (n: number) => String(n).padStart(2, '0');
  // lastDayOf: day=0 trick gives the last day of the previous month
  const lastDayOf = (yr: number, mo1: number) => new Date(yr, mo1, 0).getDate();

  switch (period) {
    case 'this_month': {
      const mo = m + 1; // 1-indexed month
      return { fromDate: `${y}-${pad(mo)}-01`, toDate: `${y}-${pad(mo)}-${pad(lastDayOf(y, mo))}` };
    }
    case 'last_month': {
      const mo = m === 0 ? 12 : m; // m is 0-indexed; last month in 1-indexed
      const yr = m === 0 ? y - 1 : y;
      return {
        fromDate: `${yr}-${pad(mo)}-01`,
        toDate: `${yr}-${pad(mo)}-${pad(lastDayOf(yr, mo))}`,
      };
    }
    case 'this_quarter': {
      const q = Math.floor(m / 3); // 0-indexed quarter
      const qStartMo = q * 3 + 1; // 1-indexed start month
      const qEndMo = q * 3 + 3; // 1-indexed end month
      return {
        fromDate: `${y}-${pad(qStartMo)}-01`,
        toDate: `${y}-${pad(qEndMo)}-${pad(lastDayOf(y, qEndMo))}`,
      };
    }
    case 'last_year':
      return { fromDate: `${y - 1}-01-01`, toDate: `${y - 1}-12-31` };
    case 'this_year':
    default:
      return { fromDate: `${y}-01-01`, toDate: `${y}-12-31` };
  }
}

// ─── CASH & BANK ACCOUNTS ────────────────────────────────────────────────────

export const getCashBankAccounts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(CashBankAccount);
    const qb = repo.createQueryBuilder('a').where('a.isActive = :active', { active: true });
    applyBranchQB(qb as never, 'a', req.branchFilter ?? []);
    qb.orderBy('a.name', 'ASC');
    const accounts = await qb.getMany();
    res.json({ success: true, data: accounts });
  } catch (err) {
    next(err);
  }
};

// The only equity types a fresh opening balance can be attributed to. SHARE_CAPITAL and
// OWNER_CONTRIBUTION are two of the six types CREATABLE_EQUITY_TYPES already offers on
// the Equity page — reused as-is rather than inventing a parallel category list, so
// there's one consistent set of capital-injection categories across the app.
// OPENING_BALANCE_EQUITY (not on that list — it's not manually creatable there, only via
// this auto-create path) is the "no further categorization needed" option: it's already
// correctly folded into the Balance Sheet's Owner Capital bucket (see accountsShared.ts),
// unlike the generic EquityType 'OTHER', which is never summed into any Balance Sheet
// total — offering 'OTHER' here would silently break isBalanced the moment it was picked.
const OPENING_BALANCE_SOURCES = ['SHARE_CAPITAL', 'OWNER_CONTRIBUTION', 'OPENING_BALANCE_EQUITY'];
const OPENING_BALANCE_OWNER_TRACKED_SOURCES = ['SHARE_CAPITAL', 'OWNER_CONTRIBUTION'];

export const createCashBankAccount = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const branchId = req.user?.branchId ?? req.branchFilter?.[0] ?? req.body.branchId;
    const openingBalance = Number(req.body.openingBalance ?? 0);
    const openingBalanceSource = req.body.openingBalanceSource as string | undefined;

    // A non-zero opening balance is an asset with no origin unless it's matched by an
    // equity entry — otherwise the Balance Sheet balances by coincidence, not by
    // construction. A zero opening balance is a brand-new empty account: nothing to
    // offset, so no source is required and no equity entry is created.
    if (openingBalance > 0) {
      if (!openingBalanceSource || !OPENING_BALANCE_SOURCES.includes(openingBalanceSource)) {
        throw new AppError(
          'A source is required for a non-zero opening balance (Share Capital, Owner Contribution, or Other)',
          400,
        );
      }
      if (
        OPENING_BALANCE_OWNER_TRACKED_SOURCES.includes(openingBalanceSource) &&
        !req.body.ownerId
      ) {
        throw new AppError('Select an owner/shareholder for this opening balance source', 400);
      }
      // This form never checked the owner's branch, so another branch's contributor
      // could be posted into this branch's equity through the opening balance.
      if (OPENING_BALANCE_OWNER_TRACKED_SOURCES.includes(openingBalanceSource)) {
        await assertOwnerUsableInBranch(req.body.ownerId as string, branchId);
      }
    }

    let saved!: CashBankAccount;
    let equityEntry: EquityEntry | undefined;
    // Account + its matching equity entry are created atomically — a plain two-step
    // save could leave an orphaned account with a seeded balance and no documented
    // origin if the second save ever threw (see the earlier non-transactional version's
    // gap, quoted in the git history / task notes for this change).
    await Source.transaction(async (em) => {
      const repo = em.getRepository(CashBankAccount);
      const account = repo.create({
        ...req.body,
        branchId,
        currentBalance: openingBalance,
      }) as unknown as CashBankAccount;
      saved = await repo.save(account);

      if (openingBalance > 0) {
        const equityRepo = em.getRepository(EquityEntry);
        const count = await equityRepo.count();
        const isShareCapital = openingBalanceSource === 'SHARE_CAPITAL';
        const isOwnerTracked = OPENING_BALANCE_OWNER_TRACKED_SOURCES.includes(
          openingBalanceSource as string,
        );
        const entry = equityRepo.create({
          entryNo: `EQ-${new Date().getFullYear()}-${String(count + 1).padStart(4, '0')}`,
          date: (req.body.openingDate as string) || new Date().toISOString().slice(0, 10),
          type: openingBalanceSource as EquityType,
          description: `Opening balance — ${saved.name}`,
          amount: openingBalance,
          currency: saved.currency || 'AED',
          branchId,
          linkedCashAccountId: saved.id,
          ownerId: isOwnerTracked ? req.body.ownerId : undefined,
          numberOfShares:
            isShareCapital && req.body.numberOfShares ? Number(req.body.numberOfShares) : undefined,
          pricePerShare:
            isShareCapital && req.body.pricePerShare ? Number(req.body.pricePerShare) : undefined,
          documentUrl: isShareCapital ? req.body.documentUrl || undefined : undefined,
          notes:
            'Auto-created at account creation to give the opening balance a documented origin.',
          createdBy: req.user?.userId ?? req.body.createdBy,
        }) as unknown as EquityEntry;
        equityEntry = await equityRepo.save(entry);
      }
    });

    res.status(201).json({ success: true, data: saved, equityEntry });
  } catch (err) {
    next(err);
  }
};

export const updateCashBankAccount = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(CashBankAccount);
    const id = req.params.id as string;
    const account = await repo.findOne({ where: { id } });
    if (!account) throw new AppError('Account not found', 404);
    const branchFilter: string[] = req.branchFilter ?? [];
    if (branchFilter.length > 0 && !branchFilter.includes(account.branchId)) {
      throw new AppError('You do not have permission to modify this account', 403);
    }
    Object.assign(account, req.body);
    const saved = await repo.save(account);
    res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const deleteCashBankAccount = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(CashBankAccount);
    const id = req.params.id as string;
    const branchFilter: string[] = req.branchFilter ?? [];
    if (branchFilter.length > 0) {
      const account = await repo.findOne({ where: { id } });
      if (!account) throw new AppError('Account not found', 404);
      if (!branchFilter.includes(account.branchId)) {
        throw new AppError('You do not have permission to delete this account', 403);
      }
    }
    await repo.update(id, { isActive: false });
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
};

// ─── CASHBOOK ENTRIES ─────────────────────────────────────────────────────────

export const getCashbookEntries = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(CashbookEntry);
    const { accountId, fromDate, toDate, entryType } = req.query;
    const qb = repo.createQueryBuilder('e').leftJoinAndSelect('e.account', 'account');
    applyBranchQB(qb as never, 'e', req.branchFilter ?? []);
    if (accountId) qb.andWhere('e.accountId = :accountId', { accountId });
    if (entryType) qb.andWhere('e.entryType = :entryType', { entryType });
    if (fromDate) qb.andWhere('e.date >= :fromDate', { fromDate });
    if (toDate) qb.andWhere('e.date <= :toDate', { toDate });
    qb.orderBy('e.date', 'DESC').addOrderBy('e.createdAt', 'DESC');
    const entries = await qb.getMany();
    res.json({ success: true, data: entries });
  } catch (err) {
    next(err);
  }
};

export const createCashbookEntry = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // P2-1: Hard-reject manual entries that reference non-existent same-service records.
    if (req.body.linkedInvoiceId) {
      const exists = await Source.getRepository(Invoice).findOne({
        where: { id: req.body.linkedInvoiceId },
        select: ['id'],
      });
      if (!exists) throw new AppError(`Invoice ${req.body.linkedInvoiceId} not found`, 400);
    }
    if (req.body.linkedExpenseId) {
      const exists = await Source.getRepository(ExpenseEntry).findOne({
        where: { id: req.body.linkedExpenseId },
        select: ['id'],
      });
      if (!exists) throw new AppError(`Expense ${req.body.linkedExpenseId} not found`, 400);
    }

    // Generate reference before transaction to avoid holding lock during count
    if (!req.body.referenceNo) {
      const count = await Source.getRepository(CashbookEntry).count();
      req.body.referenceNo = `CB-${new Date().getFullYear()}-${String(count + 1).padStart(4, '0')}`;
    }
    const branchId = req.user?.branchId ?? req.branchFilter?.[0] ?? req.body.branchId;
    const saved = await postCashbookEntry({
      referenceNo: req.body.referenceNo,
      date: req.body.date,
      entryType: req.body.entryType,
      amount: Number(req.body.amount),
      category: req.body.category,
      branchId,
      createdBy: req.user?.userId ?? req.body.createdBy,
      paymentMode: req.body.paymentMode,
      accountId: req.body.accountId,
      linkedInvoiceId: req.body.linkedInvoiceId,
      linkedPoId: req.body.linkedPoId,
      linkedExpenseId: req.body.linkedExpenseId,
      description: req.body.description,
      chequeNo: req.body.chequeNo,
      notes: req.body.notes,
    });

    res.status(201).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

// P2-2: Reverse a MANUAL cashbook entry — creates an offsetting entry and marks the original.
export const reverseCashbookEntry = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const repo = Source.getRepository(CashbookEntry);
    const original = await repo.findOne({ where: { id } });
    if (!original) throw new AppError('Cashbook entry not found', 404);
    const branchFilter: string[] = req.branchFilter ?? [];
    if (branchFilter.length > 0 && !branchFilter.includes(original.branchId)) {
      throw new AppError('You do not have permission to reverse this entry', 403);
    }
    if (original.sourceType) {
      throw new AppError(
        'Only MANUAL cashbook entries can be reversed. Correct the source record (invoice / expense) to reverse AUTO entries.',
        400,
      );
    }
    if (original.isReversed) throw new AppError('Entry has already been reversed', 400);

    const branchId = original.branchId;
    const userId = req.user?.userId ?? SYSTEM_UUID;

    // Build the reversing entry — opposite type, same amount, same account
    const reversalRefCount = await repo.count();
    const reversalRef = `REV-${original.referenceNo}-${String(reversalRefCount + 1).padStart(4, '0')}`;
    const reversalType: 'RECEIPT' | 'PAYMENT' =
      original.entryType === 'RECEIPT' ? 'PAYMENT' : 'RECEIPT';

    const reversal = await postCashbookEntry({
      referenceNo: reversalRef,
      date: todayInBusinessTz(),
      entryType: reversalType,
      amount: Number(original.amount),
      category: 'REVERSAL',
      branchId,
      createdBy: userId,
      paymentMode: original.paymentMode,
      accountId: original.accountId,
      description: `Reversal of ${original.referenceNo}`,
      notes: `Auto-generated reversal for entry ${original.referenceNo}`,
    });

    // Mark the original as reversed
    await repo.update(id, { isReversed: true, reversedById: reversal.id });

    res.status(201).json({ success: true, data: reversal });
  } catch (err) {
    next(err);
  }
};

// P2-1: Admin — list cashbook entries where linked_po_id was found orphaned by the nightly cron.
export const getOrphanedCashbookEntries = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (req.user?.role !== 'ADMIN') throw new AppError('Admin access required', 403);
    const repo = Source.getRepository(CashbookEntry);
    const orphans = await repo.find({
      where: { isPoOrphaned: true },
      order: { createdAt: 'DESC' },
      take: 200,
    });
    res.json({ success: true, data: orphans, count: orphans.length });
  } catch (err) {
    next(err);
  }
};

// ─── DAY BOOK ─────────────────────────────────────────────────────────────────

function toYmd(d: Date | string): string {
  // Always use the business timezone so entries near midnight land on the correct local day.
  // A plain DATE column string (e.g. "2026-07-10") passes through unchanged.
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  const date = typeof d === 'string' ? new Date(d) : d;
  return date.toLocaleDateString('en-CA', {
    timeZone: process.env.BUSINESS_TIMEZONE ?? 'Asia/Qatar',
  });
}

interface DayBookDay {
  date: string;
  totalReceipts: number;
  totalPayments: number;
  net: number;
  transactionCount: number;
  entries: CashbookEntry[];
}

// Cash day book: per-day total earnings (receipts), total expenses (payments) and transactions.
// Merges data from four sources to guarantee completeness:
//  1. cashbook_entries  — auto-posted + manual entries (primary)
//  2. payment_transactions — invoice receipts not yet mirrored into cashbook
//  3. expense_entries (PAID/APPROVED) — expense payments not yet mirrored into cashbook
//  4. payment_ledgers  — legacy invoice receipts (old payment path) not yet backfilled
export const getDayBook = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { fromDate, toDate, accountId } = req.query;
    const { toBusinessDate } = await import('../utils/businessDate');
    const today = todayInBusinessTz();
    const from = (fromDate as string) || today;
    const to = (toDate as string) || from;
    const branchFilter = req.branchFilter ?? [];

    // ── 1. Cashbook entries (primary source) ────────────────────────────────
    const cbRepo = Source.getRepository(CashbookEntry);
    const cbQb = cbRepo.createQueryBuilder('e');
    applyBranchQB(cbQb as never, 'e', branchFilter);
    cbQb.andWhere('e.date >= :from', { from }).andWhere('e.date <= :to', { to });
    if (accountId) cbQb.andWhere('e.accountId = :accountId', { accountId });
    cbQb.orderBy('e.date', 'DESC').addOrderBy('e.createdAt', 'DESC');
    const cbEntries = await cbQb.getMany();

    // Track which source IDs are already in cashbook (idempotency)
    const postedInvoiceTxIds = new Set<string>();
    const postedExpenseIds = new Set<string>();
    for (const e of cbEntries) {
      // Both the legacy direct-invoice-payment path (sourceType INVOICE_PAYMENT) and the
      // SalePaymentRequest-approval path (sourceType SALE_PAYMENT, see approveSalePayment)
      // store the real PaymentTransaction id as sourceId — either one already mirrors that
      // transaction in the cashbook, so both must suppress the synthetic row below or every
      // SALE_PAYMENT collection (the entire Bill-collection flow) shows up twice: once as
      // its real cashbook entry, once again as an "unmirrored" payment_transactions row.
      if ((e.sourceType === 'INVOICE_PAYMENT' || e.sourceType === 'SALE_PAYMENT') && e.sourceId)
        postedInvoiceTxIds.add(e.sourceId);
      if (e.sourceType === 'EXPENSE' && e.sourceId) postedExpenseIds.add(e.sourceId);
    }

    // ── 2. Payment transactions not yet in cashbook ─────────────────────────
    // Join with invoices to get branchId for filtering
    const txRepo = Source.getRepository(PaymentTransaction);
    const txQb = txRepo
      .createQueryBuilder('tx')
      .leftJoinAndSelect('tx.invoice', 'inv')
      .where(`CAST(tx.transaction_date AS DATE) >= :from`, { from })
      .andWhere(`CAST(tx.transaction_date AS DATE) <= :to`, { to });

    if (branchFilter.length > 0) {
      txQb.andWhere('inv.branchId IN (:...branches)', { branches: branchFilter });
    }
    const allTxs = await txQb.getMany();
    // Synthetic cashbook-style entries for unmirrored payment transactions
    const synthReceipts: CashbookEntry[] = allTxs
      .filter((tx) => !postedInvoiceTxIds.has(tx.id))
      .map((tx) => {
        const e = new CashbookEntry();
        e.id = tx.id;
        e.referenceNo = tx.referenceNumber ?? `RCPT-${tx.id.slice(0, 8).toUpperCase()}`;
        e.date = new Date(toBusinessDate(tx.transactionDate));
        e.entryType = 'RECEIPT';
        e.amount = Number(tx.amount);
        e.category = 'Customer Payment';
        e.description = tx.invoice
          ? `Receipt for invoice ${tx.invoice.invoiceNumber}`
          : 'Invoice Receipt';
        e.paymentMode = tx.paymentMode;
        e.branchId = tx.invoice?.branchId ?? '';
        e.createdAt = tx.createdAt;
        e.isReversed = false;
        e.sourceType = 'INVOICE_PAYMENT';
        e.sourceId = tx.id;
        return e;
      });

    // ── 3. Paid expense entries not yet in cashbook ──────────────────────────
    const expRepo = Source.getRepository(ExpenseEntry);
    const expQb = expRepo
      .createQueryBuilder('exp')
      .where('exp.status IN (:...statuses)', { statuses: ['PAID', 'APPROVED'] })
      .andWhere(`COALESCE(exp.paymentDate, exp.date) BETWEEN :from AND :to`, { from, to });
    applyBranchQB(expQb as never, 'exp', branchFilter);
    const paidExpenses = await expQb.getMany();
    const synthPayments: CashbookEntry[] = paidExpenses
      // Card-processing fees are withheld by the acquirer. Their ExpenseEntry is
      // linked to the settlement bank account for audit/GL, while the corresponding
      // net receipt is the sole cashbook movement; synthesizing an expense payment
      // here would show a second bank outflow that never occurred.
      .filter((exp) => exp.category !== 'CARD_PROCESSING_FEE' && !postedExpenseIds.has(exp.id))
      .map((exp) => {
        const e = new CashbookEntry();
        e.id = exp.id;
        e.referenceNo = exp.expenseNo ?? `EXP-${exp.id.slice(0, 8).toUpperCase()}`;
        e.date = new Date(exp.paymentDate ?? exp.date);
        e.entryType = 'PAYMENT';
        e.amount = Number(exp.netAmount);
        e.category = exp.category;
        e.description = exp.description;
        e.paymentMode = exp.paymentMode;
        e.branchId = exp.branchId;
        e.createdAt = exp.createdAt;
        e.isReversed = false;
        e.sourceType = 'EXPENSE';
        e.sourceId = exp.id;
        return e;
      });

    // ── 4. Legacy payment_ledgers not yet backfilled into cashbook ───────────
    const lpRepo = Source.getRepository(PaymentLedger);
    const lpQb = lpRepo
      .createQueryBuilder('lp')
      .leftJoinAndSelect('lp.invoice', 'lpInv')
      .where(`lp.paymentDate >= :from`, { from })
      .andWhere(`lp.paymentDate <= :to`, { to });
    if (branchFilter.length > 0) {
      lpQb.andWhere('lpInv.branchId IN (:...lpBranches)', { lpBranches: branchFilter });
    }
    const legacyPayments = await lpQb.getMany();
    // Exclude any already backfilled into cashbook (sourceId = lp.id in cashbook_entries)
    const synthLegacyReceipts: CashbookEntry[] = legacyPayments
      .filter((lp) => !postedInvoiceTxIds.has(lp.id))
      .map((lp) => {
        const e = new CashbookEntry();
        e.id = lp.id;
        e.referenceNo = lp.referenceNumber ?? `RCPT-${lp.id.slice(0, 8).toUpperCase()}`;
        e.date = new Date(toYmd(lp.paymentDate));
        e.entryType = 'RECEIPT';
        e.amount = Number(lp.amountPaid);
        e.category = 'Customer Payment';
        e.description = lp.invoice
          ? `Receipt for invoice ${lp.invoice.invoiceNumber}`
          : 'Invoice Receipt (Legacy)';
        e.paymentMode = lp.paymentMode;
        e.branchId = lp.invoice?.branchId ?? '';
        e.createdAt = lp.createdAt;
        e.isReversed = false;
        e.sourceType = 'INVOICE_PAYMENT';
        e.sourceId = lp.id;
        return e;
      });

    // ── Merge & aggregate ────────────────────────────────────────────────────
    const allEntries = [
      ...cbEntries,
      ...synthReceipts,
      ...synthPayments,
      ...synthLegacyReceipts,
    ].sort((a, b) => {
      const da = toYmd(a.date);
      const db = toYmd(b.date);
      if (da !== db) return da < db ? 1 : -1; // most recent day first
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

    const dayMap = new Map<string, DayBookDay>();
    let grandReceipts = 0;
    let grandPayments = 0;
    for (const e of allEntries) {
      const key = toYmd(e.date);
      let day = dayMap.get(key);
      if (!day) {
        day = {
          date: key,
          totalReceipts: 0,
          totalPayments: 0,
          net: 0,
          transactionCount: 0,
          entries: [],
        };
        dayMap.set(key, day);
      }
      const amt = Number(e.amount);
      if (e.entryType === 'RECEIPT') {
        day.totalReceipts += amt;
        grandReceipts += amt;
      } else {
        day.totalPayments += amt;
        grandPayments += amt;
      }
      day.transactionCount += 1;
      day.entries.push(e);
    }

    const days = Array.from(dayMap.values())
      .map((d) => ({ ...d, net: d.totalReceipts - d.totalPayments }))
      .sort((a, b) => (a.date < b.date ? 1 : -1));

    res.json({
      success: true,
      data: {
        fromDate: from,
        toDate: to,
        days,
        totals: {
          totalReceipts: grandReceipts,
          totalPayments: grandPayments,
          net: grandReceipts - grandPayments,
          transactionCount: allEntries.length,
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── EXPENSE ENTRIES ──────────────────────────────────────────────────────────

// Posts a PAID expense into the cashbook (day book) as a PAYMENT. Idempotent — but no
// longer "best effort": a posting failure (most commonly, no matching Cash/Bank
// account for the branch) now throws instead of being logged and swallowed, which
// used to let an expense sit marked PAID with no real cash movement behind it.
async function postExpensePayment(expense: ExpenseEntry, userId?: string): Promise<void> {
  await postCashbookEntry({
    date: expense.paymentDate ?? expense.date,
    entryType: 'PAYMENT',
    amount: Number(expense.netAmount),
    category: expense.category,
    branchId: expense.branchId,
    createdBy: userId ?? expense.createdBy ?? SYSTEM_UUID,
    paymentMode: expense.paymentMode,
    accountId: expense.paidFrom,
    autoResolveAccount: true,
    linkedExpenseId: expense.id,
    description: expense.description,
    chequeNo: expense.referenceNo,
    notes: expense.notes,
    sourceType: 'EXPENSE',
    sourceId: expense.id,
  });
}

export const getExpenseEntries = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ExpenseEntry);
    const { category, status, fromDate, toDate, isPrepayment } = req.query;
    const qb = repo.createQueryBuilder('e');
    applyBranchQB(qb as never, 'e', req.branchFilter ?? []);
    if (category) qb.andWhere('e.category = :category', { category });
    // Accepts one status or a comma-separated list ("APPROVED,PAID"). Payables needs both
    // an unpaid expense and a settled one on the same table — a single-value match forced
    // the page to choose, and choosing APPROVED made an expense vanish the moment it was
    // paid. A single value still behaves exactly as before.
    if (status) {
      const statuses = String(status)
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
      if (statuses.length === 1) qb.andWhere('e.status = :status', { status: statuses[0] });
      else if (statuses.length > 1) qb.andWhere('e.status IN (:...statuses)', { statuses });
    }
    if (fromDate) qb.andWhere('e.date >= :fromDate', { fromDate });
    if (toDate) qb.andWhere('e.date <= :toDate', { toDate });
    if (isPrepayment !== undefined) {
      qb.andWhere('e.isPrepayment = :isPrepayment', { isPrepayment: isPrepayment === 'true' });
    }
    // Tie-broken on createdAt: `date` is day-precision, so same-day expenses would
    // otherwise come back in an arbitrary order that changes as rows are edited.
    qb.orderBy('e.date', 'DESC').addOrderBy('e.createdAt', 'DESC');
    const entries = await qb.getMany();
    res.json({ success: true, data: entries });
  } catch (err) {
    next(err);
  }
};

export const createExpenseEntry = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ExpenseEntry);
    if (!req.body.expenseNo) {
      const count = await repo.count();
      req.body.expenseNo = `EXP-${new Date().getFullYear()}-${String(count + 1).padStart(4, '0')}`;
    }
    const entry = repo.create({
      ...req.body,
      branchId: req.user?.branchId ?? req.branchFilter?.[0] ?? req.body.branchId,
      createdBy: req.user?.userId ?? req.body.createdBy,
    }) as unknown as ExpenseEntry;

    // Validate before saving anything: creating an entry already marked PAID with no
    // real account behind it used to succeed silently (the day-book posting below was
    // best-effort). CHEQUE doesn't touch cash until cleared, so it's exempt.
    if (entry.status === 'PAID' && (entry.paymentMode ?? '').trim().toLowerCase() !== 'cheque') {
      await requireCashAccount(Source, {
        branchId: entry.branchId,
        paymentMode: entry.paymentMode,
        explicitAccountId: entry.paidFrom,
        amountToDeduct: Number(entry.netAmount),
      });
    }

    const saved = await repo.save(entry);
    // If created already-paid, mirror it into the day book.
    if (saved.status === 'PAID') {
      await postExpensePayment(saved, req.user?.userId);
    }
    res.status(201).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const updateExpenseEntry = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ExpenseEntry);
    const id = req.params.id as string;
    const entry = await repo.findOne({ where: { id } });
    if (!entry) throw new AppError('Expense not found', 404);
    if (entry.sourceReference?.startsWith('PAYROLL_BATCH:')) {
      throw new AppError(
        'Payroll salary expenses are maintained by the payroll batch and cannot be edited here',
        409,
      );
    }
    const branchFilter: string[] = req.branchFilter ?? [];
    if (branchFilter.length > 0 && !branchFilter.includes(entry.branchId)) {
      throw new AppError('You do not have permission to modify this expense', 403);
    }
    const wasPaid = entry.status === 'PAID';
    Object.assign(entry, req.body);

    // Same pre-flight validation as createExpenseEntry, for the same reason — only on
    // the transition into PAID (an already-PAID entry being edited isn't re-posting).
    if (
      entry.status === 'PAID' &&
      !wasPaid &&
      (entry.paymentMode ?? '').trim().toLowerCase() !== 'cheque'
    ) {
      await requireCashAccount(Source, {
        branchId: entry.branchId,
        paymentMode: entry.paymentMode,
        explicitAccountId: entry.paidFrom,
        amountToDeduct: Number(entry.netAmount),
      });
    }

    const saved = await repo.save(entry);
    // Post to the day book only on the transition into PAID (idempotent guard also protects).
    if (saved.status === 'PAID' && !wasPaid) {
      await postExpensePayment(saved, req.user?.userId);
    }
    res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

// Mark an expense PAID (records payment details) and post it to the cashbook / day book.
export const payExpenseEntry = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ExpenseEntry);
    const id = req.params.id as string;
    const entry = await repo.findOne({ where: { id } });
    if (!entry) throw new AppError('Expense not found', 404);
    if (entry.sourceReference?.startsWith('PAYROLL_BATCH:')) {
      throw new AppError(
        'Pay payroll salaries from the Payroll tab so each employee payment is tracked',
        409,
      );
    }
    if (entry.status === 'PAID') throw new AppError('Expense is already paid', 400);
    if (entry.status !== 'APPROVED')
      throw new AppError('Expense must be APPROVED before payment', 400);

    const {
      paidFrom,
      paymentMode,
      paymentDate,
      referenceNo,
      chequeNumber,
      chequeBankName,
      chequeDueDate,
    } = req.body as {
      paidFrom?: string;
      paymentMode?: string;
      paymentDate?: string;
      referenceNo?: string;
      chequeNumber?: string;
      chequeBankName?: string;
      chequeDueDate?: string;
    };

    const isCheque = (paymentMode ?? '').trim().toLowerCase() === 'cheque';

    // Block before writing anything: the expense used to be marked PAID and saved
    // regardless of whether the account below actually existed — the balance
    // deduction further down only logged a warning and skipped itself on a missing
    // account, leaving the expense showing paid with no real cash movement.
    if (!isCheque) {
      await requireCashAccount(Source, {
        branchId: entry.branchId,
        paymentMode,
        explicitAccountId: paidFrom ?? entry.paidFrom,
        amountToDeduct: Number(entry.netAmount),
      });
    }

    entry.status = 'PAID';
    entry.paidFrom = paidFrom ?? entry.paidFrom;
    entry.paymentMode = paymentMode ?? entry.paymentMode;
    entry.paymentDate = paymentDate ? new Date(paymentDate) : (entry.paymentDate ?? new Date());
    entry.referenceNo = isCheque
      ? (chequeNumber ?? referenceNo ?? entry.referenceNo)
      : (referenceNo ?? entry.referenceNo);
    const saved = await repo.save(entry);

    if (isCheque) {
      // Cheque: create PENDING ISSUED cheque record. No cashbook entry until Finance marks it CLEARED.
      if (chequeNumber && chequeDueDate) {
        try {
          const chequeRepo = Source.getRepository(Cheque);
          const existingCheque = await chequeRepo.findOne({
            where: { chequeNo: chequeNumber, branchId: entry.branchId },
          });
          if (!existingCheque) {
            const c = chequeRepo.create({
              chequeNo: chequeNumber,
              bankName: chequeBankName || undefined,
              partyName: entry.description?.slice(0, 100) || entry.category,
              amount: Number(entry.netAmount),
              dueDate: new Date(chequeDueDate),
              chequeDate: new Date(chequeDueDate),
              issueDate: saved.paymentDate ?? new Date(),
              type: 'ISSUED',
              status: 'PENDING',
              description: `Expense: ${entry.expenseNo} — ${entry.description?.slice(0, 200) || entry.category}`,
              branchId: entry.branchId,
              sourceType: 'EXPENSE',
              sourceReferenceId: entry.id,
              sourceLabel: `Expense ${entry.expenseNo}`,
              createdBy: req.user?.userId ?? SYSTEM_UUID,
            });
            await chequeRepo.save(c);
          }
        } catch (err) {
          logger.error('[payExpenseEntry] Failed to create ISSUED cheque record', err);
        }
      }
    } else {
      // Direct balance deduction — generate cashbook ref BEFORE transaction (poolSize=1 safety)
      const cbYear = new Date().getFullYear();
      const cbCount = await Source.getRepository(CashbookEntry)
        .createQueryBuilder('c')
        .where(`EXTRACT(YEAR FROM c."createdAt") = :year`, { year: cbYear })
        .getCount();
      const cbRefNo = `CBK-${cbYear}-${String(cbCount + 1).padStart(5, '0')}`;

      await Source.transaction(async (manager) => {
        const account = await requireCashAccount(manager, {
          branchId: saved.branchId,
          paymentMode: saved.paymentMode ?? undefined,
          explicitAccountId: saved.paidFrom ?? undefined,
          amountToDeduct: Number(saved.netAmount),
        });
        account.currentBalance = Number(account.currentBalance) - Number(saved.netAmount);
        await manager.save(CashBankAccount, account);
        const cbEntry = manager.create(CashbookEntry, {
          referenceNo: cbRefNo,
          date: saved.paymentDate ?? saved.date,
          accountId: account.id,
          entryType: 'PAYMENT' as const,
          amount: Number(saved.netAmount),
          category: saved.category,
          description: saved.description ?? undefined,
          linkedExpenseId: saved.id,
          paymentMode: saved.paymentMode ?? undefined,
          notes: saved.notes ?? undefined,
          sourceType: 'EXPENSE',
          sourceId: saved.id,
          createdBy: req.user?.userId ?? SYSTEM_UUID,
          branchId: saved.branchId,
        });
        await manager.save(CashbookEntry, cbEntry);
      });
    }
    res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const approveExpenseEntry = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ExpenseEntry);
    const id = req.params.id as string;
    const entry = await repo.findOne({ where: { id } });
    if (!entry) throw new AppError('Expense not found', 404);
    if (entry.sourceReference?.startsWith('PAYROLL_BATCH:')) {
      throw new AppError('Payroll salary expenses are approved through the payroll batch', 409);
    }
    if (entry.status === 'PAID') throw new AppError('Cannot approve a paid expense', 400);
    if (entry.status === 'APPROVED') throw new AppError('Expense is already approved', 400);
    entry.status = 'APPROVED';
    entry.approvedBy = req.user?.userId;
    const saved = await repo.save(entry);
    res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const deleteExpenseEntry = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ExpenseEntry);
    const id = req.params.id as string;
    const entry = await repo.findOne({ where: { id } });
    if (!entry) throw new AppError('Expense not found', 404);
    if (entry.sourceReference?.startsWith('PAYROLL_BATCH:')) {
      throw new AppError(
        'Payroll salary expenses are maintained by the payroll batch and cannot be deleted here',
        409,
      );
    }
    const branchFilter: string[] = req.branchFilter ?? [];
    if (branchFilter.length > 0 && !branchFilter.includes(entry.branchId)) {
      throw new AppError('You do not have permission to delete this expense', 403);
    }
    if (entry.status === 'PAID')
      throw new AppError('Cannot delete a paid expense — reverse the payment first', 400);
    await repo.delete(id);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
};

// ─── DEPRECIATION BRAND RULES ─────────────────────────────────────────────────

export const getDepreciationBrandRules = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const rules = await Source.getRepository(DepreciationBrandRule).find({
      order: { createdAt: 'DESC' },
    });
    res.json({ success: true, data: rules });
  } catch (err) {
    next(err);
  }
};

export const upsertDepreciationBrandRule = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const repo = Source.getRepository(DepreciationBrandRule);
    const existing = await repo.findOne({ where: { brandId: req.body.brandId as string } });
    let rule: DepreciationBrandRule;
    if (existing) {
      Object.assign(existing, req.body);
      rule = existing;
    } else {
      rule = repo.create({
        ...req.body,
        createdBy: req.user?.userId ?? req.body.createdBy,
      }) as unknown as DepreciationBrandRule;
    }
    const saved = await repo.save(rule);
    res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const deleteDepreciationBrandRule = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string;
    await Source.getRepository(DepreciationBrandRule).delete(id);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
};

// ─── DEPRECIATION MODEL RULES ─────────────────────────────────────────────────

export const getDepreciationModelRules = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const repo = Source.getRepository(DepreciationModelRule);
    const { brandId } = req.query;
    const where = brandId ? { brandId: brandId as string } : {};
    const rules = await repo.find({ where, order: { createdAt: 'DESC' } });
    res.json({ success: true, data: rules });
  } catch (err) {
    next(err);
  }
};

export const upsertDepreciationModelRule = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const repo = Source.getRepository(DepreciationModelRule);
    const existing = await repo.findOne({ where: { modelId: req.body.modelId as string } });
    let rule: DepreciationModelRule;
    if (existing) {
      Object.assign(existing, req.body);
      rule = existing;
    } else {
      rule = repo.create({
        ...req.body,
        createdBy: req.user?.userId ?? req.body.createdBy,
      }) as unknown as DepreciationModelRule;
    }
    const saved = await repo.save(rule);
    res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const deleteDepreciationModelRule = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string;
    await Source.getRepository(DepreciationModelRule).delete(id);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
};

// ─── ASSET DEPRECIATION REGISTER ──────────────────────────────────────────────

/**
 * Accumulated depreciation actually POSTED against each asset, keyed by asset id.
 *
 * Every reader of NBV goes through this so the Balance Sheet, the asset register and the
 * depreciation charts cannot report different values for the same machine. Recomputing
 * it from the purchase date in each place is what let them drift apart.
 */
async function postedAccumulatedByAsset(assetIds: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (assetIds.length === 0) return map;
  const rows = await Source.getRepository(DepreciationJournalLine)
    .createQueryBuilder('l')
    .select('l.assetId', 'assetId')
    .addSelect('COALESCE(SUM(l.amount), 0)', 'total')
    .where('l.assetId IN (:...ids)', { ids: assetIds })
    .groupBy('l.assetId')
    .getRawMany<{ assetId: string; total: string }>();
  for (const r of rows) map.set(r.assetId, Number(r.total));
  return map;
}

/** NBV from what has been posted, floored at salvage. */
function postedNbv(
  asset: { purchasePrice: number | string; salvageValue: number | string; id: string },
  posted: Map<string, number>,
): { accumulated: number; nbv: number } {
  const gross = Number(asset.purchasePrice);
  const depreciable = Math.max(0, gross - Number(asset.salvageValue));
  const accumulated = Math.min(posted.get(asset.id) ?? 0, depreciable);
  return { accumulated, nbv: gross - accumulated };
}

export const getAssetRegister = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(AssetDepreciationRegister);
    const { brandId, status } = req.query;
    const qb = repo.createQueryBuilder('a');
    applyBranchQB(qb as never, 'a', req.branchFilter ?? []);
    if (brandId) qb.andWhere('a.brandId = :brandId', { brandId });
    if (status) qb.andWhere('a.status = :status', { status });
    qb.orderBy('a.purchaseDate', 'DESC');
    const assets = await qb.getMany();

    // Accumulated depreciation comes from the posted journal lines, the same source the
    // Balance Sheet reads, so the register and the accounts can never tell different
    // stories about the same asset.
    const postedByAsset = await postedAccumulatedByAsset(assets.map((a) => a.id));

    const today = new Date();
    const withDepreciation = assets.map((a) => {
      const { accumulated, nbv } = postedNbv(a, postedByAsset);
      // What the NEXT close will charge, so the register shows what is still to come
      // rather than a flat instalment that never stops.
      const monthlyDep = depreciationForPeriod(
        {
          purchasePrice: Number(a.purchasePrice),
          salvageValue: Number(a.salvageValue),
          usefulLifeMonths: a.usefulLifeMonths,
          annualDepreciationPct: Number(a.annualDepreciationPct),
          method: a.method as 'STRAIGHT_LINE' | 'DECLINING_BALANCE',
          purchaseDate: new Date(a.purchaseDate),
        },
        new Date().getFullYear(),
        new Date().getMonth() + 1,
        accumulated,
      );
      // What SHOULD have been posted by now, walked period by period with exactly the
      // same rule the monthly close uses. Deriving it any other way — from elapsed whole
      // months, say — puts it a month out of step with the postings it is being compared
      // against, and the "unposted" figure then misreports by one instalment.
      const spec = {
        purchasePrice: Number(a.purchasePrice),
        salvageValue: Number(a.salvageValue),
        usefulLifeMonths: a.usefulLifeMonths,
        annualDepreciationPct: Number(a.annualDepreciationPct),
        method: a.method as 'STRAIGHT_LINE' | 'DECLINING_BALANCE',
        purchaseDate: new Date(a.purchaseDate),
      };
      const pd = new Date(a.purchaseDate);
      const periodsToDate =
        (today.getFullYear() - pd.getFullYear()) * 12 + (today.getMonth() - pd.getMonth()) + 1;
      let accruedToDate = 0;
      for (let k = 0; k < Math.min(Math.max(periodsToDate, 0), a.usefulLifeMonths); k++) {
        const d = new Date(pd.getFullYear(), pd.getMonth() + k, 1);
        accruedToDate += depreciationForPeriod(
          spec,
          d.getFullYear(),
          d.getMonth() + 1,
          accruedToDate,
        );
      }
      accruedToDate = Math.round(accruedToDate * 100) / 100;
      return {
        ...a,
        accumulated,
        nbv,
        monthlyDep,
        monthsElapsed: Math.max(0, Math.min(periodsToDate, a.usefulLifeMonths)),
        /** What the schedule says should have been posted by now. The gap below is
         *  depreciation for periods that were closed before this asset was registered —
         *  it can never be posted to those periods, so it is surfaced rather than hidden. */
        accruedToDate,
        unpostedDepreciation: Math.round(Math.max(0, accruedToDate - accumulated) * 100) / 100,
      };
    });

    // Enrich printer assets with product details (serial number, brand name, model name)
    const productIds = withDepreciation
      .filter((a) => a.productId)
      .map((a) => a.productId as string);

    interface ProductBatchItem {
      id: string;
      serial_no: string;
      product_status: string;
      brand: string;
      brand_name?: string;
      model_name?: string;
      purchase_price?: number;
    }

    const productMap: Record<string, ProductBatchItem> = {};

    if (productIds.length > 0) {
      const invUrl = process.env.INVENTORY_SERVICE_URL ?? 'http://localhost:3003';
      const result = await internalFetchJSON<{ data: ProductBatchItem[] }>(
        `${invUrl}/products/batch`,
        { method: 'POST', body: JSON.stringify({ productIds }) },
      );
      if (result?.data) {
        for (const p of result.data) {
          productMap[p.id] = p;
        }
      }
    }

    const enriched = withDepreciation.map((a) => {
      const product = a.productId ? productMap[a.productId] : null;
      return {
        ...a,
        // Product details for printer assets — shown in assets table
        serial_no: product?.serial_no ?? null,
        product_status: product?.product_status ?? null,
        brand_name: product?.brand_name ?? product?.brand ?? null,
        model_name: product?.model_name ?? null,
        product_purchase_price: product?.purchase_price ?? null,
      };
    });

    res.json({ success: true, data: enriched });
  } catch (err) {
    next(err);
  }
};

export const addAssetToRegister = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(AssetDepreciationRegister);

    const {
      productId,
      assetType = 'PRINTER_PRODUCT',
      assetCategory = 'PRINTER_EQUIPMENT',
      assetName,
      brandId,
      modelId,
      purchaseDate,
      purchasePrice,
      annualDepreciationPct,
      usefulLifeMonths,
      salvageValuePct,
      method,
      notes,
    } = req.body;

    if (!purchaseDate) throw new AppError('Purchase date is required', 400);
    if (!purchasePrice || Number(purchasePrice) <= 0)
      throw new AppError('Purchase price must be greater than 0', 400);
    if (!usefulLifeMonths || Number(usefulLifeMonths) <= 0)
      throw new AppError('Useful life is required', 400);

    // For printer products, check for duplicate
    if (assetType === 'PRINTER_PRODUCT' && productId) {
      const existing = await repo.findOne({ where: { productId: productId as string } });
      if (existing) throw new AppError('Product already registered for depreciation', 400);
    }

    // ?? not || — a deliberate 0% salvage is a real choice, and `|| 10` silently turned
    // it into 10%, leaving every such asset depreciating to 90% of cost and no further.
    const salvagePct = salvageValuePct ?? 10;
    const salvageValue = (Number(purchasePrice) * Number(salvagePct)) / 100;

    const asset = repo.create({
      productId: productId || null,
      assetType,
      assetCategory,
      assetName: assetName || null,
      // Null, not the string 'MANUAL': both columns are uuid, so 'MANUAL' made every
      // manual (non-printer) asset fail with "invalid input syntax for type uuid".
      brandId: brandId || null,
      modelId: modelId || null,
      branchId: req.user?.branchId ?? req.branchFilter?.[0] ?? req.body.branchId,
      purchaseDate,
      purchasePrice: Number(purchasePrice),
      annualDepreciationPct: Number(annualDepreciationPct ?? 20),
      usefulLifeMonths: Number(usefulLifeMonths),
      salvageValuePct: Number(salvagePct),
      salvageValue,
      method: method || 'STRAIGHT_LINE',
      status: 'ACTIVE',
      notes: notes || null,
      createdBy: req.user?.userId ?? req.body.createdBy,
    }) as unknown as AssetDepreciationRegister;

    const saved = await repo.save(asset);
    res.status(201).json({ success: true, data: saved });
  } catch (err) {
    console.error('[addAssetToRegister]', (err as Error).message);
    next(err);
  }
};

export const updateAssetInRegister = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(AssetDepreciationRegister);
    const id = req.params.id as string;
    const asset = await repo.findOne({ where: { id } });
    if (!asset) throw new AppError('Asset not found', 404);

    if (req.body.purchasePrice !== undefined || req.body.salvageValuePct !== undefined) {
      const price = req.body.purchasePrice ?? Number(asset.purchasePrice);
      const pct = req.body.salvageValuePct ?? Number(asset.salvageValuePct);
      req.body.salvageValue = (Number(price) * Number(pct)) / 100;
    }

    Object.assign(asset, req.body);
    const saved = await repo.save(asset);
    res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const disposeAsset = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(AssetDepreciationRegister);
    const id = req.params.id as string;
    const asset = await repo.findOne({ where: { id } });
    if (!asset) throw new AppError('Asset not found', 404);
    asset.status = 'DISPOSED';
    asset.disposalDate = req.body.disposalDate ?? new Date();
    asset.disposalValue = req.body.disposalValue ?? 0;
    const saved = await repo.save(asset);
    res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const getDepreciationSchedule = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(AssetDepreciationRegister);
    const id = req.params.id as string;
    const asset = await repo.findOne({ where: { id } });
    if (!asset) throw new AppError('Asset not found', 404);

    const schedule = generateDepreciationSchedule({
      purchasePrice: Number(asset.purchasePrice),
      salvageValue: Number(asset.salvageValue),
      usefulLifeMonths: asset.usefulLifeMonths,
      annualDepreciationPct: Number(asset.annualDepreciationPct),
      method: asset.method as 'STRAIGHT_LINE' | 'DECLINING_BALANCE',
      purchaseDate: new Date(asset.purchaseDate),
    });

    res.json({ success: true, data: schedule });
  } catch (err) {
    next(err);
  }
};

// ─── DEPRECIATION JOURNAL ─────────────────────────────────────────────────────

export const getDepreciationJournals = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(DepreciationJournalEntry);
    const qb = repo
      .createQueryBuilder('j')
      .orderBy('j.periodYear', 'DESC')
      .addOrderBy('j.periodMonth', 'DESC');
    applyBranchQB(qb as never, 'j', req.branchFilter ?? []);
    const journals = await qb.getMany();
    res.json({ success: true, data: journals });
  } catch (err) {
    next(err);
  }
};

export const postDepreciationJournal = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { periodYear, periodMonth } = req.body as {
      periodYear: number;
      periodMonth: number;
    };
    if (!periodYear || !periodMonth || periodMonth < 1 || periodMonth > 12) {
      throw new AppError('A valid period year and month are required', 400);
    }

    // The branch is taken from the caller's own scope, never from the body. It used to be
    // read straight off req.body with no check, so anyone who could reach this endpoint
    // could post a depreciation journal into a branch they have no access to.
    const branchFilter: string[] = req.branchFilter ?? [];
    const requestedBranch = (req.body.branchId as string) || req.user?.branchId;
    if (!requestedBranch) throw new AppError('Branch could not be determined', 400);
    if (branchFilter.length > 0 && !branchFilter.includes(requestedBranch)) {
      throw new AppError('You do not have permission to post depreciation for this branch', 403);
    }
    const branchId = requestedBranch;

    // Posting a period that has not happened yet would recognise an expense before it is
    // incurred, and there is no reason to do it.
    const now = new Date();
    if (periodYear * 12 + periodMonth > now.getFullYear() * 12 + (now.getMonth() + 1)) {
      throw new AppError('Cannot post depreciation for a future period', 400);
    }

    let saved!: DepreciationJournalEntry;
    let lineCount = 0;
    await Source.transaction(async (em) => {
      const journalRepo = em.getRepository(DepreciationJournalEntry);
      const lineRepo = em.getRepository(DepreciationJournalLine);
      const expenseRepo = em.getRepository(ExpenseEntry);
      const assetRepo = em.getRepository(AssetDepreciationRegister);

      // Pessimistic lock prevents concurrent double-posts for the same period.
      const existing = await journalRepo
        .createQueryBuilder('j')
        .where(
          'j.periodYear = :periodYear AND j.periodMonth = :periodMonth AND j.branchId = :branchId',
          { periodYear, periodMonth, branchId },
        )
        .setLock('pessimistic_write')
        .getOne();
      if (existing?.status === 'POSTED') {
        throw new AppError('Depreciation already posted for this period', 400);
      }

      const assets = await assetRepo.find({ where: { branchId, status: 'ACTIVE' } });

      // What each asset has ALREADY had posted against it, from the journal lines
      // themselves. Deriving it here is what stops an asset being depreciated past its
      // depreciable base no matter which order periods are posted in.
      const accumulatedByAsset = new Map<string, number>();
      if (assets.length > 0) {
        const rows = await lineRepo
          .createQueryBuilder('l')
          .select('l.assetId', 'assetId')
          .addSelect('COALESCE(SUM(l.amount), 0)', 'total')
          .where('l.assetId IN (:...ids)', { ids: assets.map((a) => a.id) })
          .groupBy('l.assetId')
          .getRawMany<{ assetId: string; total: string }>();
        for (const r of rows) accumulatedByAsset.set(r.assetId, Number(r.total));
      }

      const journal: DepreciationJournalEntry =
        existing ??
        (journalRepo.create({ periodYear, periodMonth, branchId }) as DepreciationJournalEntry);
      journal.status = 'POSTED';
      journal.postedBy = req.user?.userId;
      journal.postedAt = new Date();
      journal.totalAmount = 0;
      saved = await journalRepo.save(journal);

      let totalAmount = 0;
      const fullyDepreciated: AssetDepreciationRegister[] = [];
      for (const a of assets) {
        const opening = accumulatedByAsset.get(a.id) ?? 0;
        const amount = depreciationForPeriod(
          {
            purchasePrice: Number(a.purchasePrice),
            salvageValue: Number(a.salvageValue),
            usefulLifeMonths: a.usefulLifeMonths,
            annualDepreciationPct: Number(a.annualDepreciationPct),
            method: a.method as 'STRAIGHT_LINE' | 'DECLINING_BALANCE',
            purchaseDate: new Date(a.purchaseDate),
          },
          periodYear,
          periodMonth,
          opening,
        );
        // An asset bought after this period, or already written down to salvage, simply
        // has no line — rather than the flat monthly instalment it used to be charged.
        if (amount <= 0) continue;

        const closing = opening + amount;
        await lineRepo.save(
          lineRepo.create({
            journalId: saved.id,
            assetId: a.id,
            branchId,
            periodYear,
            periodMonth,
            amount,
            openingAccumulated: opening,
            closingAccumulated: closing,
          }),
        );
        totalAmount += amount;
        lineCount += 1;

        // Retire the asset once it reaches salvage. The status existed but nothing ever
        // set it, so assets stayed ACTIVE for ever and kept being picked up here.
        if (Number(a.purchasePrice) - Number(a.salvageValue) - closing <= 0.005) {
          a.status = 'FULLY_DEPRECIATED';
          fullyDepreciated.push(a);
        }
      }
      if (fullyDepreciated.length > 0) await assetRepo.save(fullyDepreciated);

      totalAmount = Math.round(totalAmount * 100) / 100;

      // Mirror row in the expense list for audit visibility. accountsShared deliberately
      // excludes category = 'DEPRECIATION' from the expense totals so this cannot double
      // count — depreciation_journal_entries is the figure the P&L uses.
      if (totalAmount > 0) {
        const { getBranchCurrencyInfo } = await import('../services/billingHelpers');
        const branchInfo = await getBranchCurrencyInfo(branchId);
        // Month end, not a hardcoded 28th, so February and 30-day months date correctly.
        const periodEnd = new Date(periodYear, periodMonth, 0);
        const expense = expenseRepo.create({
          // Suffixed with the branch so two branches closing the same period cannot
          // collide — the old count()-based number could produce the same string twice.
          expenseNo: `EXP-DEP-${periodYear}-${String(periodMonth).padStart(2, '0')}-${branchId.slice(0, 8)}`,
          date: periodEnd,
          category: 'DEPRECIATION',
          description: `Depreciation for ${periodYear}-${String(periodMonth).padStart(2, '0')}`,
          branchId,
          amount: totalAmount,
          vatAmount: 0,
          netAmount: totalAmount,
          // Was hardcoded 'AED', which mislabelled every non-AED branch's depreciation.
          currency: branchInfo?.currencyCode ?? 'AED',
          // Depreciation is non-cash: PAID keeps it out of Accrued Expenses (which counts
          // APPROVED) without ever moving money.
          status: 'PAID',
          createdBy: req.user?.userId ?? (req.body.createdBy as string),
        }) as unknown as ExpenseEntry;
        const savedExpense = await expenseRepo.save(expense);
        saved.expenseEntryId = savedExpense.id;
      }

      saved.totalAmount = totalAmount;
      saved = await journalRepo.save(saved);
    });

    res.json({ success: true, data: saved, assetsCharged: lineCount });
  } catch (err) {
    next(err);
  }
};

// ─── MANUAL RECEIVABLES ───────────────────────────────────────────────────────

export const getManualReceivables = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ManualReceivable);
    const { type, status, customerId } = req.query;
    const qb = repo.createQueryBuilder('r').leftJoinAndSelect('r.payments', 'p');
    applyBranchQB(qb as never, 'r', req.branchFilter ?? []);
    if (type) qb.andWhere('r.type = :type', { type });
    if (status) qb.andWhere('r.status = :status', { status });
    if (customerId) qb.andWhere('r.customerId = :customerId', { customerId });
    qb.orderBy('r.createdAt', 'DESC');
    const receivables = await qb.getMany();

    const today = new Date();
    const enriched = receivables.map((r) => {
      const outstanding = Number(r.amount) - Number(r.amountPaid);
      const due = new Date(r.dueDate);
      const diffDays = Math.floor((today.getTime() - due.getTime()) / 86400000);
      let aging = 'Current';
      if (diffDays > 90) aging = '90+ days';
      else if (diffDays > 60) aging = '61-90 days';
      else if (diffDays > 30) aging = '31-60 days';
      else if (diffDays > 0) aging = '1-30 days';
      return { ...r, outstanding, aging };
    });

    res.json({ success: true, data: enriched });
  } catch (err) {
    next(err);
  }
};

export const createManualReceivable = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ManualReceivable);
    if (!req.body.referenceNo) {
      const count = await repo.count();
      req.body.referenceNo = `RCV-${new Date().getFullYear()}-${String(count + 1).padStart(4, '0')}`;
    }
    const receivable = repo.create({
      ...req.body,
      branchId: req.user?.branchId ?? req.branchFilter?.[0] ?? req.body.branchId,
      outstanding: req.body.amount,
      amountPaid: 0,
      createdBy: req.user?.userId ?? req.body.createdBy,
    }) as unknown as ManualReceivable;
    const saved = await repo.save(receivable);
    res.status(201).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const updateManualReceivable = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ManualReceivable);
    const id = req.params.id as string;
    const item = await repo.findOne({ where: { id } });
    if (!item) throw new AppError('Receivable not found', 404);
    const branchFilter: string[] = req.branchFilter ?? [];
    if (branchFilter.length > 0 && !branchFilter.includes(item.branchId)) {
      throw new AppError('You do not have permission to modify this receivable', 403);
    }
    Object.assign(item, req.body);
    const saved = await repo.save(item);
    res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const recordReceivablePayment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    // Pre-fetch to validate existence before acquiring transaction lock
    const receivable = await Source.getRepository(ManualReceivable).findOne({ where: { id } });
    if (!receivable) throw new AppError('Receivable not found', 404);
    const branchFilter: string[] = req.branchFilter ?? [];
    if (branchFilter.length > 0 && !branchFilter.includes(receivable.branchId)) {
      throw new AppError('You do not have permission to record payment for this receivable', 403);
    }

    // A Credit Exchange collection may not be taken until Accounts approved it, and the
    // amount is validated against the stored outstanding rather than whatever the client
    // sent. Throws before anything is written.
    const settleAmount = assertSettleable(receivable, req.body.amount, 'payment');

    // Fail before writing anything — same reasoning as recordPayablePayment: the
    // account's type/branch must be valid for a Cash/Bank-mode receipt before the
    // receivable is marked PAID/PARTIAL below.
    const isChequeRcvUpfront = (req.body.paymentMode ?? '').trim().toLowerCase() === 'cheque';
    if (!isChequeRcvUpfront) {
      await requireCashAccount(Source, {
        branchId: receivable.branchId,
        paymentMode: req.body.paymentMode,
        explicitAccountId: req.body.paidToAccount,
      });
    }

    let saved!: ManualReceivable;
    let savedPayment!: ReceivablePayment;
    await Source.transaction(async (em) => {
      const receivableRepo = em.getRepository(ManualReceivable);
      const paymentRepo = em.getRepository(ReceivablePayment);

      const payment = paymentRepo.create({
        ...req.body,
        amount: settleAmount,
        receivableId: receivable.id,
        createdBy: req.user?.userId ?? req.body.createdBy,
      }) as unknown as ReceivablePayment;
      savedPayment = await paymentRepo.save(payment);

      receivable.amountPaid = Number(receivable.amountPaid) + settleAmount;
      receivable.outstanding = Number(receivable.amount) - Number(receivable.amountPaid);
      if (receivable.outstanding <= 0) receivable.status = 'PAID';
      else if (Number(receivable.amountPaid) > 0) receivable.status = 'PARTIAL';
      // Settlement trail for the Credit Note workflow — written inside the same
      // transaction as the balance change, so a row can never read "settled" without the
      // payment that settled it.
      if (requiresSettlementApproval(receivable) && receivable.status === 'PAID') {
        receivable.settledAt = new Date();
        receivable.settlementReference =
          req.body.referenceNo || req.body.paymentReference || savedPayment.id;
      }
      saved = await receivableRepo.save(receivable);
    });

    // Mirror the receipt into the cashbook / day book so it reaches the accounts
    // pages and moves the cash/bank balance. Best-effort after commit; idempotent
    // on (sourceType, sourceId).
    //
    // CHEQUE: do NOT credit any account now — money hasn't cleared yet.
    // Create a PENDING RECEIVED cheque; Finance deposits → clears it in Accounts → Cheques.
    const isChequeRcv = isChequeRcvUpfront;
    {
      if (isChequeRcv) {
        const { Cheque } = await import('../entities/chequeEntity');
        const chequeRepo = Source.getRepository(Cheque);
        const chequeNo = req.body.chequeNumber || req.body.referenceNo || `CHQ-RCV-${Date.now()}`;
        const existing = await chequeRepo.findOne({
          where: { chequeNo, branchId: receivable.branchId },
        });
        if (!existing) {
          const cheque = chequeRepo.create({
            chequeNo,
            bankName: req.body.chequeBankName || undefined,
            partyName: receivable.customerName || 'Customer',
            amount: Number(req.body.amount),
            dueDate: req.body.chequeDueDate
              ? new Date(req.body.chequeDueDate)
              : new Date(req.body.paymentDate || Date.now()),
            chequeDate: req.body.chequeDate
              ? new Date(req.body.chequeDate)
              : req.body.chequeDueDate
                ? new Date(req.body.chequeDueDate)
                : new Date(req.body.paymentDate || Date.now()),
            issueDate: new Date(req.body.paymentDate || Date.now()),
            collectedDate: new Date(req.body.paymentDate || Date.now()),
            type: 'RECEIVED',
            status: 'PENDING',
            description: `Customer cheque — receivable ${receivable.customerName || receivable.id}`,
            branchId: receivable.branchId,
            sourceType: 'RECEIVABLE',
            sourceReferenceId: receivable.id,
            sourceLabel: `Receivable — ${receivable.customerName || receivable.referenceNo}`,
            createdBy: req.user?.userId ?? SYSTEM_UUID,
          });
          await chequeRepo.save(cheque);
        }
      } else {
        await postCashbookEntry({
          date: req.body.paymentDate || todayInBusinessTz(),
          entryType: 'RECEIPT',
          amount: Number(req.body.amount),
          category: 'Receivable Collection',
          branchId: receivable.branchId,
          createdBy: req.user?.userId ?? req.body.createdBy ?? SYSTEM_UUID,
          paymentMode: req.body.paymentMode,
          accountId: req.body.paidToAccount,
          autoResolveAccount: true,
          description: `Receipt against receivable ${receivable.customerName || receivable.id}`,
          chequeNo: req.body.referenceNo,
          notes: req.body.notes,
          sourceType: 'RECEIVABLE_PAYMENT',
          sourceId: savedPayment.id,
        });
      }
    }

    res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

// ─── MANUAL PAYABLES ──────────────────────────────────────────────────────────

export const getManualPayables = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ManualPayable);
    const { type, status, vendorId } = req.query;
    const qb = repo.createQueryBuilder('p').leftJoinAndSelect('p.payments', 'pay');
    applyBranchQB(qb as never, 'p', req.branchFilter ?? []);
    if (type) qb.andWhere('p.type = :type', { type });
    if (status) qb.andWhere('p.status = :status', { status });
    if (vendorId) qb.andWhere('p.vendorId = :vendorId', { vendorId });
    qb.orderBy('p.createdAt', 'DESC');
    const payables = await qb.getMany();

    const today = new Date();
    const enriched = payables.map((p) => {
      const outstanding = Number(p.amount) - Number(p.amountPaid);
      const due = new Date(p.dueDate);
      const diffDays = Math.floor((today.getTime() - due.getTime()) / 86400000);
      let aging = 'Current';
      if (diffDays > 90) aging = '90+ days';
      else if (diffDays > 60) aging = '61-90 days';
      else if (diffDays > 30) aging = '31-60 days';
      else if (diffDays > 0) aging = '1-30 days';
      return { ...p, outstanding, aging };
    });

    res.json({ success: true, data: enriched });
  } catch (err) {
    next(err);
  }
};

// The Payable page's manual_payables + Purchase Order rows never included domestic
// input VAT owed to vendors — the Balance Sheet/Chart of Accounts's Accounts Payable
// (2001) does, via getVatCreditBreakdown, which is why the Payable page could show
// 0.00 while CoA/Balance Sheet showed a real outstanding figure for the same branch.
// Exposes that same figure so the Payable page can add it as its own line item
// instead of re-deriving it with separate (and disconnected) logic.
export const getInputVatPayableSummary = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const branchF = req.branchFilter ?? [];
    const INV_URL = process.env.INVENTORY_SERVICE_URL || 'http://localhost:3003';

    let baseCurrency = 'AED';
    if (branchF.length === 1) {
      const { getBranchCurrencyInfo } = await import('../services/billingHelpers');
      const info = await getBranchCurrencyInfo(branchF[0]);
      baseCurrency = info?.currencyCode ?? 'AED';
    }

    const uuidRe = /^[0-9a-f-]{36}$/i;
    const safeBranches = branchF.filter((b) => uuidRe.test(b));
    const branchQs = safeBranches.length > 0 ? `?branchIds=${safeBranches.join(',')}` : '';

    const rates = await loadExchangeRates(Source, baseCurrency);
    const vatCredit = await getVatCreditBreakdown(INV_URL, branchQs, baseCurrency, rates);

    // Per-record rows, not just the aggregate. The aggregate had no link back to any
    // purchase, so it could never be proceeded, never settled, and sat unpaid forever —
    // which is exactly what it did. Each row now carries its own tax record id and its
    // own settlement state, so the Payables table can show a real Outstanding/Paid per
    // tax and the Proceed action has something to act on.
    // The endpoint wraps its payload in { success, data: { rows, totals } }, and
    // paginates, and asking for limit=1000 does NOT get 1000: the endpoint clamps with
    // Math.min(200, limit). It also orders newest-first. So reading only the first page
    // returned the 200 most recent purchases and silently dropped every older one — and
    // the oldest are precisely the taxes most likely to have been settled already, which
    // made it look as though a tax disappeared from Payables once it was paid.
    //
    // Page through to the end instead, so the table shows every tax record: outstanding
    // and fully settled alike.
    interface TaxReportRow {
      id: string;
      vendorName: string;
      inputVatAmount: number;
      taxPercent: number;
      taxName: string;
      currencyCode: string;
      invoiceDate: string;
      taxStatus: string;
      taxSettledAt: string | null;
      taxSettlementRef: string | null;
    }
    type TaxReportPage = {
      data?: {
        rows?: TaxReportRow[];
        pagination?: { page: number; limit: number; total: number; pages: number };
      };
    };

    const PAGE_LIMIT = 200; // the endpoint's own ceiling — asking for more is pointless
    const taxRows: TaxReportRow[] = [];
    let pageNo = 1;
    let pageCount = 1;
    // Hard stop so a bad `pages` value can never spin forever.
    while (pageNo <= pageCount && pageNo <= 50) {
      const pageRes = await internalGet<TaxReportPage>(
        `${INV_URL}/purchases/tax-report/local${branchQs}${branchQs ? '&' : '?'}limit=${PAGE_LIMIT}&page=${pageNo}`,
      );
      const rows = pageRes?.data?.rows ?? [];
      taxRows.push(...rows);
      pageCount = pageRes?.data?.pagination?.pages ?? 1;
      if (rows.length === 0) break;
      pageNo += 1;
    }
    const rowsRes = { data: { rows: taxRows } };

    // Whether each tax has a live payment request, so the UI can distinguish "not started"
    // from "waiting on approval" without a second round trip.
    const reqRepo = Source.getRepository(EmployeeExpenseRequest);
    const taxRequests = await reqRepo.find({
      where: { requestSource: 'MANAGER_PURCHASE' },
      order: { createdAt: 'DESC' },
    });
    const latestByTax = new Map<string, EmployeeExpenseRequest>();
    for (const r of taxRequests) {
      if (!r.taxRecordId) continue;
      if (!latestByTax.has(r.taxRecordId)) latestByTax.set(r.taxRecordId, r);
    }

    const items = (rowsRes?.data?.rows ?? [])
      .filter((r) => Number(r.inputVatAmount) > 0)
      .map((r) => {
        const req = latestByTax.get(r.id);
        const settled = !!r.taxSettledAt || r.taxStatus === 'RECORDED' || r.taxStatus === 'FILED';
        return {
          taxRecordId: r.id,
          taxType: 'INPUT_VAT' as const,
          taxName: r.taxName ?? 'Input VAT',
          taxPercent: r.taxPercent ?? null,
          vendorName: r.vendorName,
          invoiceDate: r.invoiceDate,
          amount: Number(r.inputVatAmount),
          currency: r.currencyCode ?? baseCurrency,
          settled,
          settledAt: r.taxSettledAt ?? null,
          settlementRef: r.taxSettlementRef ?? null,
          requestNo: req?.requestNo ?? null,
          requestStatus: req?.status ?? null,
        };
      });

    res.json({
      success: true,
      data: {
        amount: vatCredit.domesticInputVat,
        currency: baseCurrency,
        dataWarning: vatCredit.dataWarning,
        items,
      },
    });
  } catch (err) {
    next(err);
  }
};

export const createManualPayable = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ManualPayable);
    if (!req.body.referenceNo) {
      const count = await repo.count();
      req.body.referenceNo = `PAY-${new Date().getFullYear()}-${String(count + 1).padStart(4, '0')}`;
    }
    const payable = repo.create({
      ...req.body,
      branchId: req.user?.branchId ?? req.branchFilter?.[0] ?? req.body.branchId,
      outstanding: req.body.amount,
      amountPaid: 0,
      createdBy: req.user?.userId ?? req.body.createdBy,
    }) as unknown as ManualPayable;
    const saved = await repo.save(payable);
    res.status(201).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const updateManualPayable = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ManualPayable);
    const id = req.params.id as string;
    const item = await repo.findOne({ where: { id } });
    if (!item) throw new AppError('Payable not found', 404);
    const branchFilter: string[] = req.branchFilter ?? [];
    if (branchFilter.length > 0 && !branchFilter.includes(item.branchId)) {
      throw new AppError('You do not have permission to modify this payable', 403);
    }
    Object.assign(item, req.body);
    const saved = await repo.save(item);
    res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const recordPayablePayment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    // Pre-fetch to validate existence before acquiring transaction lock
    const payable = await Source.getRepository(ManualPayable).findOne({ where: { id } });
    if (!payable) throw new AppError('Payable not found', 404);
    const branchFilter: string[] = req.branchFilter ?? [];
    if (branchFilter.length > 0 && !branchFilter.includes(payable.branchId)) {
      throw new AppError('You do not have permission to record payment for this payable', 403);
    }

    // Fail before writing anything: a Cash/Bank-mode payment must resolve to a real,
    // correctly-typed, sufficiently-funded account for this branch. This used to only
    // be checked inside a "best-effort" try/catch AFTER the payable was already marked
    // PAID/PARTIAL below — a mismatched account or insufficient balance was logged and
    // swallowed, leaving the payable showing settled with no real cash movement.
    // A customer refund may not be paid out until Accounts approved it, and the amount is
    // validated against the stored outstanding rather than whatever the client sent.
    const settleAmount = assertSettleable(payable, req.body.amount, 'refund');

    const isChequePayUpfront = (req.body.paymentMode ?? '').trim().toLowerCase() === 'cheque';
    if (!isChequePayUpfront) {
      await requireCashAccount(Source, {
        branchId: payable.branchId,
        paymentMode: req.body.paymentMode,
        explicitAccountId: req.body.paidFromAccount,
        amountToDeduct: settleAmount,
      });
    }

    let saved!: ManualPayable;
    let savedPayment!: PayablePayment;
    await Source.transaction(async (em) => {
      const payableRepo = em.getRepository(ManualPayable);
      const paymentRepo = em.getRepository(PayablePayment);

      const payment = paymentRepo.create({
        ...req.body,
        amount: settleAmount,
        payableId: payable.id,
        createdBy: req.user?.userId ?? req.body.createdBy,
      }) as unknown as PayablePayment;
      savedPayment = await paymentRepo.save(payment);

      payable.amountPaid = Number(payable.amountPaid) + settleAmount;
      payable.outstanding = Number(payable.amount) - Number(payable.amountPaid);
      if (payable.outstanding <= 0) payable.status = 'PAID';
      else if (Number(payable.amountPaid) > 0) payable.status = 'PARTIAL';
      if (requiresSettlementApproval(payable) && payable.status === 'PAID') {
        payable.settledAt = new Date();
        payable.settlementReference =
          req.body.referenceNo || req.body.paymentReference || savedPayment.id;
      }
      saved = await payableRepo.save(payable);
    });

    // Mirror the outflow into the cashbook / day book, same as recordReceivablePayment's
    // mirror on the AR side — a liability decreasing must be matched by a cash decrease
    // (or, for cheques, a PENDING issued cheque that decreases cash only once cleared,
    // per the confirmed cheque daybook rule). Best-effort after commit; idempotent on
    // (sourceType, sourceId).
    const isChequePay = isChequePayUpfront;
    {
      if (isChequePay) {
        const chequeRepo = Source.getRepository(Cheque);
        const chequeNo = req.body.chequeNumber || req.body.referenceNo || `CHQ-PAY-${Date.now()}`;
        const existing = await chequeRepo.findOne({
          where: { chequeNo, branchId: payable.branchId },
        });
        if (!existing) {
          const cheque = chequeRepo.create({
            chequeNo,
            bankName: req.body.chequeBankName || undefined,
            partyName: payable.payableTo || 'Vendor',
            amount: Number(req.body.amount),
            dueDate: req.body.chequeDueDate
              ? new Date(req.body.chequeDueDate)
              : new Date(req.body.paymentDate || Date.now()),
            chequeDate: req.body.chequeDate
              ? new Date(req.body.chequeDate)
              : req.body.chequeDueDate
                ? new Date(req.body.chequeDueDate)
                : new Date(req.body.paymentDate || Date.now()),
            issueDate: new Date(req.body.paymentDate || Date.now()),
            type: 'ISSUED',
            status: 'PENDING',
            description: `Vendor payable — ${payable.payableTo || payable.referenceNo}`,
            branchId: payable.branchId,
            sourceType: 'PAYABLE',
            sourceReferenceId: payable.id,
            sourceLabel: `Payable — ${payable.payableTo || payable.referenceNo}`,
            createdBy: req.user?.userId ?? SYSTEM_UUID,
          });
          await chequeRepo.save(cheque);
        }
      } else {
        await postCashbookEntry({
          date: req.body.paymentDate || todayInBusinessTz(),
          entryType: 'PAYMENT',
          amount: Number(req.body.amount),
          category: 'Payable Settlement',
          branchId: payable.branchId,
          createdBy: req.user?.userId ?? req.body.createdBy ?? SYSTEM_UUID,
          paymentMode: req.body.paymentMode,
          accountId: req.body.paidFromAccount,
          autoResolveAccount: true,
          description: `Payment against payable ${payable.payableTo || payable.id}`,
          chequeNo: req.body.referenceNo,
          notes: req.body.notes,
          sourceType: 'PAYABLE_PAYMENT',
          sourceId: savedPayment.id,
        });
      }
    }

    res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

// ─── EQUITY ENTRIES ───────────────────────────────────────────────────────────

export const getEquityEntries = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(EquityEntry);
    const { type, fromDate, toDate } = req.query;
    const qb = repo.createQueryBuilder('e');
    applyBranchQB(qb as never, 'e', req.branchFilter ?? []);
    if (type) qb.andWhere('e.type = :type', { type });
    if (fromDate) qb.andWhere('e.date >= :fromDate', { fromDate });
    if (toDate) qb.andWhere('e.date <= :toDate', { toDate });
    qb.orderBy('e.date', 'DESC').addOrderBy('e.createdAt', 'DESC');
    const entries = await qb.getMany();
    res.json({ success: true, data: entries });
  } catch (err) {
    next(err);
  }
};

const RETIRED_EQUITY_TYPES = ['RETAINED_EARNINGS', 'PROFIT_TRANSFER', 'LOSS_TRANSFER'];

// Money actually moving in/out — the 4 types the payment-mode / cheque routing below
// applies to. Reserves/Other keep the older direct-cashbook-only behavior (no cheque
// option is offered for them on the form).
const EQUITY_INFLOW_TYPES = ['SHARE_CAPITAL', 'OWNER_CONTRIBUTION'];
const EQUITY_OUTFLOW_TYPES = ['DIVIDEND', 'WITHDRAWAL'];

const EQUITY_TYPE_LABELS: Record<string, string> = {
  SHARE_CAPITAL: 'Share Capital',
  RESERVES: 'Reserves',
  OWNER_CONTRIBUTION: 'Owner Contribution',
  DIVIDEND: 'Dividend',
  WITHDRAWAL: 'Withdrawal',
  OTHER: 'Other',
};

/**
 * Mirrors a saved Equity entry's cash effect into the shared Cash/Bank/Cheque
 * routing used everywhere else in this module (recordReceivablePayment /
 * recordPayablePayment): Cash/Bank/Card moves the account balance immediately via
 * postCashbookEntry; Cheque creates a PENDING Received/Issued cheque instead — no
 * balance movement until it clears, matching the confirmed symmetric rule in
 * chequesRoutes.ts (`Neither Deposit nor Issue moves the balance — only a
 * confirmed Clear does`, for BOTH directions, not just Issued). Best-effort after
 * the entry is committed; idempotent on (sourceType, sourceId).
 */
async function postEquityCashEffect(
  entry: EquityEntry,
  body: Record<string, unknown>,
  branchId: string,
  userId: string,
) {
  if (!EQUITY_INFLOW_TYPES.includes(entry.type) && !EQUITY_OUTFLOW_TYPES.includes(entry.type)) {
    return; // RESERVES / OTHER — handled by the plain linkedCashAccountId path below
  }
  const isInflow = EQUITY_INFLOW_TYPES.includes(entry.type);
  const isCheque = (entry.paymentMode ?? '').trim().toUpperCase() === 'CHEQUE';
  const typeLabel = EQUITY_TYPE_LABELS[entry.type] ?? entry.type;

  let ownerName: string | undefined;
  if (entry.ownerId) {
    const owner = await Source.getRepository(Owner).findOne({ where: { id: entry.ownerId } });
    ownerName = owner?.name;
  }

  if (isCheque) {
    const chequeRepo = Source.getRepository(Cheque);
    const chequeNo = (body.chequeNumber as string) || `CHQ-EQ-${Date.now()}`;
    const existing = await chequeRepo.findOne({ where: { chequeNo, branchId } });
    if (existing) return;
    const cheque = chequeRepo.create({
      chequeNo,
      bankName: (body.chequeBankName as string) || undefined,
      partyName: ownerName || 'Owner/Shareholder',
      amount: Number(entry.amount),
      dueDate: body.chequeDueDate ? new Date(body.chequeDueDate as string) : new Date(entry.date),
      chequeDate: body.chequeDate ? new Date(body.chequeDate as string) : new Date(entry.date),
      issueDate: new Date(entry.date),
      collectedDate: isInflow ? new Date(entry.date) : undefined,
      type: isInflow ? 'RECEIVED' : 'ISSUED',
      status: 'PENDING',
      description: `${typeLabel} — ${entry.description}`,
      branchId,
      sourceType: 'EQUITY',
      sourceReferenceId: entry.id,
      sourceLabel: `Equity — ${typeLabel}${ownerName ? ` — ${ownerName}` : ''}`,
      createdBy: userId,
    });
    await chequeRepo.save(cheque);
    return;
  }

  if (!entry.linkedCashAccountId) return;
  await postCashbookEntry({
    date: entry.date,
    entryType: isInflow ? 'RECEIPT' : 'PAYMENT',
    amount: Number(entry.amount),
    category: 'EQUITY',
    branchId,
    createdBy: userId,
    paymentMode: entry.paymentMode,
    accountId: entry.linkedCashAccountId,
    description: `${typeLabel}${ownerName ? ` — ${ownerName}` : ''}: ${entry.description}`,
    notes: entry.notes,
    sourceType: 'EQUITY',
    sourceId: entry.id,
  });
}

export const createEquityEntry = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (RETIRED_EQUITY_TYPES.includes(req.body.type)) {
      throw new AppError(
        `${req.body.type} entries can no longer be created manually — Retained Earnings is auto-computed from all-time profit/loss and does not roll up from this table. Use a Reserves or Other entry instead if you need to record this movement.`,
        400,
      );
    }
    const isChequeMode = (req.body.paymentMode ?? '').trim().toUpperCase() === 'CHEQUE';
    if (
      isChequeMode &&
      (EQUITY_INFLOW_TYPES.includes(req.body.type) || EQUITY_OUTFLOW_TYPES.includes(req.body.type))
    ) {
      if (!req.body.chequeNumber || !req.body.chequeBankName || !req.body.chequeDueDate) {
        throw new AppError(
          'Cheque number, bank name and due date are required for a Cheque-mode equity entry',
          400,
        );
      }
    }

    const repo = Source.getRepository(EquityEntry);

    if (!req.body.entryNo) {
      const count = await repo.count();
      req.body.entryNo = `EQ-${new Date().getFullYear()}-${String(count + 1).padStart(4, '0')}`;
    }

    const jwtBranchId = req.user?.branchId ?? req.branchFilter?.[0] ?? req.body.branchId;
    const userId = req.user?.userId ?? req.body.createdBy ?? SYSTEM_UUID;

    // An owner from another branch cannot be contributed against. Hiding them from the
    // selector is presentation; this is the control — the id arrives in the request body
    // and a direct API call would otherwise bypass the dropdown entirely.
    if (req.body.ownerId) {
      await assertOwnerUsableInBranch(req.body.ownerId as string, jwtBranchId);
    }

    // Cheque-mode entries have no bank account chosen yet (that happens later, at
    // Deposit/Issue in Accounts → Cheques) — never persist a linkedCashAccountId for
    // them, so the Equity list/drilldown never implies an immediate account movement
    // that hasn't actually happened.
    // Currency must follow the branch. The column defaults to 'AED', so an entry created
    // without one in a non-AED branch was stamped AED and then silently dropped from the
    // Balance Sheet for want of an AED->branch exchange rate — the entry saved with a 201,
    // appeared in the equity list, and simply never reached the totals.
    let entryCurrency = req.body.currency as string | undefined;
    if (!entryCurrency) {
      const { getBranchCurrencyInfo } = await import('../services/billingHelpers');
      const branchInfo = await getBranchCurrencyInfo(jwtBranchId);
      entryCurrency = branchInfo?.currencyCode ?? 'AED';
    }

    // Fail before writing anything: a non-cheque entry that names a cash/bank account
    // must have that account be the right type, and — for an outflow (Dividend/
    // Withdrawal) — actually hold enough to cover it. This used to only be checked
    // inside postEquityCashEffect's own "best-effort" try/catch AFTER the entry was
    // already saved and returned as success.
    if (
      !isChequeMode &&
      req.body.linkedCashAccountId &&
      (EQUITY_INFLOW_TYPES.includes(req.body.type) || EQUITY_OUTFLOW_TYPES.includes(req.body.type))
    ) {
      await requireCashAccount(Source, {
        branchId: jwtBranchId,
        paymentMode: req.body.paymentMode,
        explicitAccountId: req.body.linkedCashAccountId,
        amountToDeduct: EQUITY_OUTFLOW_TYPES.includes(req.body.type)
          ? Number(req.body.amount)
          : undefined,
      });
    }

    const entry = repo.create({
      ...req.body,
      currency: entryCurrency,
      linkedCashAccountId: isChequeMode ? undefined : req.body.linkedCashAccountId,
      branchId: jwtBranchId,
      createdBy: userId,
    }) as unknown as EquityEntry;
    const savedEntry = await repo.save(entry);

    await postEquityCashEffect(savedEntry, req.body, jwtBranchId, userId);

    res.status(201).json({ success: true, data: savedEntry });
  } catch (err) {
    next(err);
  }
};

export const updateEquityEntry = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(EquityEntry);
    const id = req.params.id as string;
    const entry = await repo.findOne({ where: { id } });
    if (!entry) throw new AppError('Equity entry not found', 404);

    const branchFilter: string[] = req.branchFilter ?? [];
    if (branchFilter.length > 0 && !branchFilter.includes(entry.branchId)) {
      throw new AppError('You do not have permission to modify this entry', 403);
    }

    // Editing an existing historical entry's amount/description/etc. is fine
    // even if its type is retired; only block *newly assigning* a retired type.
    if (
      req.body.type &&
      req.body.type !== entry.type &&
      RETIRED_EQUITY_TYPES.includes(req.body.type)
    ) {
      throw new AppError(
        `${req.body.type} entries can no longer be created manually — Retained Earnings is auto-computed from all-time profit/loss and does not roll up from this table.`,
        400,
      );
    }

    Object.assign(entry, req.body);
    const savedEntry = await repo.save(entry);
    res.json({ success: true, data: savedEntry });
  } catch (err) {
    next(err);
  }
};

export const deleteEquityEntry = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(EquityEntry);
    const id = req.params.id as string;

    const branchFilter: string[] = req.branchFilter ?? [];
    if (branchFilter.length > 0) {
      const entry = await repo.findOne({ where: { id } });
      if (!entry) throw new AppError('Equity entry not found', 404);
      if (!branchFilter.includes(entry.branchId)) {
        throw new AppError('You do not have permission to delete this entry', 403);
      }
    }

    await repo.delete(id);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
};

export const getEquitySummary = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(EquityEntry);
    const qb = repo.createQueryBuilder('e');
    applyBranchQB(qb as never, 'e', req.branchFilter ?? []);
    const rows = await qb.getMany();

    let shareCapital = 0,
      retainedEarnings = 0,
      reserves = 0,
      ownerContribution = 0,
      dividends = 0,
      withdrawals = 0,
      otherEquity = 0;
    for (const r of rows) {
      const amt = Number(r.amount);
      if (r.type === 'SHARE_CAPITAL') shareCapital += amt;
      if (r.type === 'RETAINED_EARNINGS' || r.type === 'PROFIT_TRANSFER') retainedEarnings += amt;
      if (r.type === 'LOSS_TRANSFER') retainedEarnings -= amt;
      if (r.type === 'RESERVES') reserves += amt;
      if (r.type === 'OWNER_CONTRIBUTION') ownerContribution += amt;
      if (r.type === 'DIVIDEND') dividends += amt;
      // WITHDRAWAL, OTHER and OPENING_BALANCE_EQUITY are all creatable equity types,
      // but were previously counted in no bucket at all — so a recorded withdrawal
      // never reduced equity and an opening balance never established it.
      if (r.type === 'WITHDRAWAL') withdrawals += amt;
      if (r.type === 'OTHER' || r.type === 'OPENING_BALANCE_EQUITY') otherEquity += amt;
    }

    // Retained Earnings cannot come from equity_entries: RETAINED_EARNINGS,
    // PROFIT_TRANSFER and LOSS_TRANSFER are all blocked from manual creation, so that
    // bucket is structurally always 0. The Balance Sheet derives the real figure from
    // all-time profit, which left this page reporting a different net equity for the same
    // branch — here 400,000 against the Balance Sheet's 339,500, adrift by exactly the
    // -60,500 of retained earnings. Use the same source so the two pages agree.
    {
      const branchFilterEq = req.branchFilter ?? [];
      let equityBaseCurrency = 'AED';
      if (branchFilterEq.length === 1) {
        const { getBranchCurrencyInfo } = await import('../services/billingHelpers');
        const info = await getBranchCurrencyInfo(branchFilterEq[0]);
        equityBaseCurrency = info?.currencyCode ?? 'AED';
      }
      const allTimePl = await computeProfitAndLoss(
        Source,
        branchFilterEq,
        ALL_TIME_START,
        todayInBusinessTz(),
        equityBaseCurrency,
        process.env.INVENTORY_SERVICE_URL || 'http://localhost:3003',
      );
      retainedEarnings = allTimePl.totalRevenue - allTimePl.totalExpenses;
    }

    const netEquity =
      shareCapital +
      retainedEarnings +
      reserves +
      ownerContribution +
      otherEquity -
      dividends -
      withdrawals;

    const assetRepo = Source.getRepository(AssetDepreciationRegister);
    const assetQb = assetRepo.createQueryBuilder('a').where('a.status = :s', { s: 'ACTIVE' });
    applyBranchQB(assetQb as never, 'a', req.branchFilter ?? []);
    const assets = await assetQb.getMany();
    let fixedNBV = 0;
    const postedForSummary = await postedAccumulatedByAsset(assets.map((a) => a.id));
    for (const a of assets) {
      fixedNBV += postedNbv(a, postedForSummary).nbv;
    }
    const cbRepo2 = Source.getRepository(CashBankAccount);
    const cbQbEq = cbRepo2.createQueryBuilder('a').where('a.isActive = :active', { active: true });
    applyBranchQB(cbQbEq as never, 'a', req.branchFilter ?? []);
    const cashAccts = await cbQbEq.getMany();
    const cashTotal = cashAccts.reduce((s, a) => s + Number(a.currentBalance), 0);
    const totalAssets = fixedNBV + cashTotal;

    const monthlyMap: Record<string, number> = {};
    const positive = [
      'SHARE_CAPITAL',
      'RETAINED_EARNINGS',
      'RESERVES',
      'OWNER_CONTRIBUTION',
      'PROFIT_TRANSFER',
    ];
    for (const r of rows) {
      const key = r.date.slice(0, 7);
      const delta = positive.includes(r.type) ? Number(r.amount) : -Number(r.amount);
      monthlyMap[key] = (monthlyMap[key] ?? 0) + delta;
    }
    let running = 0;
    const growthLine = Object.keys(monthlyMap)
      .sort()
      .map((month) => {
        running += monthlyMap[month];
        return { month, equity: running };
      });

    res.json({
      success: true,
      data: {
        shareCapital,
        retainedEarnings,
        reserves,
        ownerContribution,
        dividends,
        withdrawals,
        otherEquity,
        netEquity,
        totalAssets,
        growthLine,
      },
    });
  } catch (err) {
    next(err);
  }
};

export const getEquityStatement = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(EquityEntry);
    const { year } = req.query;
    const targetYear = year ? String(year) : String(new Date().getFullYear());
    const prevYear = String(Number(targetYear) - 1);
    const qb = repo.createQueryBuilder('e');
    applyBranchQB(qb as never, 'e', req.branchFilter ?? []);
    // ASC tie-break too: this drives a running balance, so two entries on the same
    // day must accumulate in a fixed order or the closing figures wobble.
    qb.orderBy('e.date', 'ASC').addOrderBy('e.createdAt', 'ASC');
    const all = await qb.getMany();

    const opening = { shareCapital: 0, retainedEarnings: 0, reserves: 0, total: 0 };
    const closing = { shareCapital: 0, retainedEarnings: 0, reserves: 0, total: 0 };
    const movements: Array<{
      date: string;
      type: string;
      description: string;
      shareCapital: number;
      retainedEarnings: number;
      reserves: number;
      total: number;
    }> = [];

    const apply = (
      type: string,
      amount: number,
      cols: { shareCapital: number; retainedEarnings: number; reserves: number; total: number },
    ) => {
      const a = amount;
      if (type === 'SHARE_CAPITAL' || type === 'OWNER_CONTRIBUTION') {
        cols.shareCapital += a;
        cols.total += a;
      } else if (['RETAINED_EARNINGS', 'PROFIT_TRANSFER'].includes(type)) {
        cols.retainedEarnings += a;
        cols.total += a;
      } else if (type === 'LOSS_TRANSFER') {
        cols.retainedEarnings -= a;
        cols.total -= a;
      } else if (type === 'RESERVES') {
        cols.reserves += a;
        cols.total += a;
      } else if (type === 'DIVIDEND') {
        cols.retainedEarnings -= a;
        cols.total -= a;
      } else {
        cols.total += a;
      }
    };

    for (const e of all) {
      if (e.date <= `${prevYear}-12-31`) {
        apply(e.type, Number(e.amount), opening);
      } else if (e.date.startsWith(targetYear)) {
        const row = {
          date: e.date,
          type: e.type,
          description: e.description,
          shareCapital: 0,
          retainedEarnings: 0,
          reserves: 0,
          total: 0,
        };
        apply(e.type, Number(e.amount), row);
        movements.push(row);
      }
    }
    closing.shareCapital = opening.shareCapital + movements.reduce((s, m) => s + m.shareCapital, 0);
    closing.retainedEarnings =
      opening.retainedEarnings + movements.reduce((s, m) => s + m.retainedEarnings, 0);
    closing.reserves = opening.reserves + movements.reduce((s, m) => s + m.reserves, 0);
    closing.total = closing.shareCapital + closing.retainedEarnings + closing.reserves;

    res.json({ success: true, data: { year: targetYear, opening, movements, closing } });
  } catch (err) {
    next(err);
  }
};

export const getBalanceSheet = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const branchF = req.branchFilter ?? [];
    const INV_URL = process.env.INVENTORY_SERVICE_URL || 'http://localhost:3003';

    // Per-branch base currency; fall back to AED for multi-branch / admin views
    let baseCurrency = 'AED';
    if (branchF.length === 1) {
      const { getBranchCurrencyInfo } = await import('../services/billingHelpers');
      const info = await getBranchCurrencyInfo(branchF[0]);
      baseCurrency = info?.currencyCode ?? 'AED';
    }

    const bs = await computeBalanceSheet(
      Source,
      branchF,
      todayInBusinessTz(),
      baseCurrency,
      INV_URL,
    );

    res.json({
      success: true,
      data: {
        assets: {
          cash: +bs.cashInHand.toFixed(2),
          bank: +bs.cashAtBank.toFixed(2),
          cashAndBank: +(bs.cashInHand + bs.cashAtBank).toFixed(2),
          fixedAssetsGross: +bs.equipmentGrossCost.toFixed(2),
          accumulatedDepreciation: +bs.accumulatedDepreciation.toFixed(2),
          fixedAssetsNet: +bs.equipmentNBV.toFixed(2),
          invoiceAR: +bs.invoiceAR.toFixed(2),
          manualAR: +bs.manualAR.toFixed(2),
          accountsReceivable: +bs.accountsReceivable.toFixed(2),
          securityDepositsReceivable: +bs.securityDepositsReceivable.toFixed(2),
          sparePartsInventory: +bs.sparePartsInventory.toFixed(2),
          // These three were added to computeBalanceSheet's totals (and to the Chart of
          // Accounts endpoint's response) earlier, but this endpoint — the actual
          // Balance Sheet page — was never updated to display them. totalAssets already
          // included them internally, so isBalanced/difference were correct all along;
          // only the visible line-item breakdown was incomplete, meaning the displayed
          // lines would never sum to the displayed total.
          productInventory: +bs.productInventory.toFixed(2),
          equipmentOnRent: +bs.equipmentOnRent.toFixed(2),
          chequesInHand: +bs.chequesInHand.toFixed(2),
          inventoryUnavailable: bs.inventoryUnavailable,
          custom: bs.customAssets.map((c) => ({
            name: c.accountName,
            code: c.accountNumber,
            amount: +c.amount.toFixed(2),
          })),
          total: +bs.totalAssets.toFixed(2),
        },
        liabilities: {
          accountsPayable: +bs.accountsPayable.toFixed(2),
          accruedExpenses: +bs.accruedExpenses.toFixed(2),
          vatPayable: +bs.vatPayable.toFixed(2),
          securityDepositsReceived: +bs.securityDepositsReceived.toFixed(2),
          custom: bs.customLiabilities.map((c) => ({
            name: c.accountName,
            code: c.accountNumber,
            amount: +c.amount.toFixed(2),
          })),
          total: +bs.totalLiabilities.toFixed(2),
        },
        equity: {
          ownerCapital: +bs.ownerCapital.toFixed(2),
          retainedEarnings: +bs.retainedEarnings.toFixed(2),
          reserves: +bs.reserves.toFixed(2),
          dividends: +bs.dividends.toFixed(2),
          custom: bs.customEquity.map((c) => ({
            name: c.accountName,
            code: c.accountNumber,
            amount: +c.amount.toFixed(2),
          })),
          total: +bs.totalEquity.toFixed(2),
        },
        totalAssets: +bs.totalAssets.toFixed(2),
        totalLiabilities: +bs.totalLiabilities.toFixed(2),
        totalEquity: +bs.totalEquity.toFixed(2),
        totalLiabilitiesAndEquity: +bs.totalLiabilitiesAndEquity.toFixed(2),
        difference: +bs.difference.toFixed(2),
        isBalanced: bs.isBalanced,
        currency: baseCurrency,
        currencyWarnings: bs.currencyWarnings,
        dataWarnings: bs.dataWarnings,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── CHART DATA ENDPOINTS ─────────────────────────────────────────────────────

export const getExpenseCharts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ExpenseEntry);
    const qb = repo.createQueryBuilder('e');
    applyBranchQB(qb as never, 'e', req.branchFilter ?? []);
    const rows = await qb.getMany();

    const monthlyMap: Record<string, Record<string, number>> = {};
    const catMap: Record<string, number> = {};
    const statusMap: Record<string, number> = {};

    for (const r of rows) {
      const month = String(r.date).slice(0, 7);
      if (!monthlyMap[month]) monthlyMap[month] = {};
      monthlyMap[month][r.category] = (monthlyMap[month][r.category] ?? 0) + Number(r.netAmount);
      catMap[r.category] = (catMap[r.category] ?? 0) + Number(r.netAmount);
      statusMap[r.status] = (statusMap[r.status] ?? 0) + Number(r.netAmount);
    }

    const monthlyTrend = Object.entries(monthlyMap)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, cats]) => ({ month, ...cats }));
    const categoryDonut = Object.entries(catMap).map(([name, value]) => ({ name, value }));
    const statusDistribution = Object.entries(statusMap).map(([name, value]) => ({ name, value }));
    const topMonths = Object.entries(monthlyMap)
      .map(([month, cats]) => ({ month, total: Object.values(cats).reduce((s, v) => s + v, 0) }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 6);

    res.json({
      success: true,
      data: {
        monthlyTrend,
        categories: Object.keys(catMap),
        categoryDonut,
        statusDistribution,
        topMonths,
      },
    });
  } catch (err) {
    next(err);
  }
};

export const getReceivableCharts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ManualReceivable);
    const qb = repo.createQueryBuilder('r');
    applyBranchQB(qb as never, 'r', req.branchFilter ?? []);
    const rows = await qb.getMany();

    const typeMap: Record<string, number> = {};
    const customerMap: Record<string, number> = {};
    const monthlyIssued: Record<string, number> = {};
    const monthlyPaid: Record<string, number> = {};

    for (const r of rows) {
      // Manual receivables linked to an invoice are the invoice's own AR — counted
      // once below via the invoice query, never here (same guard as the main
      // Receivable page and the 1003 balance-sheet aggregate).
      if (r.linkedInvoiceId) continue;
      typeMap[r.type] = (typeMap[r.type] ?? 0) + Number(r.amount);
      if (r.customerName)
        customerMap[r.customerName] = (customerMap[r.customerName] ?? 0) + Number(r.amount);
      const month = String(r.issueDate).slice(0, 7);
      monthlyIssued[month] = (monthlyIssued[month] ?? 0) + Number(r.amount);
      monthlyPaid[month] = (monthlyPaid[month] ?? 0) + Number(r.amountPaid ?? 0);
    }

    // Invoice-based AR — was previously missing entirely from this endpoint, so the
    // AR Analytics charts looked empty for any branch whose receivables are mostly
    // invoice-driven (the norm) rather than manual entries (the exception). Same
    // EXCL_STATUS/VALID_INVOICES population as the 1003 balance-sheet figure and the
    // Receivable page's own accounts-receivable line-item endpoint, but unfiltered by
    // outstanding balance here — a fully-collected invoice still belongs on the
    // collection-rate trend and the by-type/top-customer totals.
    const branchFilter = (req.branchFilter ?? []).filter((b) => /^[0-9a-f-]{36}$/i.test(b));
    const branchClause =
      branchFilter.length === 1
        ? `AND i."branchId" = '${branchFilter[0]}'`
        : branchFilter.length > 1
          ? `AND i."branchId" IN (${branchFilter.map((b) => `'${b}'`).join(',')})`
          : '';
    const invoiceRows = await Source.query<
      {
        saleType: string;
        customer_name: string | null;
        createdAt: string;
        totalAmount: string;
        paid: string;
      }[]
    >(`
      SELECT i."saleType", i.customer_name, TO_CHAR(i."createdAt", 'YYYY-MM-DD') AS "createdAt",
             -- Same figure the Receivable table and the 1003 balance-sheet line use. This
             -- query claimed the same population as those two but kept reading the raw
             -- totalAmount column, which for a RENT/LEASE contract is a running contract
             -- figure rather than what was issued — so the charts plotted a different
             -- number from the table sitting directly above them on the same page.
             CASE
               WHEN i."saleType" IN ('RENT', 'LEASE')
                 THEN COALESCE(adv.amount, i."advanceAmount", 0) + COALESCE(ur.billed, 0)
               ELSE i."totalAmount"
             END AS "totalAmount",
             COALESCE(pt.paid, 0) AS paid
      FROM invoices i
      LEFT JOIN (
        SELECT DISTINCT ON ("invoiceId") "invoiceId", amount
        FROM sale_payment_requests
        WHERE "paymentContext" IN ('RENT_ADVANCE', 'LEASE_ADVANCE')
        ORDER BY "invoiceId", "createdAt" ASC
      ) adv ON adv."invoiceId" = i.id
      LEFT JOIN (
        SELECT "contractId", SUM(COALESCE("totalCharge", 0)) AS billed
        FROM usage_records
        WHERE "billType" IS DISTINCT FROM 'ADVANCE'
          AND "billType" IS DISTINCT FROM 'SECURITY_DEPOSIT'
        GROUP BY "contractId"
      ) ur ON ur."contractId" = i.id
      LEFT JOIN (
        SELECT invoice_id, SUM(paid) AS paid FROM (
          -- Deposits excluded — see PaymentTransaction.isSecurityDeposit. They aren't
          -- collections against what was issued, so they must not lift the collection
          -- rate this chart plots.
          SELECT "invoice_id" AS invoice_id, SUM(amount) AS paid
          FROM payment_transactions
          WHERE is_security_deposit = FALSE
          GROUP BY "invoice_id"
          UNION ALL
          SELECT "invoiceId" AS invoice_id, SUM("amountPaid") AS paid
          FROM payment_ledgers
          GROUP BY "invoiceId"
        ) u GROUP BY invoice_id
      ) pt ON pt.invoice_id = i.id
      WHERE i.status NOT IN ('DRAFT','CANCELLED','EXPIRED','RETAKEN','SUPERSEDED')
        AND (i.type = 'FINAL' OR (i.type = 'PROFORMA' AND i.status IN ('ACTIVE_CONTRACT', 'INVOICED', 'PAID')) OR i.type = 'OPENING')
        AND (CASE
               WHEN i."saleType" IN ('RENT', 'LEASE')
                 THEN COALESCE(adv.amount, i."advanceAmount", 0) + COALESCE(ur.billed, 0)
               ELSE i."totalAmount"
             END) > 0
        AND i."deletedAt" IS NULL
        ${branchClause}
    `);

    for (const inv of invoiceRows) {
      const issued = Number(inv.totalAmount);
      const paid = Math.min(Number(inv.paid), issued);
      typeMap[inv.saleType] = (typeMap[inv.saleType] ?? 0) + issued;
      if (inv.customer_name)
        customerMap[inv.customer_name] = (customerMap[inv.customer_name] ?? 0) + issued;
      const month = inv.createdAt.slice(0, 7);
      monthlyIssued[month] = (monthlyIssued[month] ?? 0) + issued;
      monthlyPaid[month] = (monthlyPaid[month] ?? 0) + paid;
    }

    const collectionRate = Object.keys({ ...monthlyIssued, ...monthlyPaid })
      .sort()
      .map((month) => ({
        month,
        issued: monthlyIssued[month] ?? 0,
        collected: monthlyPaid[month] ?? 0,
        rate: monthlyIssued[month]
          ? Math.round(((monthlyPaid[month] ?? 0) / monthlyIssued[month]) * 100)
          : 0,
      }));
    const byType = Object.entries(typeMap).map(([name, value]) => ({ name, value }));
    const topCustomers = Object.entries(customerMap)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 10)
      .map(([name, value]) => ({ name, value }));

    res.json({ success: true, data: { collectionRate, byType, topCustomers } });
  } catch (err) {
    next(err);
  }
};

export const getPayableCharts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ManualPayable);
    const qb = repo.createQueryBuilder('p');
    applyBranchQB(qb as never, 'p', req.branchFilter ?? []);
    const rows = await qb.getMany();

    const typeMap: Record<string, number> = {};
    const vendorMap: Record<string, number> = {};
    // monthlyData stores { payable: total_amount_owed, paid: amount_paid } per month
    const monthlyData: Record<string, { payable: number; paid: number }> = {};

    for (const p of rows) {
      // Manual payables linked to a PO are the PO's own AP — counted once below via
      // the purchases call, never here (same guard as the 2001 balance-sheet
      // aggregate and the Payable page's own merge).
      if (p.linkedPurchaseId) continue;
      typeMap[p.type] = (typeMap[p.type] ?? 0) + Number(p.amount);
      vendorMap[p.payableTo] = (vendorMap[p.payableTo] ?? 0) + Number(p.amount);
      const month = String(p.issueDate).slice(0, 7);
      if (!month || month === 'undefined') continue;
      if (!monthlyData[month]) monthlyData[month] = { payable: 0, paid: 0 };
      // Use total amount incurred (not just paid) so chart shows data even with no payments
      monthlyData[month].payable += Number(p.amount) || 0;
      monthlyData[month].paid += Number(p.amountPaid ?? 0) || 0;
    }

    // Also pull purchase orders from inventory service to include in monthly chart.
    // Was previously an unauthenticated fetch() to a route behind authMiddleware —
    // always 401'd and silently swallowed by the catch below, so this block has
    // never actually run. Fixed to use the same self-signed internal-service token
    // pattern already used elsewhere in this file (internalFetchJSON). Since that
    // token carries role=ADMIN (needed to pass ven_inv's own auth check), it would
    // otherwise see every branch's purchases regardless of who's asking — pass the
    // real caller's branch through explicitly to keep this scoped like the rest of
    // the chart. Left unscoped only when the caller has 0 or multiple branches in
    // view (e.g. an admin looking at "all branches"), matching how cross-branch
    // aggregates elsewhere in this codebase already behave.
    const INV_URL = process.env.INVENTORY_SERVICE_URL || 'http://localhost:3003';
    const chartBranchFilter = req.branchFilter ?? [];
    const branchQs =
      chartBranchFilter.length === 1 ? `?branchId=${encodeURIComponent(chartBranchFilter[0])}` : '';
    const purchaseJson = await internalFetchJSON<{
      success: boolean;
      data: Array<{
        id: string;
        totalAmount: number;
        paidAmount?: number;
        createdAt: string;
        vendor?: { name: string };
        purchaseOrigin?: string;
      }>;
    }>(`${INV_URL}/purchases${branchQs}`);
    const purchases = purchaseJson?.data ?? [];
    for (const p of purchases) {
      const month = String(p.createdAt).slice(0, 7);
      if (!month || month === 'undefined') continue;
      if (!monthlyData[month]) monthlyData[month] = { payable: 0, paid: 0 };
      monthlyData[month].payable += Number(p.totalAmount) || 0;
      monthlyData[month].paid += Number(p.paidAmount ?? 0) || 0;

      // Also add to vendor map
      const vendor = p.vendor?.name ?? 'Unknown Vendor';
      vendorMap[vendor] = (vendorMap[vendor] ?? 0) + Number(p.totalAmount);

      // Purchases are VENDOR_INVOICE type
      typeMap['VENDOR_INVOICE'] = (typeMap['VENDOR_INVOICE'] ?? 0) + Number(p.totalAmount);
    }

    const byType = Object.entries(typeMap).map(([name, value]) => ({ name, value }));
    const topVendors = Object.entries(vendorMap)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 5)
      .map(([name, value]) => ({ name, value }));
    const monthly = Object.entries(monthlyData)
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-12)
      .map(([month, v]) => ({ month, payable: v.payable, paid: v.paid, amount: v.payable }));

    res.json({ success: true, data: { byType, topVendors, monthly, monthlyPayments: monthly } });
  } catch (err) {
    next(err);
  }
};

export const getDepreciationCharts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const assetRepo3 = Source.getRepository(AssetDepreciationRegister);
    const qb = assetRepo3.createQueryBuilder('a');
    applyBranchQB(qb as never, 'a', req.branchFilter ?? []);
    const assets = await qb.getMany();

    const brandMap: Record<string, { cost: number; nbv: number }> = {};
    const statusMap: Record<string, number> = {};

    const postedForCharts = await postedAccumulatedByAsset(assets.map((a) => a.id));
    for (const a of assets) {
      const bid = a.brandId ?? 'Unknown';
      if (!brandMap[bid]) brandMap[bid] = { cost: 0, nbv: 0 };
      brandMap[bid].cost += Number(a.purchasePrice);
      brandMap[bid].nbv += postedNbv(a, postedForCharts).nbv;
      statusMap[a.status] = (statusMap[a.status] ?? 0) + 1;
    }

    const costVsNBV = Object.entries(brandMap).map(([brand, v]) => ({
      brand,
      cost: v.cost,
      nbv: v.nbv,
    }));
    const statusPie = Object.entries(statusMap).map(([name, value]) => ({ name, value }));

    const journalRepo2 = Source.getRepository(DepreciationJournalEntry);
    const journals = await journalRepo2.find({
      where: { status: 'POSTED' },
      order: { periodYear: 'ASC', periodMonth: 'ASC' },
    });
    const monthlyCharge = journals.map((j) => ({
      month: `${j.periodYear}-${String(j.periodMonth).padStart(2, '0')}`,
      amount: Number(j.totalAmount),
    }));

    res.json({ success: true, data: { costVsNBV, statusPie, monthlyCharge } });
  } catch (err) {
    next(err);
  }
};

export const getEquityCharts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(EquityEntry);
    const qb = repo.createQueryBuilder('e');
    applyBranchQB(qb as never, 'e', req.branchFilter ?? []);
    // ASC tie-break too: this drives a running balance, so two entries on the same
    // day must accumulate in a fixed order or the closing figures wobble.
    qb.orderBy('e.date', 'ASC').addOrderBy('e.createdAt', 'ASC');
    const rows = await qb.getMany();

    const typeMap: Record<string, number> = {};
    const positive3 = [
      'SHARE_CAPITAL',
      'RETAINED_EARNINGS',
      'RESERVES',
      'OWNER_CONTRIBUTION',
      'PROFIT_TRANSFER',
    ];
    for (const r of rows) {
      const sign = positive3.includes(r.type) ? 1 : -1;
      typeMap[r.type] = (typeMap[r.type] ?? 0) + Number(r.amount) * sign;
    }
    const composition = Object.entries(typeMap)
      .filter(([, v]) => v > 0)
      .map(([name, value]) => ({ name, value }));

    let running = 0;
    const waterfall = rows.map((r) => {
      const sign = positive3.includes(r.type) ? 1 : -1;
      const delta = Number(r.amount) * sign;
      const start = delta >= 0 ? running : running + delta;
      running += delta;
      return {
        name: r.type,
        value: Math.abs(delta),
        start,
        fill: delta >= 0 ? '#10b981' : '#ef4444',
      };
    });

    running = 0;
    const monthMap2: Record<string, number> = {};
    for (const r of rows) {
      const month = r.date.slice(0, 7);
      const sign = positive3.includes(r.type) ? 1 : -1;
      monthMap2[month] = (monthMap2[month] ?? 0) + Number(r.amount) * sign;
    }
    const growthLine = Object.keys(monthMap2)
      .sort()
      .map((month) => {
        running += monthMap2[month];
        return { month, equity: running };
      });

    res.json({ success: true, data: { composition, waterfall, growthTrend: growthLine } });
  } catch (err) {
    next(err);
  }
};

// ─── PROFIT & LOSS ────────────────────────────────────────────────────────────

export const getProfitLoss = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { fromDate, toDate, period } = req.query;
    const branchF = req.branchFilter ?? [];
    const INV_URL = process.env.INVENTORY_SERVICE_URL || 'http://localhost:3003';

    let dateFrom: string, dateTo: string;
    if (fromDate && toDate) {
      dateFrom = fromDate as string;
      dateTo = toDate as string;
    } else {
      const range = getPeriodRange(period as string);
      dateFrom = range.fromDate;
      dateTo = range.toDate;
    }

    // Determine base currency: prefer the most-used invoice currency in this period
    // (avoids silently dropping all revenue when the branch currency ≠ invoice currency
    // and no exchange rate is configured). Falls back to branch currency, then 'AED'.
    let baseCurrency = 'AED';
    if (branchF.length === 1) {
      const { getBranchCurrencyInfo } = await import('../services/billingHelpers');
      const info = await getBranchCurrencyInfo(branchF[0]);
      baseCurrency = info?.currencyCode ?? 'AED';
    }
    // Override with the dominant invoice currency so revenue is never zeroed by missing FX rates.
    // This MUST be scoped to the branches being reported on: unscoped, a branch whose own
    // invoices are all in its own currency would inherit whichever currency happens to be
    // most common company-wide, and then every one of its amounts gets dropped for want of
    // an FX rate — reporting zero revenue and zero expenses with only a soft warning.
    const dominantBranchIds = branchF.filter((b) => /^[0-9a-f-]{36}$/i.test(b));
    const dominantBranchClause =
      dominantBranchIds.length > 0
        ? `AND "branchId" IN (${dominantBranchIds.map((b) => `'${b}'`).join(',')})`
        : '';
    const dominantCcyRow = await Source.query<{ currency_code: string; cnt: string }[]>(`
      SELECT COALESCE("currency_code", 'AED') AS currency_code, COUNT(*) AS cnt
      FROM invoices
      WHERE "deletedAt" IS NULL
        AND status NOT IN ('DRAFT','CANCELLED','EXPIRED','RETAKEN','SUPERSEDED')
        AND (type = 'FINAL' OR (type = 'PROFORMA' AND status IN ('ACTIVE_CONTRACT','INVOICED','PAID')))
        AND ${bizDateSql('"createdAt"')} BETWEEN '${dateFrom}' AND '${dateTo}'
        ${dominantBranchClause}
      GROUP BY "currency_code"
      ORDER BY cnt DESC
      LIMIT 1
    `);
    if (dominantCcyRow[0]?.currency_code) {
      baseCurrency = dominantCcyRow[0].currency_code;
    }

    const pl = await computeProfitAndLoss(Source, branchF, dateFrom, dateTo, baseCurrency, INV_URL);

    // Count invoices in period (all non-draft/cancelled types that generate revenue)
    const invRepo = Source.getRepository(Invoice);
    const invCountQb = invRepo
      .createQueryBuilder('i')
      .select('COUNT(i.id)', 'cnt')
      .where(`${bizDateSql('i."createdAt"')} BETWEEN :from AND :to`, { from: dateFrom, to: dateTo })
      .andWhere(`i.status NOT IN ('DRAFT','CANCELLED','EXPIRED','RETAKEN','SUPERSEDED')`)
      .andWhere(
        `(i.type = 'FINAL' OR (i.type = 'PROFORMA' AND i.status IN ('ACTIVE_CONTRACT', 'INVOICED', 'PAID')))`,
      )
      .andWhere('i."deletedAt" IS NULL');
    applyBranchQB(invCountQb as never, 'i', branchF);
    const invCountRow = await invCountQb.getRawOne<{ cnt: string }>();
    const invoiceCount = Number(invCountRow?.cnt ?? 0);

    // Count expense entries in period
    const expRepo = Source.getRepository(ExpenseEntry);
    const expCountQb = expRepo
      .createQueryBuilder('e')
      .select('COUNT(e.id)', 'cnt')
      .where(`e.date BETWEEN :from AND :to`, { from: dateFrom, to: dateTo })
      .andWhere(`e.status IN ('APPROVED','PAID')`);
    applyBranchQB(expCountQb as never, 'e', branchF);
    const expCountRow = await expCountQb.getRawOne<{ cnt: string }>();
    const expenseCount = Number(expCountRow?.cnt ?? 0);

    // Total tax collected from invoices in period — apply SAME branch filter as revenue
    const taxQb = invRepo
      .createQueryBuilder('i')
      .select(`COALESCE(SUM(i.tax_amount), 0)`, 'total')
      .where(`${bizDateSql('i."createdAt"')} BETWEEN :from AND :to`, { from: dateFrom, to: dateTo })
      .andWhere(`i.status NOT IN ('DRAFT','CANCELLED','EXPIRED','RETAKEN','SUPERSEDED')`)
      .andWhere(
        `(i.type = 'FINAL' OR (i.type = 'PROFORMA' AND i.status IN ('ACTIVE_CONTRACT', 'INVOICED', 'PAID')))`,
      )
      .andWhere('i."deletedAt" IS NULL');
    applyBranchQB(taxQb as never, 'i', branchF);
    const taxRow = await taxQb.getRawOne<{ total: string }>();
    const totalTax = Number(taxRow?.total ?? 0);

    // All revenue lines — always include all types for display; non-zero filtered on frontend
    const revenueByType: Record<string, number> = {
      RENT: pl.rentalRevenue,
      LEASE: pl.leaseRevenue,
      SALE: pl.salesRevenue, // SALE + PRODUCT_SALE combined
      SERVICE: pl.serviceRevenue,
      AMC_SMA: pl.amcSmaRevenue,
      SPAREPART_SALE: pl.sparePartSalesRevenue,
      ACCESSORIES: pl.accessoriesRevenue,
      USAGE: pl.usageRevenue,
      OTHER: pl.otherIncome,
    };
    // Custom (non-system) income accounts — named individually rather than folded
    // into OTHER, since they're already excluded from otherIncome upstream.
    for (const c of pl.customIncome) {
      if (c.amount !== 0) revenueByType[c.accountName] = c.amount;
    }

    // Only include expense lines that are non-zero
    const allExpByCategory: Record<string, number> = {
      SPARE_PARTS: pl.costOfParts,
      LABOUR: pl.labourCost,
      DEPRECIATION: pl.depreciationExpense,
      VENDOR_PURCHASE: pl.vendorPurchases,
      SHIPPING_HANDLING: pl.shippingHandling,
      SALARY: pl.salaryExpense,
      TRAVEL: pl.travelExpense,
      RENT: pl.rentExpense,
      UTILITIES: pl.utilitiesExpense,
      MARKETING: pl.marketingExpense,
      MAINTENANCE: pl.maintenanceExpense,
      INSURANCE: pl.insuranceExpense,
      IMPORT_LABOUR: pl.importLabourCost,
      CUSTOMS_DUTY: pl.customsDuty,
      CARD_PROCESSING_FEE: pl.cardProcessingFees,
      OTHER: pl.otherExpenses,
    };
    // Custom (non-system) expense accounts — same reasoning as revenueByType above.
    for (const c of pl.customExpenses) {
      if (c.amount !== 0) allExpByCategory[c.accountName] = c.amount;
    }
    const expByCategory = Object.fromEntries(
      Object.entries(allExpByCategory).filter(([, v]) => v !== 0),
    );

    const margin = pl.totalRevenue > 0 ? +((pl.netProfit / pl.totalRevenue) * 100).toFixed(2) : 0;

    res.json({
      success: true,
      data: {
        fromDate: dateFrom,
        toDate: dateTo,
        totalRevenue: +pl.totalRevenue.toFixed(2),
        totalExpenses: +pl.totalExpenses.toFixed(2),
        netProfit: +pl.netProfit.toFixed(2),
        grossProfit: +pl.grossProfit.toFixed(2),
        margin,
        totalTax: +totalTax.toFixed(2),
        totalIncome: +pl.totalRevenue.toFixed(2),
        invoiceCount,
        expenseCount,
        revenueByType,
        expByCategory,
        currency: baseCurrency,
        currencyWarnings: pl.currencyWarnings,
        dataWarnings: pl.dataWarnings,
        monthly: [],
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── EXCHANGE RATES ───────────────────────────────────────────────────────────

export const getExchangeRates = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rates = await Source.getRepository(ExchangeRate).find({ order: { createdAt: 'DESC' } });
    res.json({ success: true, data: rates });
  } catch (err) {
    next(err);
  }
};

export const setExchangeRate = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(ExchangeRate);
    const { fromCurrency, toCurrency, rate } = req.body;
    const existing = await repo.findOne({ where: { fromCurrency, toCurrency } });
    if (existing) {
      existing.rate = Number(rate);
      existing.setBy = req.user?.userId ?? 'system';
      const saved = await repo.save(existing);
      return res.json({ success: true, data: saved });
    }
    const newRate = repo.create({
      fromCurrency,
      toCurrency,
      rate: Number(rate),
      setBy: req.user?.userId ?? 'system',
    }) as unknown as ExchangeRate;
    const saved = await repo.save(newRate);
    res.status(201).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

// ─── ADMIN CONSOLIDATED ENDPOINTS ─────────────────────────────────────────────

export const getConsolidatedKPIs = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { period } = req.query;
    const bFilter = req.branchFilter ?? [];
    const { fromDate, toDate } = getPeriodRange(period as string);

    const cbRepo = Source.getRepository(CashBankAccount);
    const cbQb = cbRepo.createQueryBuilder('a').where('a.isActive = :active', { active: true });
    applyBranchQB(cbQb as never, 'a', bFilter);
    const cashAccts = await cbQb.getMany();
    const totalCash = cashAccts
      .filter((a) => a.type === 'CASH')
      .reduce((s, a) => s + Number(a.currentBalance), 0);
    const totalBank = cashAccts
      .filter((a) => a.type === 'BANK')
      .reduce((s, a) => s + Number(a.currentBalance), 0);

    const rcvRepo = Source.getRepository(ManualReceivable);
    const rcvQb = rcvRepo.createQueryBuilder('r').where('r.status != :s', { s: 'PAID' });
    applyBranchQB(rcvQb as never, 'r', bFilter);
    const receivables = await rcvQb.getMany();
    const totalReceivable = receivables.reduce((s, r) => s + Number(r.outstanding ?? 0), 0);
    const today = new Date();
    const overdueReceivables = receivables
      .filter((r) => {
        const diff = (today.getTime() - new Date(r.dueDate).getTime()) / 86400000;
        return diff > 90;
      })
      .reduce((s, r) => s + Number(r.outstanding ?? 0), 0);

    const payRepo = Source.getRepository(ManualPayable);
    const payQb = payRepo.createQueryBuilder('p').where('p.status != :s', { s: 'PAID' });
    applyBranchQB(payQb as never, 'p', bFilter);
    const payables = await payQb.getMany();
    const totalPayable = payables.reduce((s, p) => s + Number(p.outstanding ?? 0), 0);

    const invoiceRepo = Source.getRepository(Invoice);
    const invQb = invoiceRepo
      .createQueryBuilder('i')
      .where('CAST(i.createdAt AS DATE) >= :from', { from: fromDate })
      .andWhere('CAST(i.createdAt AS DATE) <= :to', { to: toDate })
      .andWhere('i.status NOT IN (:...excl)', { excl: ['DRAFT', 'CANCELLED'] });
    applyBranchQB(invQb as never, 'i', bFilter);
    const invoices = await invQb.getMany();
    const totalRevenue = invoices.reduce(
      (s, i) => s + Number(i.totalAmount) - Number(i.taxAmount ?? 0),
      0,
    );

    const expRepo = Source.getRepository(ExpenseEntry);
    const expQb = expRepo
      .createQueryBuilder('e')
      .where('e.date >= :from', { from: fromDate })
      .andWhere('e.date <= :to', { to: toDate })
      .andWhere('e.status IN (:...statuses)', { statuses: ['APPROVED', 'PAID'] });
    applyBranchQB(expQb as never, 'e', bFilter);
    const expEntries = await expQb.getMany();
    const totalExpenses = expEntries.reduce((s, e) => s + Number(e.amount), 0);
    const netProfit = totalRevenue - totalExpenses;

    const branchSet = new Set([
      ...cashAccts.map((a) => a.branchId),
      ...receivables.map((r) => r.branchId),
      ...payables.map((p) => p.branchId),
    ]);
    const perBranch = Array.from(branchSet).map((bid) => ({
      branchId: bid,
      cash: cashAccts
        .filter((a) => a.branchId === bid && a.type === 'CASH')
        .reduce((s, a) => s + Number(a.currentBalance), 0),
      bank: cashAccts
        .filter((a) => a.branchId === bid && a.type === 'BANK')
        .reduce((s, a) => s + Number(a.currentBalance), 0),
      receivable: receivables
        .filter((r) => r.branchId === bid)
        .reduce((s, r) => s + Number(r.outstanding ?? 0), 0),
      payable: payables
        .filter((p) => p.branchId === bid)
        .reduce((s, p) => s + Number(p.outstanding ?? 0), 0),
      expenses: expEntries
        .filter((e) => e.branchId === bid)
        .reduce((s, e) => s + Number(e.amount), 0),
      total: cashAccts
        .filter((a) => a.branchId === bid)
        .reduce((s, a) => s + Number(a.currentBalance), 0),
    }));

    res.json({
      success: true,
      data: {
        totalCash,
        totalBank,
        totalReceivable,
        totalPayable,
        netProfit,
        overdueReceivables,
        perBranch,
      },
    });
  } catch (err) {
    next(err);
  }
};

export const getBranchPerformance = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { period } = req.query;
    const bFilter = req.branchFilter ?? [];
    const { fromDate, toDate } = getPeriodRange(period as string);

    const invoiceRepo = Source.getRepository(Invoice);
    const invQb = invoiceRepo
      .createQueryBuilder('i')
      .where('CAST(i.createdAt AS DATE) >= :from', { from: fromDate })
      .andWhere('CAST(i.createdAt AS DATE) <= :to', { to: toDate })
      .andWhere('i.status NOT IN (:...excl)', { excl: ['DRAFT', 'CANCELLED'] });
    applyBranchQB(invQb as never, 'i', bFilter);
    const invoices = await invQb.getMany();

    const expRepo = Source.getRepository(ExpenseEntry);
    const expQb = expRepo
      .createQueryBuilder('e')
      .where('e.date >= :from', { from: fromDate })
      .andWhere('e.date <= :to', { to: toDate })
      .andWhere('e.status IN (:...statuses)', { statuses: ['APPROVED', 'PAID'] });
    applyBranchQB(expQb as never, 'e', bFilter);
    const expEntries = await expQb.getMany();

    const rcvRepo = Source.getRepository(ManualReceivable);
    const rcvQb = rcvRepo.createQueryBuilder('r').where('r.status != :s', { s: 'PAID' });
    applyBranchQB(rcvQb as never, 'r', bFilter);
    const receivables = await rcvQb.getMany();

    const payRepo = Source.getRepository(ManualPayable);
    const payQb = payRepo.createQueryBuilder('p').where('p.status != :s', { s: 'PAID' });
    applyBranchQB(payQb as never, 'p', bFilter);
    const payables = await payQb.getMany();

    const cbRepo = Source.getRepository(CashBankAccount);
    const cbQb = cbRepo.createQueryBuilder('a').where('a.isActive = :active', { active: true });
    applyBranchQB(cbQb as never, 'a', bFilter);
    const accounts = await cbQb.getMany();

    const branchSet = new Set([
      ...invoices.map((i) => i.branchId),
      ...expEntries.map((e) => e.branchId),
      ...receivables.map((r) => r.branchId),
      ...payables.map((p) => p.branchId),
    ]);

    const today = new Date();
    const rows = Array.from(branchSet).map((bid) => {
      const revenue = invoices
        .filter((i) => i.branchId === bid)
        .reduce((s, i) => s + Number(i.totalAmount) - Number(i.taxAmount ?? 0), 0);
      const expenses = expEntries
        .filter((e) => e.branchId === bid)
        .reduce((s, e) => s + Number(e.amount), 0);
      const netProfit = revenue - expenses;
      const marginPct = revenue > 0 ? +((netProfit / revenue) * 100).toFixed(1) : 0;
      const rcv = receivables.filter((r) => r.branchId === bid);
      const receivablesAmt = rcv.reduce((s, r) => s + Number(r.outstanding ?? 0), 0);
      const payablesAmt = payables
        .filter((p) => p.branchId === bid)
        .reduce((s, p) => s + Number(p.outstanding ?? 0), 0);
      const cash = accounts
        .filter((a) => a.branchId === bid)
        .reduce((s, a) => s + Number(a.currentBalance), 0);
      const overdueCount = rcv.filter(
        (r) => (today.getTime() - new Date(r.dueDate).getTime()) / 86400000 > 30,
      ).length;
      const status: 'HEALTHY' | 'WATCH' | 'ALERT' =
        marginPct >= 20 ? 'HEALTHY' : marginPct >= 5 ? 'WATCH' : 'ALERT';
      return {
        branchId: bid,
        revenue,
        expenses,
        grossProfit: netProfit,
        netProfit,
        marginPct,
        receivables: receivablesAmt,
        payables: payablesAmt,
        cash,
        overdueCount,
        status,
      };
    });

    res.json({ success: true, data: rows });
  } catch (err) {
    next(err);
  }
};

export const getBranchComparison = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { period } = req.query;
    const bFilter = req.branchFilter ?? [];
    const { fromDate, toDate } = getPeriodRange(period as string);

    const invoiceRepo = Source.getRepository(Invoice);
    const invQb = invoiceRepo
      .createQueryBuilder('i')
      .where('CAST(i.createdAt AS DATE) >= :from', { from: fromDate })
      .andWhere('CAST(i.createdAt AS DATE) <= :to', { to: toDate })
      .andWhere('i.status NOT IN (:...excl)', { excl: ['DRAFT', 'CANCELLED'] });
    applyBranchQB(invQb as never, 'i', bFilter);
    const invoices = await invQb.getMany();

    const expRepo = Source.getRepository(ExpenseEntry);
    const expQb = expRepo
      .createQueryBuilder('e')
      .where('e.date >= :from', { from: fromDate })
      .andWhere('e.date <= :to', { to: toDate })
      .andWhere('e.status IN (:...statuses)', { statuses: ['APPROVED', 'PAID'] });
    applyBranchQB(expQb as never, 'e', bFilter);
    const expEntries = await expQb.getMany();

    const branchSet = new Set([
      ...invoices.map((i) => i.branchId),
      ...expEntries.map((e) => e.branchId),
    ]);
    const rows = Array.from(branchSet)
      .map((bid) => {
        const revenue = invoices
          .filter((i) => i.branchId === bid)
          .reduce((s, i) => s + Number(i.totalAmount) - Number(i.taxAmount ?? 0), 0);
        const expenses = expEntries
          .filter((e) => e.branchId === bid)
          .reduce((s, e) => s + Number(e.amount), 0);
        return { branchId: bid, name: bid.slice(0, 8), revenue, expenses, net: revenue - expenses };
      })
      .sort((a, b) => b.revenue - a.revenue);

    res.json({ success: true, data: rows });
  } catch (err) {
    next(err);
  }
};

export const getConsolidatedPL = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { period, fromDate: fd, toDate: td } = req.query;
    const bFilter = req.branchFilter ?? [];
    const INV_URL = process.env.INVENTORY_SERVICE_URL || 'http://localhost:3003';

    let dateFrom: string, dateTo: string;
    if (fd && td) {
      dateFrom = fd as string;
      dateTo = td as string;
    } else {
      const r = getPeriodRange(period as string);
      dateFrom = r.fromDate;
      dateTo = r.toDate;
    }

    // Consolidated always reports in AED
    const pl = await computeProfitAndLoss(Source, bFilter, dateFrom, dateTo, 'AED', INV_URL);

    const margin = pl.totalRevenue > 0 ? +((pl.netProfit / pl.totalRevenue) * 100).toFixed(2) : 0;

    res.json({
      success: true,
      data: {
        fromDate: dateFrom,
        toDate: dateTo,
        totalIncome: +pl.totalRevenue.toFixed(2),
        totalRevenue: +pl.totalRevenue.toFixed(2),
        totalExpenses: +pl.totalExpenses.toFixed(2),
        netProfit: +pl.netProfit.toFixed(2),
        grossProfit: +pl.grossProfit.toFixed(2),
        margin,
        currency: 'AED',
        currencyWarnings: pl.currencyWarnings,
        dataWarnings: pl.dataWarnings,
      },
    });
  } catch (err) {
    next(err);
  }
};

export const getConsolidatedBalanceSheet = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const bFilter = req.branchFilter ?? [];
    const INV_URL = process.env.INVENTORY_SERVICE_URL || 'http://localhost:3003';

    // Consolidated always reports in AED
    const bs = await computeBalanceSheet(Source, bFilter, todayInBusinessTz(), 'AED', INV_URL);

    res.json({
      success: true,
      data: {
        assets: {
          cashAndBank: +(bs.cashInHand + bs.cashAtBank).toFixed(2),
          accountsReceivable: +bs.accountsReceivable.toFixed(2),
          sparePartsInventory: +bs.sparePartsInventory.toFixed(2),
          fixedAssets: +bs.equipmentNBV.toFixed(2),
          total: +bs.totalAssets.toFixed(2),
        },
        liabilities: {
          payables: +bs.accountsPayable.toFixed(2),
          accruedExpenses: +bs.accruedExpenses.toFixed(2),
          vatPayable: +bs.vatPayable.toFixed(2),
          total: +bs.totalLiabilities.toFixed(2),
        },
        equity: {
          ownerCapital: +bs.ownerCapital.toFixed(2),
          retainedEarnings: +bs.retainedEarnings.toFixed(2),
          total: +bs.totalEquity.toFixed(2),
        },
        totalAssets: +bs.totalAssets.toFixed(2),
        totalLiabilities: +bs.totalLiabilities.toFixed(2),
        totalEquity: +bs.totalEquity.toFixed(2),
        isBalanced: bs.isBalanced,
        currency: 'AED',
        currencyWarnings: bs.currencyWarnings,
        dataWarnings: bs.dataWarnings,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── CASH & BANK — EXTENDED CRUD ─────────────────────────────────────────────

function genRef(prefix = 'CB'): string {
  return `${prefix}-${new Date().getFullYear()}-${Date.now().toString().slice(-7)}`;
}

export const deactivateCashBankAccount = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const id = req.params.id as string;
    const repo = Source.getRepository(CashBankAccount);
    const account = await repo.findOne({ where: { id } });
    if (!account) throw new AppError('Account not found', 404);
    if (Number(account.currentBalance) !== 0) {
      throw new AppError(
        `Cannot deactivate. Please withdraw remaining balance of ${account.currency} ${Number(account.currentBalance).toFixed(2)} first.`,
        400,
      );
    }
    await repo.update(id, { isActive: false });
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
};

export const getCashBankSummary = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const repo = Source.getRepository(CashBankAccount);
    const qb = repo.createQueryBuilder('a').where('a.isActive = :active', { active: true });
    applyBranchQB(qb as never, 'a', req.branchFilter ?? []);
    const accounts = await qb.getMany();

    const totalCash = accounts
      .filter((a) => a.type === 'CASH')
      .reduce((s, a) => s + Number(a.currentBalance), 0);
    const totalBank = accounts
      .filter((a) => a.type === 'BANK')
      .reduce((s, a) => s + Number(a.currentBalance), 0);

    const byCurrency: Record<string, number> = {};
    for (const a of accounts) {
      byCurrency[a.currency] = (byCurrency[a.currency] ?? 0) + Number(a.currentBalance);
    }

    const byBranch: Record<string, number> = {};
    for (const a of accounts) {
      byBranch[a.branchId] = (byBranch[a.branchId] ?? 0) + Number(a.currentBalance);
    }

    res.json({
      success: true,
      data: {
        totalCash,
        totalBank,
        totalCombined: totalCash + totalBank,
        accountCount: accounts.length,
        byCurrency,
        byBranch,
      },
    });
  } catch (err) {
    next(err);
  }
};

export const depositToCashBank = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const { date, amount, source, referenceNo, description, notes, linkedCashAccountId } = req.body;
    const userId = req.user?.userId ?? SYSTEM_UUID;

    if (!amount || Number(amount) <= 0) throw new AppError('Amount must be positive', 400);

    await Source.transaction(async (em) => {
      const accountRepo = em.getRepository(CashBankAccount);
      const entryRepo = em.getRepository(CashbookEntry);

      const account = await accountRepo.findOne({ where: { id } });
      if (!account) throw new AppError('Account not found', 404);

      const ref = referenceNo || genRef('DEP');
      await entryRepo.save(
        entryRepo.create({
          referenceNo: ref,
          date: date || todayInBusinessTz(),
          accountId: id,
          entryType: 'RECEIPT',
          amount: Number(amount),
          category: source || 'DEPOSIT',
          description: description || 'Deposit',
          notes,
          createdBy: userId,
          branchId: account.branchId,
        }) as unknown as CashbookEntry,
      );

      account.currentBalance = Number(account.currentBalance) + Number(amount);
      await accountRepo.save(account);

      if (linkedCashAccountId) {
        const linkedId = linkedCashAccountId as string;
        const cashAcc = await accountRepo.findOne({ where: { id: linkedId } });
        if (cashAcc) {
          const newBalance = Number(cashAcc.currentBalance) - Number(amount);
          if (newBalance < 0)
            throw new AppError(
              `Insufficient cash in "${cashAcc.name}" (available: ${cashAcc.currency} ${Number(cashAcc.currentBalance).toFixed(2)}). ` +
                `Either add cash to that account first, or leave the "From Cash Account" field empty to record the bank deposit without a cash deduction.`,
              400,
            );
          await entryRepo.save(
            entryRepo.create({
              referenceNo: genRef('PAY'),
              date: date || todayInBusinessTz(),
              accountId: linkedId,
              entryType: 'PAYMENT',
              amount: Number(amount),
              category: 'BANK_DEPOSIT',
              description: `Transfer to bank: ${account.name}`,
              notes,
              createdBy: userId,
              branchId: cashAcc.branchId,
            }) as unknown as CashbookEntry,
          );
          cashAcc.currentBalance = newBalance;
          await accountRepo.save(cashAcc);
        }
      }
    });

    const updated = await Source.getRepository(CashBankAccount).findOne({ where: { id } });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
};

export const withdrawFromCashBank = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const {
      date,
      amount,
      purpose,
      referenceNo,
      chequeNo,
      description,
      notes,
      linkedCashAccountId,
    } = req.body;
    const userId = req.user?.userId ?? SYSTEM_UUID;

    if (!amount || Number(amount) <= 0) throw new AppError('Amount must be positive', 400);

    await Source.transaction(async (em) => {
      const accountRepo = em.getRepository(CashBankAccount);
      const entryRepo = em.getRepository(CashbookEntry);

      const account = await accountRepo.findOne({ where: { id } });
      if (!account) throw new AppError('Account not found', 404);

      if (Number(account.currentBalance) < Number(amount)) {
        throw new AppError(
          `Insufficient balance. Available: ${account.currency} ${Number(account.currentBalance).toFixed(2)}`,
          400,
        );
      }

      const ref = referenceNo || genRef('WDR');
      await entryRepo.save(
        entryRepo.create({
          referenceNo: ref,
          date: date || todayInBusinessTz(),
          accountId: id,
          entryType: 'PAYMENT',
          amount: Number(amount),
          category: purpose || 'WITHDRAWAL',
          description: description || 'Withdrawal',
          notes,
          chequeNo,
          createdBy: userId,
          branchId: account.branchId,
        }) as unknown as CashbookEntry,
      );

      account.currentBalance = Number(account.currentBalance) - Number(amount);
      await accountRepo.save(account);

      if (linkedCashAccountId) {
        const linkedId = linkedCashAccountId as string;
        const cashAcc = await accountRepo.findOne({ where: { id: linkedId } });
        if (cashAcc) {
          await entryRepo.save(
            entryRepo.create({
              referenceNo: genRef('REC'),
              date: date || todayInBusinessTz(),
              accountId: linkedId,
              entryType: 'RECEIPT',
              amount: Number(amount),
              category: 'CASH_WITHDRAWAL',
              description: `Cash from bank: ${account.name}`,
              notes,
              createdBy: userId,
              branchId: cashAcc.branchId,
            }) as unknown as CashbookEntry,
          );
          cashAcc.currentBalance = Number(cashAcc.currentBalance) + Number(amount);
          await accountRepo.save(cashAcc);
        }
      }
    });

    const updated = await Source.getRepository(CashBankAccount).findOne({ where: { id } });
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
};

export const transferBetweenAccounts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const {
      fromAccountId,
      toAccountId,
      amount,
      date,
      referenceNo,
      description,
      notes,
      exchangeRate,
    } = req.body;
    const userId = req.user?.userId ?? SYSTEM_UUID;

    if (!fromAccountId || !toAccountId)
      throw new AppError('Both from and to account are required', 400);
    if (fromAccountId === toAccountId)
      throw new AppError('From and To accounts must be different', 400);
    if (!amount || Number(amount) <= 0) throw new AppError('Amount must be positive', 400);

    await Source.transaction(async (em) => {
      const accountRepo = em.getRepository(CashBankAccount);
      const entryRepo = em.getRepository(CashbookEntry);

      const fromAcc = await accountRepo.findOne({ where: { id: fromAccountId } });
      const toAcc = await accountRepo.findOne({ where: { id: toAccountId } });
      if (!fromAcc) throw new AppError('Source account not found', 404);
      if (!toAcc) throw new AppError('Destination account not found', 404);

      if (Number(fromAcc.currentBalance) < Number(amount)) {
        throw new AppError(
          `Insufficient balance in source account. Available: ${fromAcc.currency} ${Number(fromAcc.currentBalance).toFixed(2)}`,
          400,
        );
      }

      const ref = referenceNo || genRef('TRF');
      const transferDate = date || todayInBusinessTz();
      const desc = description || `Transfer to ${toAcc.name}`;

      await entryRepo.save(
        entryRepo.create({
          referenceNo: ref,
          date: transferDate,
          accountId: fromAccountId as string,
          entryType: 'PAYMENT',
          amount: Number(amount),
          category: 'TRANSFER',
          description: desc,
          notes,
          createdBy: userId,
          branchId: fromAcc.branchId,
        }) as unknown as CashbookEntry,
      );

      const receiveAmt = exchangeRate ? Number(amount) * Number(exchangeRate) : Number(amount);
      await entryRepo.save(
        entryRepo.create({
          referenceNo: `${ref}-R`,
          date: transferDate,
          accountId: toAccountId as string,
          entryType: 'RECEIPT',
          amount: receiveAmt,
          category: 'TRANSFER',
          description: `Transfer from ${fromAcc.name}`,
          notes,
          createdBy: userId,
          branchId: toAcc.branchId,
        }) as unknown as CashbookEntry,
      );

      fromAcc.currentBalance = Number(fromAcc.currentBalance) - Number(amount);
      toAcc.currentBalance = Number(toAcc.currentBalance) + receiveAmt;
      await accountRepo.save(fromAcc);
      await accountRepo.save(toAcc);
    });

    const [from, to] = await Promise.all([
      Source.getRepository(CashBankAccount).findOne({ where: { id: fromAccountId } }),
      Source.getRepository(CashBankAccount).findOne({ where: { id: toAccountId } }),
    ]);

    res.json({ success: true, data: { from, to } });
  } catch (err) {
    next(err);
  }
};

export const getCashBankTransactions = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const { fromDate, toDate, entryType, page = '1', limit = '50' } = req.query;

    const accountRepo = Source.getRepository(CashBankAccount);
    const entryRepo = Source.getRepository(CashbookEntry);

    const account = await accountRepo.findOne({ where: { id } });
    if (!account) throw new AppError('Account not found', 404);
    const bf = req.branchFilter ?? [];
    if (bf.length > 0 && !bf.includes(account.branchId))
      throw new AppError('Account not found', 404);

    // Get ALL entries sorted by date ASC to compute running balance
    const allQb = entryRepo
      .createQueryBuilder('e')
      .where('e.accountId = :id', { id })
      .orderBy('e.date', 'ASC')
      .addOrderBy('e.createdAt', 'ASC');
    const allEntries = await allQb.getMany();

    // Compute running balance from opening
    let running = Number(account.openingBalance);
    const withBalance = allEntries.map((e) => {
      const delta = e.entryType === 'RECEIPT' ? Number(e.amount) : -Number(e.amount);
      running += delta;
      return { ...e, runningBalance: running };
    });

    // Filter and paginate
    let filtered = withBalance;
    if (fromDate) filtered = filtered.filter((e) => String(e.date) >= String(fromDate));
    if (toDate) filtered = filtered.filter((e) => String(e.date) <= String(toDate));
    if (entryType) filtered = filtered.filter((e) => e.entryType === entryType);

    const total = filtered.length;
    const pageNum = parseInt(String(page), 10);
    const limitNum = parseInt(String(limit), 10);
    const paginated = filtered.slice((pageNum - 1) * limitNum, pageNum * limitNum);

    res.json({
      success: true,
      data: {
        account,
        entries: paginated,
        total,
        page: pageNum,
        limit: limitNum,
        pages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    next(err);
  }
};

export const reconcileAccount = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const { reconciliationDate, statementDate, statementBalance, notes } = req.body;
    const userId = req.user?.userId ?? SYSTEM_UUID;

    const account = await Source.getRepository(CashBankAccount).findOne({ where: { id } });
    if (!account) throw new AppError('Account not found', 404);
    const bf = req.branchFilter ?? [];
    if (bf.length > 0 && !bf.includes(account.branchId))
      throw new AppError('Account not found', 404);

    const bookBalance = Number(account.currentBalance);
    const stmtBal = Number(statementBalance);
    const difference = bookBalance - stmtBal; // signed: positive = book > statement
    const isBalanced = Math.abs(difference) < 0.01;

    const repo = Source.getRepository(AccountReconciliation);
    const rec = repo.create({
      accountId: id,
      reconciliationDate,
      statementDate,
      bookBalance,
      statementBalance: stmtBal,
      difference,
      isBalanced,
      notes,
      createdBy: userId,
    }) as unknown as AccountReconciliation;
    const saved = await repo.save(rec);

    res.status(201).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const getReconciliations = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const repo = Source.getRepository(AccountReconciliation);
    const recs = await repo.find({
      where: { accountId: id },
      order: { createdAt: 'DESC' },
    });
    res.json({ success: true, data: recs });
  } catch (err) {
    next(err);
  }
};

// ─── CHART OF ACCOUNTS ────────────────────────────────────────────────────────

function makeAccountBalance(
  code: string,
  name: string,
  balance: number,
  currency = 'AED',
): { code: string; name: string; balance: number; currency: string; lastUpdated: string } {
  return {
    code,
    name,
    balance: +Number(balance).toFixed(2),
    currency,
    lastUpdated: new Date().toISOString(),
  };
}

export const getChartOfAccounts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const branchF = req.branchFilter ?? [];
    const today = todayInBusinessTz();
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const rawFrom = req.query.periodFrom as string | undefined;
    const rawTo = req.query.periodTo as string | undefined;
    const periodFrom =
      rawFrom && dateRe.test(rawFrom) ? rawFrom : `${nowInBusinessTz().year}-01-01`;
    const periodTo = rawTo && dateRe.test(rawTo) ? rawTo : today;
    const INV_URL = process.env.INVENTORY_SERVICE_URL || 'http://localhost:3003';

    let currency = 'AED';
    if (branchF.length === 1) {
      const { getBranchCurrencyInfo } = await import('../services/billingHelpers');
      const info = await getBranchCurrencyInfo(branchF[0]);
      currency = info?.currencyCode ?? 'AED';
    }

    // Override with dominant invoice currency for the period so that missing FX rates
    // don't silently zero out all revenue (mirrors logic in getProfitLoss).
    const uuidReCoA = /^[0-9a-f-]{36}$/i;
    const safeBranchesCoA = branchF.filter((b) => uuidReCoA.test(b));
    const bSqlCoA =
      safeBranchesCoA.length === 1
        ? `AND "branchId" = '${safeBranchesCoA[0]}'`
        : safeBranchesCoA.length > 1
          ? `AND "branchId" IN (${safeBranchesCoA.map((b) => `'${b}'`).join(',')})`
          : '';
    const dominantCcyRow = await Source.query<{ currency_code: string; cnt: string }[]>(`
      SELECT COALESCE("currency_code", 'AED') AS currency_code, COUNT(*) AS cnt
      FROM invoices
      WHERE "deletedAt" IS NULL
        AND status NOT IN ('DRAFT','CANCELLED','EXPIRED','RETAKEN','SUPERSEDED')
        AND (type = 'FINAL' OR (type = 'PROFORMA' AND status IN ('ACTIVE_CONTRACT','INVOICED','PAID')))
        AND ${bizDateSql('"createdAt"')} BETWEEN '${periodFrom}' AND '${periodTo}'
        ${bSqlCoA}
      GROUP BY "currency_code"
      ORDER BY cnt DESC
      LIMIT 1
    `);
    if (dominantCcyRow[0]?.currency_code) {
      currency = dominantCcyRow[0].currency_code;
    }

    const [pl, bs] = await Promise.all([
      computeProfitAndLoss(Source, branchF, periodFrom, periodTo, currency, INV_URL),
      computeBalanceSheet(Source, branchF, today, currency, INV_URL),
    ]);

    const {
      cashInHand,
      cashAtBank,
      accountsReceivable,
      securityDepositsReceivable,
      prepaidExpenses,
      sparePartsInventory,
      productInventory,
      inventoryUnavailable,
      equipmentGrossCost,
      accumulatedDepreciation,
      equipmentNBV,
      accountsPayable,
      accruedExpenses,
      vatPayable,
      securityDepositsReceived,
      deferredRevenueMemo,
      salaryPayable,
      ownerCapital,
      retainedEarnings,
      reserves,
      withdrawals,
      dividends,
      customAssets,
      customLiabilities,
      customEquity,
      totalCurrentAssets,
      totalNonCurrentAssets,
      totalAssets,
      totalCurrentLiabilities,
      totalLiabilities,
      totalEquity,
      totalLiabilitiesAndEquity,
      isBalanced,
      difference,
      currencyWarnings: bsCurrencyWarnings,
      dataWarnings: bsDataWarnings,
    } = bs;

    const {
      rentalRevenue,
      leaseRevenue,
      salesRevenue,
      serviceRevenue,
      amcSmaRevenue,
      usageRevenue,
      sparePartSalesRevenue,
      accessoriesRevenue,
      costOfParts,
      labourCost,
      depreciationExpense,
      vendorPurchases,
      shippingHandling,
      salaryExpense,
      travelExpense,
      rentExpense,
      utilitiesExpense,
      marketingExpense,
      maintenanceExpense,
      insuranceExpense,
      importLabourCost,
      customsDuty,
      cardProcessingFees,
      otherIncome,
      otherExpenses,
      customIncome,
      customExpenses,
      totalRevenue: totalIncome,
      totalExpenses,
      grossProfit,
      netProfit,
      currencyWarnings: plCurrencyWarnings,
      dataWarnings: plDataWarnings,
    } = pl;

    // Custom (non-system) accounts, shaped for display. parentAccountId (a real
    // chart_of_accounts id — null for Main Accounts) lets the frontend nest a
    // sub-account under its parent the same way it nests 1001-01 under 1001.
    const shapeCustom = (accounts: typeof customAssets) =>
      accounts.map((a) => ({
        ...makeAccountBalance(a.accountNumber, a.accountName, a.amount, currency),
        id: a.id,
        parentAccountId: a.parentAccountId,
        sourceType: a.sourceType,
        category: a.category,
        accountGroup: a.accountGroup,
        isActive: a.isActive,
      }));

    const allWarnings = [
      ...bsCurrencyWarnings,
      ...bsDataWarnings,
      ...plCurrencyWarnings,
      ...plDataWarnings,
    ];
    if (inventoryUnavailable) {
      allWarnings.push(
        'Spare parts inventory value unavailable — Inventory service did not respond',
      );
    }

    res.json({
      success: true,
      data: {
        asOfDate: today,
        periodFrom,
        periodTo,
        branchIds: branchF,
        currency,
        warnings: allWarnings,

        assets: {
          currentAssets: {
            cashInHand: makeAccountBalance('1001', 'Cash in Hand', cashInHand, currency),
            cashAtBank: makeAccountBalance('1002', 'Cash at Bank', cashAtBank, currency),
            accountsReceivable: makeAccountBalance(
              '1003',
              'Accounts Receivable',
              accountsReceivable,
              currency,
            ),
            securityDepositsReceivable: makeAccountBalance(
              '1004',
              'Security Deposits Receivable',
              securityDepositsReceivable,
              currency,
            ),
            prepaidExpenses: makeAccountBalance(
              '1005',
              'Prepaid Expenses',
              prepaidExpenses,
              currency,
            ),
            sparePartsInventory: makeAccountBalance(
              '1006',
              'Spare Parts Inventory',
              sparePartsInventory,
              currency,
            ),
            productInventory: makeAccountBalance(
              '1009',
              'Product Inventory',
              productInventory,
              currency,
            ),
            custom: shapeCustom(customAssets.filter((a) => a.accountGroup === 'CURRENT_ASSET')),
            totalCurrentAssets: +totalCurrentAssets.toFixed(2),
          },
          nonCurrentAssets: {
            equipmentGrossCost: makeAccountBalance(
              '1007',
              'Equipment Gross Cost',
              equipmentGrossCost,
              currency,
            ),
            accumulatedDepreciation: makeAccountBalance(
              '1008',
              'Accumulated Depreciation',
              accumulatedDepreciation,
              currency,
            ),
            equipmentNBV: +equipmentNBV.toFixed(2),
            custom: shapeCustom(customAssets.filter((a) => a.accountGroup === 'NON_CURRENT_ASSET')),
            totalNonCurrentAssets: +totalNonCurrentAssets.toFixed(2),
          },
          totalAssets: +totalAssets.toFixed(2),
        },

        liabilities: {
          currentLiabilities: {
            accountsPayable: makeAccountBalance(
              '2001',
              'Accounts Payable',
              accountsPayable,
              currency,
            ),
            accruedExpenses: makeAccountBalance(
              '2002',
              'Accrued Expenses',
              accruedExpenses,
              currency,
            ),
            vatPayable: makeAccountBalance('2003', 'VAT Payable', vatPayable, currency),
            securityDepositsReceived: makeAccountBalance(
              '2004',
              'Security Deposits Received',
              securityDepositsReceived,
              currency,
            ),
            deferredRevenue: {
              ...makeAccountBalance(
                '2005',
                'Deferred Revenue (Memo)',
                deferredRevenueMemo,
                currency,
              ),
              isMemo: true,
              memoNote:
                'Unearned advance on active Rent/Lease contracts — informational only, excluded from Total Liabilities since the advance is already recognized as revenue at signing.',
            },
            salaryPayable: makeAccountBalance('2006', 'Salary Payable', salaryPayable, currency),
            custom: shapeCustom(
              customLiabilities.filter((a) => a.accountGroup === 'CURRENT_LIABILITY'),
            ),
            totalCurrentLiabilities: +totalCurrentLiabilities.toFixed(2),
          },
          nonCurrentLiabilities: {
            custom: shapeCustom(
              customLiabilities.filter((a) => a.accountGroup === 'NON_CURRENT_LIABILITY'),
            ),
            totalNonCurrentLiabilities: 0,
          },
          totalLiabilities: +totalLiabilities.toFixed(2),
        },

        equity: {
          ownerCapital: makeAccountBalance('3001', "Owner's Capital", ownerCapital, currency),
          retainedEarnings: makeAccountBalance(
            '3002',
            'Retained Earnings',
            retainedEarnings,
            currency,
          ),
          reserves: makeAccountBalance('3003', 'Reserves', reserves, currency),
          lessWithdrawals: makeAccountBalance('3004', 'Less: Withdrawals', withdrawals, currency),
          lessDividends: makeAccountBalance('3005', 'Less: Dividends', dividends, currency),
          custom: shapeCustom(customEquity),
          totalEquity: +totalEquity.toFixed(2),
        },

        income: {
          rentalRevenue: makeAccountBalance('4001', 'Rental Revenue', rentalRevenue, currency),
          leaseRevenue: makeAccountBalance('4002', 'Lease Revenue', leaseRevenue, currency),
          salesRevenue: makeAccountBalance('4003', 'Sales Revenue', salesRevenue, currency),
          serviceRevenue: makeAccountBalance('4004', 'Service Revenue', serviceRevenue, currency),
          usageRevenue: makeAccountBalance('4005', 'Usage / Copy Revenue', usageRevenue, currency),
          amcSmaRevenue: makeAccountBalance('4006', 'AMC / SMA Revenue', amcSmaRevenue, currency),
          sparePartSales: makeAccountBalance(
            '4007',
            'Spare Part Sales',
            sparePartSalesRevenue,
            currency,
          ),
          otherIncome: makeAccountBalance('4008', 'Other Income', otherIncome, currency),
          accessoriesRevenue: makeAccountBalance(
            '4009',
            'Accessories Sales Revenue',
            accessoriesRevenue,
            currency,
          ),
          custom: shapeCustom(customIncome),
          totalIncome: +totalIncome.toFixed(2),
        },

        expenses: {
          costOfParts: makeAccountBalance('5001', 'Cost of Parts', costOfParts, currency),
          labourCost: makeAccountBalance('5002', 'Labour Cost', labourCost, currency),
          depreciation: makeAccountBalance(
            '5003',
            'Depreciation Expense',
            depreciationExpense,
            currency,
          ),
          vendorPurchases: makeAccountBalance(
            '5004',
            'Vendor Purchases',
            vendorPurchases,
            currency,
          ),
          shippingHandling: makeAccountBalance(
            '5005',
            'Shipping & Handling',
            shippingHandling,
            currency,
          ),
          salaryExpense: makeAccountBalance('5006', 'Salary Expense', salaryExpense, currency),
          travelExpense: makeAccountBalance('5007', 'Travel Expense', travelExpense, currency),
          rentExpense: makeAccountBalance('5008', 'Rent Expense', rentExpense, currency),
          utilitiesExpense: makeAccountBalance(
            '5009',
            'Utilities Expense',
            utilitiesExpense,
            currency,
          ),
          marketingExpense: makeAccountBalance(
            '5010',
            'Marketing Expense',
            marketingExpense,
            currency,
          ),
          maintenanceExpense: makeAccountBalance(
            '5011',
            'Maintenance Expense',
            maintenanceExpense,
            currency,
          ),
          insuranceExpense: makeAccountBalance(
            '5012',
            'Insurance Expense',
            insuranceExpense,
            currency,
          ),
          otherExpenses: makeAccountBalance('5013', 'Other Expenses', otherExpenses, currency),
          importLabourCost: makeAccountBalance(
            '5014',
            'Import / Purchase Labour Cost',
            importLabourCost,
            currency,
          ),
          customsDuty: makeAccountBalance('5015', 'Customs Duty', customsDuty, currency),
          cardProcessingFees: makeAccountBalance(
            '5016',
            'Card Processing Fees',
            cardProcessingFees,
            currency,
          ),
          custom: shapeCustom(customExpenses),
          totalExpenses: +totalExpenses.toFixed(2),
        },

        summary: {
          grossProfit: +grossProfit.toFixed(2),
          netProfit: +netProfit.toFixed(2),
          accountingEquation: {
            totalAssets: +totalAssets.toFixed(2),
            totalLiabilitiesPlusEquity: +totalLiabilitiesAndEquity.toFixed(2),
            isBalanced,
            difference: +difference.toFixed(2),
          },
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── VAT REMITTANCES ──────────────────────────────────────────────────────────

export const getVatRemittances = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const branchF = req.branchFilter ?? [];
    const repo = Source.getRepository(VatRemittance);
    const qb = repo.createQueryBuilder('v').orderBy('v.remittedDate', 'DESC');
    if (branchF.length > 0) {
      if (branchF.length === 1) qb.where('v.branchId = :bid', { bid: branchF[0] });
      else qb.where('v.branchId IN (:...bids)', { bids: branchF });
    }
    const data = await qb.getMany();
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

export const createVatRemittance = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const branchId = req.user?.branchId;
    if (!branchId) throw new AppError('Branch ID required', 400);
    const { periodFrom, periodTo, amountRemitted, remittedDate, referenceNo, notes } = req.body;
    if (!periodFrom || !periodTo || !amountRemitted || !remittedDate) {
      throw new AppError('periodFrom, periodTo, amountRemitted, remittedDate are required', 400);
    }
    const repo = Source.getRepository(VatRemittance);
    const entry = repo.create({
      branchId,
      periodFrom: new Date(periodFrom),
      periodTo: new Date(periodTo),
      amountRemitted: Number(amountRemitted),
      remittedDate: new Date(remittedDate),
      referenceNo,
      notes,
      createdBy: req.user!.userId,
    });
    const saved = await repo.save(entry);
    res.status(201).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

export const deleteVatRemittance = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const branchF = req.branchFilter ?? [];
    const repo = Source.getRepository(VatRemittance);
    const entry = await repo.findOne({ where: { id } });
    if (!entry) throw new AppError('VAT remittance not found', 404);
    if (branchF.length > 0 && !branchF.includes(entry.branchId)) {
      throw new AppError('Not authorized for this branch', 403);
    }
    await repo.remove(entry);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
};

// ─── OUTPUT TAX REPORT ────────────────────────────────────────────────────────

// REFUNDED is included so a later refund never rewrites what a historical (potentially
// already-filed) period's report shows — the original sale's VAT stays exactly as it was
// in the period it was invoiced. The refund itself shows as a separate, negative reversal
// row (sourced from credit notes below) dated in the period the refund actually happened,
// which may be a different period entirely.
// SENT is included because it's the permanent status of an unpaid or partially-paid
// Direct Sale (createDirectSale never transitions status to INVOICED) — a Direct Sale's
// output VAT is due once the sale is made, same as an INVOICED one, and omitting SENT
// meant every such sale's VAT was invisible to this report and to VAT Payable.
const OUTPUT_TAX_STATUSES = ['SENT', 'INVOICED', 'PAID', 'ACTIVE_CONTRACT', 'REFUNDED'];

export const getOutputTax = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const {
      dateFrom,
      dateTo,
      country,
      stateProvince,
      city,
      page = '1',
      limit = '50',
    } = req.query as Record<string, string>;
    const branchFilter: string[] = req.branchFilter ?? [];

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));

    const qb = Source.getRepository(Invoice)
      .createQueryBuilder('i')
      .where('i.status IN (:...statuses)', { statuses: OUTPUT_TAX_STATUSES })
      .andWhere('i.isTemplate = false')
      .andWhere('i.isOpeningEntry = false')
      .andWhere('i.deletedAt IS NULL');

    if (branchFilter.length === 1) {
      qb.andWhere('i.branchId = :bf', { bf: branchFilter[0] });
    } else if (branchFilter.length > 1) {
      qb.andWhere('i.branchId IN (:...bf)', { bf: branchFilter });
    }

    if (dateFrom) qb.andWhere('i.createdAt >= :dateFrom', { dateFrom });
    if (dateTo) {
      const end = new Date(dateTo);
      end.setHours(23, 59, 59, 999);
      qb.andWhere('i.createdAt <= :dateTo', { dateTo: end });
    }
    if (country) qb.andWhere('i.customerCountry = :country', { country });
    if (stateProvince) qb.andWhere('i.customerStateProvince = :stateProvince', { stateProvince });
    if (city) qb.andWhere('i.customerCity = :city', { city });

    const [total, invoices] = await Promise.all([
      qb.getCount(),
      qb
        .orderBy('i.createdAt', 'DESC')
        .skip((pageNum - 1) * limitNum)
        .take(limitNum)
        .getMany(),
    ]);

    const rows = invoices.map((inv) => ({
      invoiceNumber: inv.invoiceNumber,
      invoiceDate: inv.effectiveFrom ?? inv.createdAt,
      branchId: inv.branchId,
      customerId: inv.customerId,
      customerName: inv.customerName ?? null,
      customerVatNumber: inv.customerVatNumber ?? null,
      customerCountry: inv.customerCountry ?? null,
      customerStateProvince: inv.customerStateProvince ?? null,
      customerCity: inv.customerCity ?? null,
      // inv.totalAmount is already tax-inclusive (grossAmount + taxAmount) — the
      // taxable base is totalAmount minus the tax on it, and totalInvoice is just
      // totalAmount itself. Previously this used totalAmount as-is for the base and
      // added taxAmount again on top for the total, double-counting VAT in both
      // displayed figures even though outputVat (the actual liability) was correct.
      taxableAmount: Number(inv.totalAmount ?? 0) - Number(inv.taxAmount ?? 0),
      taxPercent: inv.taxPercent,
      taxName: inv.taxName,
      outputVat: Number(inv.taxAmount ?? 0),
      totalInvoice: Number(inv.totalAmount ?? 0),
      currencyCode: inv.currencyCode,
      status: inv.status,
      isReversal: false,
      // A distinct reportable VAT category in most real VAT regimes. Sourced
      // from the invoice's own permanent snapshot, not a live customer lookup,
      // so this can't retroactively change if the customer's VAT status is
      // edited later.
      isExempt: inv.customerVatStatus === 'EXEMPT',
    }));

    // Credit note reversals — a DIRECT_REFUND on a taxable sale must reduce Output VAT in
    // the period the REFUND happened, not silently rewrite the period the original sale
    // was invoiced in (which the REFUNDED status above deliberately no longer excludes).
    // Dated by updatedAt: the only timestamp available for when approve() flipped the
    // credit note to COMPLETED, since there's no dedicated completedAt/approvedAt column.
    //
    // CREDIT_EXCHANGE rows are included alongside them because an exchange changes the
    // taxable consideration: trading up is extra supply that owes VAT, trading down
    // relieves it. VAT Payable now accounts for that, so this report has to show the same
    // movement or the headline and the report it drills into would disagree.
    const cnQb = Source.getRepository(CreditNote)
      .createQueryBuilder('cn')
      .leftJoin(Invoice, 'inv', 'inv.id = cn.invoiceId')
      .where(
        `((cn.type = 'DIRECT_REFUND' AND cn.status = 'COMPLETED' AND cn.taxAmount > 0)
          OR (cn.type = 'CREDIT_EXCHANGE' AND cn.status = 'PRODUCT_REPLACED'))`,
      )
      .select([
        'cn.creditNoteNo AS "creditNoteNo"',
        'cn.type AS "creditNoteType"',
        'cn.updatedAt AS "reversalDate"',
        'cn.branchId AS "branchId"',
        'cn.customerId AS "customerId"',
        'cn.customerName AS "customerName"',
        'cn.productAmount AS "productAmount"',
        'cn.replacementAmount AS "replacementAmount"',
        'cn.replacementDiscount AS "replacementDiscount"',
        'cn.taxPercent AS "taxPercent"',
        'cn.taxName AS "taxName"',
        'cn.taxAmount AS "taxAmount"',
        'inv."currency_code" AS "currencyCode"',
        'inv."customer_vat_number" AS "customerVatNumber"',
        'inv."customer_country" AS "customerCountry"',
        'inv."customer_state_province" AS "customerStateProvince"',
        'inv."customer_city" AS "customerCity"',
        'inv."customer_vat_status" AS "customerVatStatus"',
      ]);

    if (branchFilter.length === 1) {
      cnQb.andWhere('cn.branchId = :bf', { bf: branchFilter[0] });
    } else if (branchFilter.length > 1) {
      cnQb.andWhere('cn.branchId IN (:...bf)', { bf: branchFilter });
    }
    if (dateFrom) cnQb.andWhere('cn.updatedAt >= :dateFrom', { dateFrom });
    if (dateTo) {
      const end = new Date(dateTo);
      end.setHours(23, 59, 59, 999);
      cnQb.andWhere('cn.updatedAt <= :dateTo', { dateTo: end });
    }
    if (country) cnQb.andWhere('inv."customer_country" = :country', { country });
    if (stateProvince)
      cnQb.andWhere('inv."customer_state_province" = :stateProvince', { stateProvince });
    if (city) cnQb.andWhere('inv."customer_city" = :city', { city });

    const reversalsRaw = await cnQb.getRawMany<{
      creditNoteNo: string;
      creditNoteType: string;
      reversalDate: Date;
      branchId: string;
      customerId: string;
      customerName: string | null;
      productAmount: string;
      replacementAmount: string | null;
      replacementDiscount: string | null;
      taxPercent: string | null;
      taxName: string | null;
      taxAmount: string;
      currencyCode: string | null;
      customerVatNumber: string | null;
      customerCountry: string | null;
      customerStateProvince: string | null;
      customerCity: string | null;
      customerVatStatus: string | null;
    }>();

    const reversalRows = reversalsRaw
      .map((r) => {
        const isExchange = r.creditNoteType === 'CREDIT_EXCHANGE';
        // A refund reverses the whole line. An exchange adjusts only the difference —
        // net of the discount, because VAT is due on what the customer is actually
        // charged. Signed, so a downgrade reduces output VAT instead of adding to it.
        const taxableAmount = isExchange
          ? Number(r.replacementAmount ?? 0) -
            Number(r.productAmount ?? 0) -
            Number(r.replacementDiscount ?? 0)
          : -Number(r.productAmount ?? 0);
        const pct = r.taxPercent != null ? Number(r.taxPercent) : null;
        const outputVat = isExchange
          ? taxableAmount * ((pct ?? 0) / 100)
          : -Number(r.taxAmount ?? 0);
        return {
          invoiceNumber: `${isExchange ? 'Exchange' : 'Reversal'} — ${r.creditNoteNo}`,
          invoiceDate: r.reversalDate,
          branchId: r.branchId,
          customerId: r.customerId,
          customerName: r.customerName,
          customerVatNumber: r.customerVatNumber,
          customerCountry: r.customerCountry,
          customerStateProvince: r.customerStateProvince,
          customerCity: r.customerCity,
          taxableAmount,
          taxPercent: pct,
          taxName: r.taxName,
          outputVat,
          isExempt: r.customerVatStatus === 'EXEMPT',
          totalInvoice: taxableAmount + outputVat,
          currencyCode: r.currencyCode,
          status: isExchange ? 'CREDIT_NOTE_EXCHANGE' : 'CREDIT_NOTE_REVERSAL',
          isReversal: true,
        };
      })
      // An even exchange moves no consideration and owes no tax — showing a 0.00 row
      // would just be noise in the return.
      .filter((r) => Math.abs(r.taxableAmount) > 0.005 || Math.abs(r.outputVat) > 0.005);

    // Reversal rows aren't paginated by the invoice query above (their volume is small
    // relative to invoices), so they're only attached to page 1 — otherwise they'd
    // duplicate on every page.
    const rowsWithReversals = pageNum === 1 ? [...rows, ...reversalRows] : rows;

    // Enrich rows where customer snapshot is missing by fetching from CRM service
    const CRM_URL = process.env.CRM_SERVICE_URL ?? 'http://localhost:3005';
    const missingIds = [
      ...new Set(
        rowsWithReversals
          .filter((r) => r.customerId && (!r.customerName || !r.customerCountry))
          .map((r) => r.customerId as string),
      ),
    ];
    const customerCache: Record<
      string,
      {
        name: string | null;
        vatNumber: string | null;
        country: string | null;
        stateProvince: string | null;
        city: string | null;
      }
    > = {};
    if (missingIds.length > 0) {
      await Promise.allSettled(
        missingIds.map(async (id) => {
          const resp = await internalFetchJSON<{
            data: {
              name: string;
              vatNumber?: string | null;
              country?: string | null;
              stateProvince?: string | null;
              city?: string | null;
            };
          }>(`${CRM_URL}/customers/${id}`);
          if (resp?.data) {
            customerCache[id] = {
              name: resp.data.name ?? null,
              vatNumber: resp.data.vatNumber ?? null,
              country: resp.data.country ?? null,
              stateProvince: resp.data.stateProvince ?? null,
              city: resp.data.city ?? null,
            };
          }
        }),
      );
    }
    const enrichedRows = rowsWithReversals.map((r) => {
      const c = r.customerId ? customerCache[r.customerId] : undefined;
      if (!c) return r;
      return {
        ...r,
        customerName: r.customerName ?? c.name,
        customerVatNumber: r.customerVatNumber ?? c.vatNumber,
        customerCountry: r.customerCountry ?? c.country,
        customerStateProvince: r.customerStateProvince ?? c.stateProvince,
        customerCity: r.customerCity ?? c.city,
      };
    });

    // Country / state breakdown aggregate (full result set, not paginated)
    const bfParams: (string | string[] | Date | string[])[] = [];
    let pi = 1;
    const bfClause =
      branchFilter.length === 1
        ? `AND "branchId" = $${pi++}` + (bfParams.push(branchFilter[0]) && '')
        : branchFilter.length > 1
          ? `AND "branchId" = ANY($${pi++}::text[])` + (bfParams.push(branchFilter) && '')
          : '';
    const dfClause = dateFrom
      ? `AND "createdAt" >= $${pi++}` + (bfParams.push(dateFrom) && '')
      : '';
    const dtClause = dateTo
      ? (() => {
          const end = new Date(dateTo);
          end.setHours(23, 59, 59, 999);
          const clause = `AND "createdAt" <= $${pi++}`;
          bfParams.push(end as unknown as string);
          return clause;
        })()
      : '';
    const cClause = country
      ? `AND "customer_country" = $${pi++}` + (bfParams.push(country) && '')
      : '';
    const spClause = stateProvince
      ? `AND "customer_state_province" = $${pi++}` + (bfParams.push(stateProvince) && '')
      : '';
    const cityClause = city ? `AND "customer_city" = $${pi++}` + (bfParams.push(city) && '') : '';

    const breakdownRaw = await Source.query<
      {
        country: string;
        state: string;
        city: string;
        invoice_count: string;
        taxable_amount: string;
        output_vat: string;
      }[]
    >(
      `
      SELECT
        COALESCE("customer_country", 'Unknown') AS country,
        COALESCE("customer_state_province", 'Unknown') AS state,
        COALESCE("customer_city", '') AS city,
        COUNT(*) AS invoice_count,
        COALESCE(SUM("totalAmount"), 0) AS taxable_amount,
        COALESCE(SUM("tax_amount"), 0) AS output_vat
      FROM invoices
      WHERE status IN (${OUTPUT_TAX_STATUSES.map((s) => `'${s}'`).join(', ')})
        AND "isTemplate" = false
        AND "is_opening_entry" = false
        AND "deletedAt" IS NULL
        ${bfClause} ${dfClause} ${dtClause} ${cClause} ${spClause} ${cityClause}
      GROUP BY COALESCE("customer_country", 'Unknown'), COALESCE("customer_state_province", 'Unknown'), COALESCE("customer_city", '')
      ORDER BY output_vat DESC
    `,
      bfParams,
    );

    // Exempt-customer supplies — a distinct reportable VAT category in most real
    // regimes. Reuses the exact same filter clauses/params as the country
    // breakdown, plus one static extra condition (EXEMPT is a fixed enum value,
    // not user input, so no new placeholder is needed).
    const [exemptTotalsRaw] = await Source.query<
      { invoice_count: string; taxable_amount: string }[]
    >(
      `
      SELECT
        COUNT(*) AS invoice_count,
        COALESCE(SUM("totalAmount"), 0) AS taxable_amount
      FROM invoices
      WHERE status IN (${OUTPUT_TAX_STATUSES.map((s) => `'${s}'`).join(', ')})
        AND "isTemplate" = false
        AND "is_opening_entry" = false
        AND "deletedAt" IS NULL
        AND "customer_vat_status" = 'EXEMPT'
        ${bfClause} ${dfClause} ${dtClause} ${cClause} ${spClause} ${cityClause}
    `,
      bfParams,
    );
    const exemptReversalTaxable = reversalRows
      .filter((r) => r.isExempt)
      .reduce((s, r) => s + r.taxableAmount, 0);

    // Collapse state rows under each country
    const cMap: Record<
      string,
      {
        count: number;
        taxableAmount: number;
        outputVat: number;
        states: { state: string; count: number; outputVat: number }[];
      }
    > = {};
    for (const row of breakdownRaw) {
      if (!cMap[row.country])
        cMap[row.country] = { count: 0, taxableAmount: 0, outputVat: 0, states: [] };
      cMap[row.country].count += Number(row.invoice_count);
      cMap[row.country].taxableAmount += Number(row.taxable_amount);
      cMap[row.country].outputVat += Number(row.output_vat);
      cMap[row.country].states.push({
        state: row.state,
        count: Number(row.invoice_count),
        outputVat: +Number(row.output_vat).toFixed(2),
      });
    }
    const countryBreakdown = Object.entries(cMap)
      .map(([c, d]) => ({
        country: c,
        count: d.count,
        taxableAmount: +d.taxableAmount.toFixed(2),
        outputVat: +d.outputVat.toFixed(2),
        states: d.states.sort((a, b) => b.outputVat - a.outputVat),
      }))
      .sort((a, b) => b.outputVat - a.outputVat);

    // totals reflect the full filtered result set (all invoice pages + all reversals),
    // not just the current page — breakdownRaw is already an unpaginated, full-range
    // query, so it's the correct base to add the (also unpaginated) reversals onto.
    const grandTotalTaxableAmount =
      breakdownRaw.reduce((s, r) => s + Number(r.taxable_amount), 0) +
      reversalRows.reduce((s, r) => s + r.taxableAmount, 0);
    const grandTotalOutputVat =
      breakdownRaw.reduce((s, r) => s + Number(r.output_vat), 0) +
      reversalRows.reduce((s, r) => s + r.outputVat, 0);
    const totalRowCount = total + reversalRows.length;

    const exemptTaxableAmount =
      Number(exemptTotalsRaw?.taxable_amount ?? 0) + exemptReversalTaxable;
    const exemptCount = Number(exemptTotalsRaw?.invoice_count ?? 0);

    res.json({
      success: true,
      data: {
        rows: enrichedRows,
        totals: {
          // Unchanged meaning/value — every qualifying invoice combined (Exempt
          // supplies included, at their real 0.00 VAT — never silently omitted).
          totalTaxableAmount: +grandTotalTaxableAmount.toFixed(2),
          totalOutputVat: +grandTotalOutputVat.toFixed(2),
          count: totalRowCount,
          // Distinct Exempt-customer category, alongside (not replacing) the
          // combined totals above — required for VAT-compliance reporting.
          standardTaxableAmount: +(grandTotalTaxableAmount - exemptTaxableAmount).toFixed(2),
          exemptCount,
          exemptTaxableAmount: +exemptTaxableAmount.toFixed(2),
        },
        pagination: {
          page: pageNum,
          limit: limitNum,
          total: totalRowCount,
          pages: Math.ceil(total / limitNum),
        },
        countryBreakdown,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── COUNTRY TAX RULES ────────────────────────────────────────────────────────

export const getCountryTaxRules = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const rules = await Source.getRepository(CountryTaxRule).find({ order: { country: 'ASC' } });
    res.json({ success: true, data: rules });
  } catch (err) {
    next(err);
  }
};

export const upsertCountryTaxRule = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { country, taxName, defaultTaxPercent, isActive } = req.body;
    if (!country || !taxName) {
      return next(new AppError('country and taxName are required', 400));
    }
    const repo = Source.getRepository(CountryTaxRule);
    let rule = await repo.findOne({ where: { country: country.toUpperCase() } });
    if (rule) {
      rule.taxName = taxName;
      rule.defaultTaxPercent = defaultTaxPercent ?? rule.defaultTaxPercent;
      rule.isActive = isActive !== undefined ? isActive : rule.isActive;
    } else {
      rule = repo.create({
        country: country.toUpperCase(),
        taxName,
        defaultTaxPercent: defaultTaxPercent ?? null,
        isActive: isActive !== false,
      });
    }
    await repo.save(rule);
    res.json({ success: true, data: rule });
  } catch (err) {
    next(err);
  }
};

export const deleteCountryTaxRule = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params as { id: string };
    const repo = Source.getRepository(CountryTaxRule);
    const rule = await repo.findOne({ where: { id } });
    if (!rule) return next(new AppError('Country tax rule not found', 404));
    await repo.remove(rule);
    res.json({ success: true, message: 'Country tax rule deleted' });
  } catch (err) {
    next(err);
  }
};

// ─── CUSTOMER 360° PROFILE ───────────────────────────────────────────────────

// Resolves an employee's display name + role (their "department" in this app's
// vocabulary — the same word already used in Customer360View's header badge) for the
// Customer 360° profile's per-row "created by" tags. Mirrors the existing
// fetchEmployeeName pattern used elsewhere in this codebase (saleWorkflowController.ts,
// salePaymentRequestService.ts) rather than a shared util, but keeps role too since
// that's what this view needs and the plain name-only helper discards it.
async function fetchEmployeeInfo(employeeId: string): Promise<{ name: string; role?: string }> {
  try {
    const { sign } = await import('jsonwebtoken');
    const token = sign(
      { userId: 'billing_service', role: 'ADMIN' },
      process.env.ACCESS_SECRET as string,
      { expiresIn: '1m' },
    );
    const empUrl = process.env.EMPLOYEE_SERVICE_URL || 'http://localhost:3002';
    const res = await fetch(`${empUrl}/employee/${employeeId}`, {
      headers: { Authorization: `Bearer ${token}`, 'x-internal-service': 'billing' },
    });
    if (!res.ok) return { name: 'Employee' };
    const data = await res.json();
    const emp = data.data ?? data;
    const first = emp.first_name || emp.firstName || '';
    const last = emp.last_name || emp.lastName || '';
    return { name: `${first} ${last}`.trim() || emp.email || 'Employee', role: emp.role };
  } catch {
    return { name: 'Employee' };
  }
}

// Batch-resolves a set of employee ids into a name/role map — one call per unique
// employee, not per row, however many contracts/payments/bills reference them.
async function resolveEmployeeInfoMap(
  employeeIds: Array<string | undefined | null>,
): Promise<Map<string, { name: string; role?: string }>> {
  const uniqueIds = Array.from(new Set(employeeIds.filter((id): id is string => !!id)));
  const entries = await Promise.all(
    uniqueIds.map(async (id) => [id, await fetchEmployeeInfo(id)] as const),
  );
  return new Map(entries);
}

// Shared by both the Manager/Finance/Admin branch-wide profile and the Employee
// personal-only profile below. `employeeId` — when set — narrows EACH entity type by
// its own creator/handler field (Invoice.createdBy, SalePaymentRequest.recordedByEmployeeId,
// ContractAgreement.createdByEmployeeId) independently, not by cascading through a
// personally-filtered invoice-id list. Bills are customer-level records: every bill for
// the customer's contracts in this branch is included because Finance or an automated
// billing job may create it. branchFilter is always applied as the outer security boundary.
async function buildCustomer360Profile(
  customerId: string,
  branchFilter: string[],
  employeeId?: string,
) {
  const invoiceRepo = Source.getRepository(Invoice);
  const paymentRepo = Source.getRepository(SalePaymentRequest);

  // The employee's own invoices/quotations — this is what populates the Contracts and
  // Quotations tabs.
  const qb = invoiceRepo
    .createQueryBuilder('i')
    .leftJoinAndSelect('i.items', 'items')
    .leftJoinAndSelect('i.creditNotes', 'cn')
    .where('i.customerId = :customerId', { customerId });
  applyBranchQB(qb as never, 'i', branchFilter);
  if (employeeId) qb.andWhere('i.createdBy = :employeeId', { employeeId });
  qb.orderBy('i.createdAt', 'DESC');
  const invoices = await qb.getMany();

  // Every invoice this customer has in scope (branch, not creator) — the join target
  // for payments/agreements/bills, so each of those can be filtered by its own
  // creator/handler field independent of who created the invoice itself.
  const allInvoicesQb = invoiceRepo
    .createQueryBuilder('i2')
    .select(['i2.id'])
    .where('i2.customerId = :customerId', { customerId });
  applyBranchQB(allInvoicesQb as never, 'i2', branchFilter);
  const allInvoiceIds = (await allInvoicesQb.getMany()).map((r) => r.id);

  let payments: SalePaymentRequest[] = [];
  let agreements: ContractAgreement[] = [];
  let bills: UsageRecord[] = [];
  if (allInvoiceIds.length > 0) {
    const paymentsQb = paymentRepo
      .createQueryBuilder('p')
      .where('p.invoiceId IN (:...invoiceIds)', { invoiceIds: allInvoiceIds });
    if (employeeId) paymentsQb.andWhere('p.recordedByEmployeeId = :employeeId', { employeeId });
    paymentsQb.orderBy('p.createdAt', 'DESC');

    const agreementsQb = Source.getRepository(ContractAgreement)
      .createQueryBuilder('ca')
      .select([
        'ca.id',
        'ca.invoiceId',
        'ca.agreementNumber',
        'ca.signatureStatus',
        'ca.employeeSignedAt',
        'ca.customerSignedAt',
        'ca.createdByEmployeeId',
        'ca.createdByEmployeeName',
        'ca.createdAt',
      ])
      .where('ca.invoiceId IN (:...invoiceIds)', { invoiceIds: allInvoiceIds });
    if (employeeId) agreementsQb.andWhere('ca.createdByEmployeeId = :employeeId', { employeeId });

    // Rent/lease bills may be created by Finance or the billing job rather than the
    // salesperson who owns the customer relationship. Show every bill for this
    // customer's contracts in the employee's branch; the invoice IDs above keep the
    // query customer- and branch-scoped without hiding bills by their creator.
    const billsQb = Source.getRepository(UsageRecord)
      .createQueryBuilder('ur')
      .where('ur."contractId" IN (:...invoiceIds)', { invoiceIds: allInvoiceIds });
    billsQb.orderBy('ur."billingPeriodStart"', 'DESC');

    [payments, agreements, bills] = await Promise.all([
      paymentsQb.getMany(),
      agreementsQb.getMany(),
      billsQb.getMany(),
    ]);
  }

  // ── Credit notes, guarantee cheques and standalone receivables ───────────────
  // These were either nested inside invoices (credit notes, reachable only by digging
  // through the invoice relation) or not fetched at all, so the profile could not answer
  // "what has this customer returned / what deposits are we holding / what else do they
  // owe" without leaving the page.
  const creditNoteQb = Source.getRepository(CreditNote)
    .createQueryBuilder('cn')
    .where('cn.customerId = :customerId', { customerId });
  applyBranchQB(creditNoteQb as never, 'cn', branchFilter);
  if (employeeId) creditNoteQb.andWhere('cn.sellerEmployeeId = :employeeId', { employeeId });
  creditNoteQb.orderBy('cn.createdAt', 'DESC');

  // Cheques held as a guarantee are an obligation to return, not income — kept separate
  // from both payments and receipts for exactly that reason.
  const guaranteeQb = Source.getRepository(GuaranteeCheque)
    .createQueryBuilder('gc')
    .where('gc.customerId = :customerId', { customerId });
  applyBranchQB(guaranteeQb as never, 'gc', branchFilter);
  guaranteeQb.orderBy('gc.createdAt', 'DESC');

  // Receivables raised outside an invoice — a Credit Exchange difference, an advance.
  // They are real customer debt and were invisible here.
  const manualRcvQb = Source.getRepository(ManualReceivable)
    .createQueryBuilder('mr')
    .where('mr.customerId = :customerId', { customerId })
    .andWhere("mr.status <> 'WRITTEN_OFF'");
  applyBranchQB(manualRcvQb as never, 'mr', branchFilter);
  manualRcvQb.orderBy('mr.createdAt', 'DESC');

  const [creditNotes, guaranteeCheques, manualReceivables] = await Promise.all([
    creditNoteQb.getMany(),
    guaranteeQb.getMany().catch(() => []),
    manualRcvQb.getMany().catch(() => []),
  ]);

  // "Created date/time + department" for every row — one batched employee lookup for
  // however many unique employees are referenced across all four entity types, then
  // attached to each row rather than re-fetched per row.
  const employeeInfoMap = await resolveEmployeeInfoMap([
    ...invoices.map((i) => i.createdBy),
    ...payments.map((p) => p.recordedByEmployeeId),
    ...agreements.map((a) => a.createdByEmployeeId),
    ...bills.map((b) => b.billCreatedByEmployeeId),
  ]);

  const invoicesWithCreator = invoices.map((inv) => {
    const info = employeeInfoMap.get(inv.createdBy);
    return { ...inv, employeeName: info?.name, createdByRole: info?.role };
  });
  const paymentsWithCreator = payments.map((p) => ({
    ...p,
    createdByRole: employeeInfoMap.get(p.recordedByEmployeeId)?.role,
  }));
  const agreementsWithCreator = agreements.map((a) => ({
    ...a,
    createdByRole: employeeInfoMap.get(a.createdByEmployeeId)?.role,
  }));
  const billsWithCreator = bills.map((b) => ({
    ...b,
    createdByRole: b.billCreatedByEmployeeId
      ? employeeInfoMap.get(b.billCreatedByEmployeeId)?.role
      : undefined,
  }));

  const contracts = invoicesWithCreator.filter((i) => i.type !== 'QUOTATION');
  const totalInvoiced = contracts.reduce((sum, i) => sum + Number(i.totalAmount ?? 0), 0);

  const approved = paymentsWithCreator.filter((p) => p.status === 'APPROVED');
  // A security deposit is refundable money held against the contract, not payment of it.
  // Counting deposits here overstated what the customer had paid and understated what
  // they still owe — the same leak that had to be fixed across the receivable queries.
  const totalPaid = approved
    .filter((p) => !p.isSecurityDeposit)
    .reduce((sum, p) => sum + Number(p.amount ?? 0), 0);
  const totalDepositsHeld = approved
    .filter((p) => p.isSecurityDeposit)
    .reduce((sum, p) => sum + Number(p.amount ?? 0), 0);

  // Debt raised outside an invoice (exchange differences, advances) is still owed.
  const manualOutstanding = manualReceivables.reduce(
    (sum, r) => sum + Number(r.outstanding ?? Number(r.amount) - Number(r.amountPaid ?? 0)),
    0,
  );
  // NOT clamped at zero. Clamping hid a genuine overpayment behind 0.00 and made the
  // figure disagree with Receivables, which reports the real position.
  const totalOutstanding = totalInvoiced - totalPaid + manualOutstanding;

  const creditNoteValue = creditNotes.reduce(
    (sum, cn) => sum + Number(cn.productAmount ?? 0) + Number(cn.taxAmount ?? 0),
    0,
  );
  const guaranteeChequeValue = guaranteeCheques.reduce((sum, g) => sum + Number(g.amount ?? 0), 0);

  return {
    invoices: invoicesWithCreator,
    payments: paymentsWithCreator,
    agreements: agreementsWithCreator,
    bills: billsWithCreator,
    creditNotes,
    guaranteeCheques,
    manualReceivables,
    // Deposits are surfaced as their own list, not mixed into payments, because they are
    // an obligation to return rather than revenue.
    securityDeposits: approved.filter((p) => p.isSecurityDeposit),
    summary: {
      totalInvoiced,
      totalPaid,
      totalOutstanding,
      totalDepositsHeld,
      manualOutstanding,
      creditNoteValue,
      guaranteeChequeValue,
      contractCount: contracts.length,
      quotationCount: invoicesWithCreator.length - contracts.length,
      paymentCount: payments.length,
      billCount: bills.length,
      agreementCount: agreements.length,
      creditNoteCount: creditNotes.length,
      depositCount: approved.filter((p) => p.isSecurityDeposit).length,
    },
  };
}

export const getCustomer360Profile = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = req.params.customerId as string;
    const branchFilter = req.branchFilter ?? [];
    const data = await buildCustomer360Profile(customerId, branchFilter);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// Employee-side Customer 360° — personal-only: unlike the Manager/Finance/Admin route
// above (branch-wide, gated to the accounts module), this shows only what the
// requesting employee personally created/handled, and only within their own branch
// (still enforced as the outer boundary — this is not an accounts-module route, so it
// does not go through parseBranchFilter, but branch isolation is not relaxed).
export const getMyCustomer360Profile = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = req.params.customerId as string;
    const { userId, branchId } = req.user!;
    if (!branchId) {
      throw new AppError(
        'Your session has no branch assignment. Please log out and log in again.',
        401,
      );
    }
    const data = await buildCustomer360Profile(customerId, [branchId], userId);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// ─── TAX DOCUMENT EMAIL ───────────────────────────────────────────────────────

export const sendTaxDocumentEmail = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { recipient, subject, body, attachments, branchId } = req.body;
    if (!recipient) return next(new AppError('recipient is required', 400));
    const bf = req.branchFilter ?? [];
    if (bf.length > 0 && branchId && !bf.includes(branchId as string)) {
      return next(new AppError('Not authorized to send documents for this branch', 403));
    }

    const { NotificationPublisher } = await import('../events/publisher/notificationPublisher');
    await NotificationPublisher.publishEmailRequest({
      recipient,
      subject: subject ?? 'Tax Document',
      body: body ?? '',
      attachments,
    });

    res.json({ success: true, message: 'Tax document email queued' });
  } catch (err) {
    next(err);
  }
};

// ─── CREDIT NOTE SETTLEMENT APPROVAL QUEUE ────────────────────────────────────
// The Accounts gate between a Credit Note being agreed and real money moving.
//
// The queue is assembled from the receivable and payable rows the Credit Note workflow
// already created, rather than from an approval table of its own. Those rows ARE the
// money — they are what Receivables/Payables list and what the Balance Sheet sums — so
// approving them in place keeps one source of truth. A parallel approval table would
// have meant reconciling two records of the same amount.

interface SettlementQueueRow {
  id: string;
  ledger: 'RECEIVABLE' | 'PAYABLE';
  referenceNo: string;
  creditNoteId?: string;
  creditNoteNo?: string;
  type: string;
  paymentDirection?: string;
  customerName?: string;
  customerId?: string;
  branchId: string;
  currency: string;
  netAmount: number;
  taxAmount: number;
  discountAmount: number;
  amount: number;
  amountPaid: number;
  outstanding: number;
  reason?: string;
  approvalStatus: string;
  approvedByName?: string;
  approvedAt?: Date | null;
  rejectionReason?: string;
  settlementStatus: string;
  settledAt?: Date | null;
  settlementReference?: string;
  createdBy: string;
  createdAt: Date;
}

/**
 * List every Credit Note settlement request — collections and refunds together, so
 * Accounts sees one queue rather than having to check Receivables and Payables
 * separately for work that arrived from the same workflow.
 */
export const getCreditNoteSettlements = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const branchFilter: string[] = req.branchFilter ?? [];
    const { approvalStatus, direction } = req.query as Record<string, string>;

    const recQb = Source.getRepository(ManualReceivable)
      .createQueryBuilder('r')
      .where('r."creditNoteId" IS NOT NULL');
    const payQb = Source.getRepository(ManualPayable)
      .createQueryBuilder('p')
      .where('p."creditNoteId" IS NOT NULL');
    if (branchFilter.length > 0) {
      recQb.andWhere('r."branchId" IN (:...bf)', { bf: branchFilter });
      payQb.andWhere('p."branchId" IN (:...bf)', { bf: branchFilter });
    }
    const [receivables, payables] = await Promise.all([recQb.getMany(), payQb.getMany()]);

    const settlementStatus = (row: { status?: string; amountPaid?: number }) =>
      row.status === 'PAID' ? 'SETTLED' : Number(row.amountPaid) > 0 ? 'PARTIAL' : 'UNSETTLED';

    const rows: SettlementQueueRow[] = [
      ...receivables.map((r) => ({
        id: r.id,
        ledger: 'RECEIVABLE' as const,
        referenceNo: r.referenceNo,
        creditNoteId: r.creditNoteId,
        creditNoteNo: r.creditNoteNo,
        type: r.type,
        paymentDirection: r.paymentDirection ?? PaymentDirection.CUSTOMER_TO_COMPANY,
        customerName: r.customerName,
        customerId: r.customerId,
        branchId: r.branchId,
        currency: r.currency,
        netAmount: Number(r.netAmount ?? r.amount),
        taxAmount: Number(r.taxAmount ?? 0),
        discountAmount: Number(r.discountAmount ?? 0),
        amount: Number(r.amount),
        amountPaid: Number(r.amountPaid ?? 0),
        outstanding: Number(r.outstanding ?? r.amount),
        reason: r.description,
        approvalStatus: r.approvalStatus ?? SettlementApprovalStatus.PENDING,
        approvedByName: r.approvedByName,
        approvedAt: r.approvedAt ?? null,
        rejectionReason: r.rejectionReason,
        settlementStatus: settlementStatus(r),
        settledAt: r.settledAt ?? null,
        settlementReference: r.settlementReference,
        createdBy: r.createdBy,
        createdAt: r.createdAt,
      })),
      ...payables.map((p) => ({
        id: p.id,
        ledger: 'PAYABLE' as const,
        referenceNo: p.referenceNo,
        creditNoteId: p.creditNoteId,
        creditNoteNo: p.creditNoteNo,
        type: p.type,
        paymentDirection: p.paymentDirection ?? PaymentDirection.COMPANY_TO_CUSTOMER,
        customerName: p.payableTo,
        customerId: undefined,
        branchId: p.branchId,
        currency: p.currency,
        netAmount: Number(p.netAmount ?? p.amount),
        taxAmount: Number(p.taxAmount ?? 0),
        discountAmount: Number(p.discountAmount ?? 0),
        amount: Number(p.amount),
        amountPaid: Number(p.amountPaid ?? 0),
        outstanding: Number(p.outstanding ?? p.amount),
        reason: p.description,
        approvalStatus: p.approvalStatus ?? SettlementApprovalStatus.PENDING,
        approvedByName: p.approvedByName,
        approvedAt: p.approvedAt ?? null,
        rejectionReason: p.rejectionReason,
        settlementStatus: settlementStatus(p),
        settledAt: p.settledAt ?? null,
        settlementReference: p.settlementReference,
        createdBy: p.createdBy,
        createdAt: p.createdAt,
      })),
    ]
      .filter((r) => !approvalStatus || r.approvalStatus === approvalStatus)
      .filter((r) => !direction || r.paymentDirection === direction)
      // Newest first, with a stable id tie-break so rows never shuffle between reloads
      // when two were created in the same transaction.
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() ||
          a.id.localeCompare(b.id),
      );

    return res.json({ success: true, data: rows });
  } catch (err) {
    next(err);
  }
};

/** Load a settlement row from whichever ledger holds it, with branch enforcement. */
async function loadSettlementRow(req: Request) {
  const id = req.params.id as string;
  const receivable = await Source.getRepository(ManualReceivable).findOne({ where: { id } });
  const payable = receivable
    ? null
    : await Source.getRepository(ManualPayable).findOne({ where: { id } });
  const row = receivable ?? payable;
  if (!row) throw new AppError('Settlement request not found', 404);
  if (!row.creditNoteId) {
    throw new AppError('This record is not a Credit Note settlement request', 400);
  }
  const branchFilter: string[] = req.branchFilter ?? [];
  if (branchFilter.length > 0 && !branchFilter.includes(row.branchId)) {
    throw new AppError('You do not have permission to act on this settlement request', 403);
  }
  return { row, isReceivable: !!receivable };
}

/**
 * Accounts authorises the settlement. This does NOT move money — it only records that
 * the transaction may proceed. The actual payment still has to be recorded against the
 * receivable/payable, which is where cash and the cashbook change.
 */
export const approveCreditNoteSettlement = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { row, isReceivable } = await loadSettlementRow(req);

    // Idempotent: approving twice returns the existing approval rather than re-stamping
    // it, so a double-click cannot rewrite who approved it or when.
    if (row.approvalStatus === SettlementApprovalStatus.APPROVED) {
      return res.json({ success: true, data: row, alreadyApproved: true });
    }
    if (row.approvalStatus === SettlementApprovalStatus.REJECTED) {
      throw new AppError(
        'This request was rejected. Rejected requests cannot be approved — raise a new credit note instead.',
        400,
      );
    }

    row.approvalStatus = SettlementApprovalStatus.APPROVED;
    row.approvedBy = req.user?.userId;
    row.approvedByName = req.body?.approvedByName || req.user?.email || 'Accounts';
    row.approvedAt = new Date();
    row.rejectionReason = undefined;

    const repo = isReceivable
      ? Source.getRepository(ManualReceivable)
      : Source.getRepository(ManualPayable);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const saved = await (repo as any).save(row);
    logger.info(`Credit Note settlement ${row.referenceNo} approved by ${row.approvedByName}`);
    return res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};

/**
 * Accounts declines the settlement. The receivable/payable stays on the books as a
 * record of what was asked for, but can never be settled — see assertSettleable.
 */
export const rejectCreditNoteSettlement = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { row, isReceivable } = await loadSettlementRow(req);
    const reason = (req.body?.rejectionReason ?? '').trim();
    if (!reason) throw new AppError('A rejection reason is required', 400);

    if (Number(row.amountPaid) > 0) {
      throw new AppError(
        'This request has already been partly settled and can no longer be rejected.',
        400,
      );
    }
    if (row.approvalStatus === SettlementApprovalStatus.REJECTED) {
      return res.json({ success: true, data: row, alreadyRejected: true });
    }

    row.approvalStatus = SettlementApprovalStatus.REJECTED;
    row.rejectionReason = reason;
    row.approvedBy = req.user?.userId;
    row.approvedByName = req.body?.reviewedByName || req.user?.email || 'Accounts';
    row.approvedAt = new Date();
    // A rejected request is closed, not parked: the row is written off so it leaves the
    // Receivables/Payables tables and the AR/AP totals together. Staff raise a fresh
    // credit note if the customer is still owed something.
    //
    // Writing off has to happen on BOTH sides at once. Hiding the row from the page while
    // leaving it in AP — or vice versa — is how the table and the Balance Sheet end up
    // telling different stories about the same money, which is the recurring defect in
    // this module. WRITTEN_OFF is excluded from the AR total already and is now excluded
    // from the AP total too.
    //
    // Note the accounting consequence, which is real and is the caller's decision: for a
    // DIRECT_REFUND the credit note is already COMPLETED, so its revenue reversal and
    // stock write-off stand while the matching liability is removed here. If the return
    // itself is being refused, the credit note needs voiding as well — rejecting the
    // settlement alone does not undo it.
    row.status = 'WRITTEN_OFF';
    row.outstanding = 0;

    const repo = isReceivable
      ? Source.getRepository(ManualReceivable)
      : Source.getRepository(ManualPayable);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const saved = await (repo as any).save(row);
    logger.info(`Credit Note settlement ${row.referenceNo} rejected: ${reason}`);
    return res.json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
};
