'use client';

import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import Pagination from '@/components/Pagination';
import { useTablePagination } from '@/lib/hooks/useTablePagination';
import { toast } from 'sonner';
import { fetchCashBankAccounts, type CashBankAccount } from '@/lib/finance/accountsApi';

type Row = {
  id: string;
  employee_id: string;
  employee?: { display_id?: string; first_name?: string; last_name?: string; email?: string };
  base_salary_snapshot?: number;
  proposed_salary?: number;
  approved_salary?: number;
  paid_amount?: number;
  status: string;
  present_days: number;
  leave_days: number;
  late_marks: number;
};
type Batch = {
  id: string;
  reference_number: string;
  month: number;
  year: number;
  status: string;
  period_start: string;
  period_end: string;
  total_employees: number;
  total_proposed_salary: number;
  total_approved_salary: number;
  total_paid_salary: number;
  rejection_reason?: string;
  employees?: Row[];
};

const statusClass = (status: string) =>
  ({
    PAID: 'border-success/20 bg-success/10 text-success',
    APPROVED: 'border-primary/20 bg-primary/10 text-primary',
    PARTIALLY_PAID: 'border-warning/20 bg-warning/10 text-warning',
    REJECTED: 'border-destructive/20 bg-destructive/10 text-destructive',
  })[status] || 'border-warning/20 bg-warning/10 text-warning';
const period = (batch: Batch) =>
  `${String(batch.period_start).slice(0, 10)} – ${String(batch.period_end).slice(0, 10)}`;
const amount = (value: number | undefined) => Number(value || 0).toLocaleString();

export default function PayrollBatchesTab() {
  const [batches, setBatches] = useState<Batch[]>([]);
  const [selected, setSelected] = useState<Batch | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [breakdownSearch, setBreakdownSearch] = useState('');
  const [accounts, setAccounts] = useState<CashBankAccount[]>([]);
  const [paymentMethod, setPaymentMethod] = useState('Bank Transfer');
  const [paidFrom, setPaidFrom] = useState('');
  const [paymentReference, setPaymentReference] = useState('');
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectionReason, setRejectionReason] = useState('');
  const [saving, setSaving] = useState(false);
  const queryClient = useQueryClient();

  const refreshAccounting = () => {
    queryClient.invalidateQueries({ queryKey: ['payroll-batches-payable'] });
    queryClient.invalidateQueries({ queryKey: ['expenses-payable'] });
    queryClient.invalidateQueries({ queryKey: ['cash-bank-accounts'] });
  };
  const load = async () => {
    try {
      setLoading(true);
      setBatches((await api.get('/e/payroll/batches')).data.data);
    } catch {
      toast.error('Could not load payroll batches');
    } finally {
      setLoading(false);
    }
  };
  const view = async (id: string) => {
    try {
      const batch = (await api.get(`/e/payroll/batches/${id}`)).data.data as Batch;
      setSelected(batch);
      setBreakdownSearch('');
      return batch;
    } catch {
      toast.error('Could not load payroll details');
      return null;
    }
  };
  useEffect(() => {
    load();
    fetchCashBankAccounts()
      .then(setAccounts)
      .catch(() => toast.error('Could not load cash and bank accounts'));
  }, []);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return !query
      ? batches
      : batches.filter((batch) =>
          [batch.reference_number, `${batch.month}/${batch.year}`, period(batch), batch.status]
            .join(' ')
            .toLowerCase()
            .includes(query),
        );
  }, [batches, search]);
  const paging = useTablePagination(filtered, search, 6);
  const breakdownRows = useMemo(() => {
    const query = breakdownSearch.trim().toLowerCase();
    const rows = selected?.employees || [];
    if (!query) return rows;
    return rows.filter((row) => {
      const employee = row.employee;
      return [
        employee?.display_id,
        employee?.first_name,
        employee?.last_name,
        employee?.email,
        `${employee?.first_name || ''} ${employee?.last_name || ''}`.trim(),
      ].some((value) => value?.toLowerCase().includes(query));
    });
  }, [selected?.employees, breakdownSearch]);
  const breakdownPaging = useTablePagination(
    breakdownRows,
    `${selected?.id || ''}|${breakdownSearch}`,
    6,
  );
  const paymentAccounts = accounts.filter((account) =>
    paymentMethod === 'Cash' ? account.type === 'CASH' : account.type === 'BANK',
  );

  const approveAndPay = async () => {
    if (!selected || !paidFrom)
      return toast.error(`Select a ${paymentMethod === 'Cash' ? 'cash' : 'bank'} account`);
    try {
      setSaving(true);
      await api.post(`/e/payroll/batches/${selected.id}/approve`);
      const approved = await view(selected.id);
      if (!approved) return;
      for (const row of approved.employees || []) {
        const paymentAmount = Number(row.approved_salary || 0) - Number(row.paid_amount || 0);
        if (paymentAmount > 0)
          await api.post(`/e/payroll/batches/${approved.id}/employees/${row.employee_id}/payment`, {
            amount: paymentAmount,
            payment_method: paymentMethod,
            payment_date: new Date().toISOString().slice(0, 10),
            payment_reference: paymentReference || undefined,
            paid_from: paidFrom,
          });
      }
      toast.success('Payroll approved and paid from the selected account');
      setApprovalOpen(false);
      setPaymentReference('');
      await view(selected.id);
      await load();
      refreshAccounting();
    } catch (error: unknown) {
      toast.error(
        (error as { response?: { data?: { message?: string } } }).response?.data?.message ||
          'Could not approve and pay payroll',
      );
    } finally {
      setSaving(false);
    }
  };
  const reject = async () => {
    if (!selected || !rejectionReason.trim()) return;
    try {
      setSaving(true);
      await api.post(`/e/payroll/batches/${selected.id}/reject`, {
        reason: rejectionReason.trim(),
      });
      toast.success('Payroll rejected');
      setRejectOpen(false);
      setRejectionReason('');
      await view(selected.id);
      await load();
      refreshAccounting();
    } catch (error: unknown) {
      toast.error(
        (error as { response?: { data?: { message?: string } } }).response?.data?.message ||
          'Rejection failed',
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
      <div className="flex flex-col gap-3 border-b border-border bg-muted/20 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-muted-foreground">
          <span className="font-semibold text-foreground">{filtered.length}</span>{' '}
          {filtered.length === 1 ? 'request' : 'requests'}
          {search && filtered.length !== batches.length ? ` of ${batches.length}` : ''}
        </p>
        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="Search payroll requests"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search reference, period, status…"
            className="h-9 border-border bg-background pl-9 text-xs shadow-none"
          />
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-sm">
          <thead className="border-b border-border bg-muted/40">
            <tr>
              {['Reference', 'Month', 'Period', 'Employees', 'Proposed', 'Status', ''].map(
                (heading) => (
                  <th
                    key={heading || 'actions'}
                    className="h-10 px-4 text-left text-[10px] font-bold uppercase tracking-widest text-muted-foreground first:pl-5 last:pr-5"
                  >
                    {heading}
                  </th>
                ),
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-border/70">
            {loading ? (
              <tr>
                <td colSpan={7} className="py-14 text-center text-sm text-muted-foreground">
                  <span className="inline-flex items-center gap-2">
                    <span className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
                    Loading payroll requests…
                  </span>
                </td>
              </tr>
            ) : paging.total === 0 ? (
              <tr>
                <td colSpan={7} className="py-14 text-center text-sm text-muted-foreground">
                  {search ? 'No payroll requests match your search.' : 'No payroll requests found.'}
                </td>
              </tr>
            ) : (
              paging.pageRows.map((batch) => (
                <tr key={batch.id} className="group transition-colors hover:bg-primary/[0.035]">
                  <td className="whitespace-nowrap px-5 py-3 font-mono text-xs font-bold text-primary">
                    {batch.reference_number}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-xs font-medium text-foreground">
                    {String(batch.month).padStart(2, '0')}/{batch.year}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-xs text-muted-foreground">
                    {period(batch)}
                  </td>
                  <td className="px-4 py-3 text-center text-xs font-semibold text-foreground">
                    {batch.total_employees}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-right font-mono text-xs font-bold text-foreground">
                    {amount(batch.total_proposed_salary)}
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={`inline-flex rounded-md border px-2 py-1 text-[10px] font-bold ${statusClass(batch.status)}`}
                    >
                      {batch.status.replace(/_/g, ' ')}
                    </span>
                  </td>
                  <td className="px-5 py-3 text-right">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => view(batch.id)}
                      className="h-8 text-xs"
                    >
                      View
                    </Button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {!loading && paging.total > 0 && (
        <Pagination
          page={paging.page}
          totalPages={paging.totalPages}
          total={paging.total}
          limit={paging.pageSize}
          onPageChange={paging.setPage}
        />
      )}
      {selected && (
        <section className="m-4 overflow-hidden rounded-xl border border-border bg-background">
          <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-4 py-3">
            <div className="mr-auto">
              <h3 className="font-mono text-sm font-bold text-foreground">
                {selected.reference_number}
              </h3>
              <p className="mt-0.5 text-xs text-muted-foreground">Payroll employee breakdown</p>
            </div>
            <span className="text-xs text-muted-foreground">
              Approved{' '}
              <span className="font-semibold text-foreground">
                {amount(selected.total_approved_salary)}
              </span>
              {' · '}Paid{' '}
              <span className="font-semibold text-foreground">
                {amount(selected.total_paid_salary)}
              </span>
            </span>
            {selected.status === 'SUBMITTED' && (
              <>
                <Button size="sm" onClick={() => setApprovalOpen(true)}>
                  Approve & Pay
                </Button>
                <Button size="sm" variant="destructive" onClick={() => setRejectOpen(true)}>
                  Reject
                </Button>
              </>
            )}
          </div>
          {selected.rejection_reason && (
            <p className="px-4 pt-3 text-sm text-destructive">
              Finance rejection: {selected.rejection_reason}
            </p>
          )}
          <div className="flex flex-col gap-2 border-b border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs text-muted-foreground">
              <span className="font-semibold text-foreground">{breakdownPaging.total}</span>{' '}
              {breakdownPaging.total === 1 ? 'employee' : 'employees'}
              {breakdownSearch && ` matching “${breakdownSearch}”`}
            </p>
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Search payroll employees"
                value={breakdownSearch}
                onChange={(event) => setBreakdownSearch(event.target.value)}
                placeholder="Search employee name, ID, or email…"
                className="h-9 border-border bg-background pl-9 text-xs shadow-none"
              />
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[700px] text-xs">
              <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                <tr>
                  {['Employee', 'Base', 'Attendance', 'Proposed', 'Approved', 'Paid', 'Status'].map(
                    (heading) => (
                      <th
                        key={heading}
                        className="px-3 py-2.5 text-left text-[10px] font-bold uppercase tracking-wider first:pl-4"
                      >
                        {heading}
                      </th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {breakdownPaging.total === 0 ? (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-10 text-center text-sm text-muted-foreground"
                    >
                      No employees match your search.
                    </td>
                  </tr>
                ) : (
                  breakdownPaging.pageRows.map((row) => (
                    <tr key={row.id} className="hover:bg-muted/20">
                      <td className="px-4 py-2.5 font-medium text-foreground">
                        {row.employee?.display_id || row.employee_id.slice(0, 8)} —{' '}
                        {`${row.employee?.first_name || ''} ${row.employee?.last_name || ''}`.trim() ||
                          row.employee?.email}
                      </td>
                      <td className="px-3 py-2.5 font-mono">{amount(row.base_salary_snapshot)}</td>
                      <td className="px-3 py-2.5">
                        {row.present_days}/{row.leave_days}/{row.late_marks}
                      </td>
                      <td className="px-3 py-2.5 font-mono">{amount(row.proposed_salary)}</td>
                      <td className="px-3 py-2.5 font-mono">{amount(row.approved_salary)}</td>
                      <td className="px-3 py-2.5 font-mono">{amount(row.paid_amount)}</td>
                      <td className="px-3 py-2.5">
                        <span
                          className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${statusClass(row.status)}`}
                        >
                          {row.status}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {breakdownPaging.total > 0 && (
            <Pagination
              page={breakdownPaging.page}
              totalPages={breakdownPaging.totalPages}
              total={breakdownPaging.total}
              limit={breakdownPaging.pageSize}
              onPageChange={breakdownPaging.setPage}
            />
          )}
        </section>
      )}
      <Dialog open={approvalOpen} onOpenChange={setApprovalOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Approve and pay payroll</DialogTitle>
            <DialogDescription>
              Choose the account that will fund {selected?.reference_number}. The full approved
              payroll will be paid from this account.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <label className="text-sm font-medium">
              Payment method
              <Select
                value={paymentMethod}
                onValueChange={(value) => {
                  setPaymentMethod(value);
                  setPaidFrom('');
                }}
              >
                <SelectTrigger className="mt-1 h-10 w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem
                    value="Cash"
                    className="focus:bg-orange-100 focus:text-orange-950 data-[state=checked]:bg-orange-500 data-[state=checked]:text-white"
                  >
                    Cash
                  </SelectItem>
                  <SelectItem
                    value="Bank Transfer"
                    className="focus:bg-orange-100 focus:text-orange-950 data-[state=checked]:bg-orange-500 data-[state=checked]:text-white"
                  >
                    Bank
                  </SelectItem>
                </SelectContent>
              </Select>
            </label>
            <label className="text-sm font-medium">
              Funding account
              <Select value={paidFrom} onValueChange={setPaidFrom}>
                <SelectTrigger className="mt-1 h-10 w-full">
                  <SelectValue placeholder="Select account" />
                </SelectTrigger>
                <SelectContent>
                  {paymentAccounts.map((account) => (
                    <SelectItem
                      key={account.id}
                      value={account.id}
                      className="focus:bg-orange-100 focus:text-orange-950 data-[state=checked]:bg-orange-500 data-[state=checked]:text-white"
                    >
                      {account.name} · {amount(account.currentBalance)} {account.currency}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <Input
              value={paymentReference}
              onChange={(event) => setPaymentReference(event.target.value)}
              placeholder="Payment reference (optional)"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setApprovalOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button onClick={approveAndPay} disabled={saving || !paidFrom}>
              {saving ? 'Processing…' : 'Approve & Pay'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={rejectOpen} onOpenChange={setRejectOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reject payroll</DialogTitle>
            <DialogDescription>
              Provide a reason for HR before rejecting this payroll request.
            </DialogDescription>
          </DialogHeader>
          <Input
            value={rejectionReason}
            onChange={(event) => setRejectionReason(event.target.value)}
            placeholder="Rejection reason"
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRejectOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={reject}
              disabled={saving || !rejectionReason.trim()}
            >
              {saving ? 'Rejecting…' : 'Reject payroll'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
