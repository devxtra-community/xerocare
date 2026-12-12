'use client';

import { useState } from 'react';
import { CheckCircle2, Circle } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { toast } from 'sonner';

type Row = {
  id: string;
  employee_id: string;
  employee?: { display_id?: string; first_name?: string; last_name?: string; email?: string };
  salary_amount?: number;
  base_salary_snapshot?: number;
  period_start?: string;
  period_end?: string;
  present_days: number;
  leave_days: number;
  late_marks: number;
  proposed_salary?: number;
  approved_salary?: number;
  status: string;
};
type Batch = {
  id: string;
  reference_number: string;
  status: string;
  total_employees: number;
  total_proposed_salary: number;
  total_approved_salary: number;
  total_paid_salary: number;
  period_start: string;
  period_end: string;
  rejection_reason?: string;
  employees: Row[];
};
const monthValue = () => new Date().toISOString().slice(0, 7);

export default function MonthlyPayrollBatch() {
  const [month, setMonth] = useState(monthValue());
  const [start, setStart] = useState(`${monthValue()}-01`);
  const [end, setEnd] = useState(
    new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).toISOString().slice(0, 10),
  );
  const [batch, setBatch] = useState<Batch | null>(null);
  const [loading, setLoading] = useState(false);
  const [employeeSearch, setEmployeeSearch] = useState('');
  const [submitDialogOpen, setSubmitDialogOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const loadDraft = async () => {
    try {
      setLoading(true);
      const [year, payrollMonth] = month.split('-');
      const r = await api.post('/e/payroll/batches/draft', {
        month: Number(payrollMonth),
        year: Number(year),
        period_start: start,
        period_end: end,
      });
      setBatch(r.data.data);
    } catch (e: unknown) {
      toast.error(
        (e as { response?: { data?: { message?: string } } }).response?.data?.message ||
          'Could not prepare payroll',
      );
    } finally {
      setLoading(false);
    }
  };
  const patchRow = async (row: Row, values: Record<string, unknown>) => {
    if (!batch) return;
    try {
      const r = await api.patch(
        `/e/payroll/batches/${batch.id}/employees/${row.employee_id}`,
        values,
      );
      setBatch((old) =>
        old
          ? {
              ...old,
              employees: old.employees.map((item) =>
                item.id === row.id ? { ...item, ...r.data.data } : item,
              ),
            }
          : old,
      );
    } catch (e: unknown) {
      toast.error(
        (e as { response?: { data?: { message?: string } } }).response?.data?.message ||
          'Could not update employee payroll',
      );
    }
  };
  const bulk = async () => {
    if (!batch) return;
    const allMarked =
      batch.employees.length > 0 && batch.employees.every((row) => row.present_days > 0);
    try {
      const r = await api.patch(
        `/e/payroll/batches/${batch.id}/bulk-update`,
        allMarked ? { unmark_all: true } : { mark_all: true },
      );
      setBatch(r.data.data);
      toast.success(allMarked ? 'Unmarked all employees' : 'Marked all branch employees present');
    } catch {
      toast.error(allMarked ? 'Could not unmark all employees' : 'Could not mark all employees');
    }
  };
  const submit = async () => {
    if (!batch || submitting) return;
    try {
      setSubmitting(true);
      const r = await api.post(`/e/payroll/batches/${batch.id}/submit`);
      setBatch((old) => (old ? { ...old, ...r.data.data } : old));
      setSubmitDialogOpen(false);
      toast.success('Payroll submitted to Finance');
    } catch (e: unknown) {
      toast.error(
        (e as { response?: { data?: { message?: string } } }).response?.data?.message ||
          'Submission failed',
      );
    } finally {
      setSubmitting(false);
    }
  };
  const editable = batch?.status === 'DRAFT' || batch?.status === 'REJECTED';
  const updateField = (
    row: Row,
    field:
      | 'period_start'
      | 'period_end'
      | 'present_days'
      | 'leave_days'
      | 'late_marks'
      | 'proposed_salary',
    value: string,
  ) => {
    const nextValue = field.includes('date') ? value : Number(value);
    setBatch((old) =>
      old
        ? {
            ...old,
            employees: old.employees.map((item) =>
              item.id === row.id ? { ...item, [field]: nextValue } : item,
            ),
          }
        : old,
    );
  };
  const dateValue = (value?: string) => (value ? String(value).slice(0, 10) : '');
  const visibleRows =
    batch?.employees.filter((row) => {
      const name =
        `${row.employee?.first_name || ''} ${row.employee?.last_name || ''} ${row.employee?.email || ''} ${row.employee?.display_id || ''}`.toLowerCase();
      return name.includes(employeeSearch.trim().toLowerCase());
    }) || [];
  return (
    <section className="space-y-4 rounded-xl border border-primary/30 bg-card p-4 shadow-sm">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs font-bold">
          Payroll month
          <Input
            type="month"
            value={month}
            onChange={(e) => {
              setMonth(e.target.value);
              setStart(`${e.target.value}-01`);
            }}
            className="mt-1"
          />
        </label>
        <label className="text-xs font-bold">
          Period start
          <Input
            type="date"
            value={start}
            onChange={(e) => setStart(e.target.value)}
            className="mt-1"
          />
        </label>
        <label className="text-xs font-bold">
          Period end
          <Input
            type="date"
            value={end}
            onChange={(e) => setEnd(e.target.value)}
            className="mt-1"
          />
        </label>
        <Button onClick={loadDraft} disabled={loading}>
          {loading ? 'Preparing…' : 'Prepare payroll'}
        </Button>
        {batch && (
          <>
            <Button variant="outline" onClick={bulk} disabled={!editable}>
              {batch.employees.length > 0 && batch.employees.every((row) => row.present_days > 0)
                ? 'Unmark all'
                : 'Mark all'}
            </Button>
            <Button onClick={() => setSubmitDialogOpen(true)} disabled={!editable}>
              Submit payroll
            </Button>
          </>
        )}
      </div>
      {batch && (
        <>
          <div className="grid grid-cols-2 gap-2 rounded-lg bg-muted/40 p-3 text-xs sm:grid-cols-5">
            <div>
              Status: <b>{batch.status}</b>
            </div>
            <div>
              Employees: <b>{batch.total_employees}</b>
            </div>
            <div>
              Proposed: <b>{Number(batch.total_proposed_salary).toLocaleString()}</b>
            </div>
            <div>
              Approved: <b>{Number(batch.total_approved_salary).toLocaleString()}</b>
            </div>
            <div>
              Paid: <b>{Number(batch.total_paid_salary).toLocaleString()}</b>
            </div>
          </div>
          {batch.rejection_reason && (
            <p className="rounded bg-destructive/10 p-2 text-xs text-destructive">
              Finance rejection: {batch.rejection_reason}
            </p>
          )}
          <div className="max-w-sm">
            <Input
              value={employeeSearch}
              onChange={(event) => setEmployeeSearch(event.target.value)}
              placeholder="Search employee name, ID, or email…"
              aria-label="Search payroll employees"
            />
          </div>
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[1160px] text-xs">
              <thead className="bg-muted/60 text-left">
                <tr className="border-b">
                  <th className="w-24 px-3 py-3">ID</th>
                  <th className="min-w-44 px-3 py-3">Employee</th>
                  <th className="w-32 px-3 py-3 text-right">Base salary</th>
                  <th className="w-36 px-3 py-3">Start date</th>
                  <th className="w-36 px-3 py-3">End date</th>
                  <th className="w-24 px-3 py-3 text-center">Present</th>
                  <th className="w-24 px-3 py-3 text-center">Leave</th>
                  <th className="w-24 px-3 py-3 text-center">Late</th>
                  <th className="w-32 px-3 py-3 text-right">Proposed</th>
                  <th className="w-24 px-3 py-3 text-center">Marked</th>
                  <th className="w-24 px-3 py-3 text-center">Status</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => {
                  const marked = row.present_days > 0;
                  return (
                    <tr key={row.id} className="border-b last:border-0">
                      <td className="px-3 py-2 font-medium">
                        {row.employee?.display_id || row.employee_id.slice(0, 8)}
                      </td>
                      <td className="px-3 py-2">
                        {`${row.employee?.first_name || ''} ${row.employee?.last_name || ''}`.trim() ||
                          row.employee?.email}
                      </td>
                      <td className="px-3 py-2 text-right font-medium">
                        {Number(
                          row.base_salary_snapshot ?? row.salary_amount ?? 0,
                        ).toLocaleString()}
                      </td>
                      <td className="px-3 py-2">
                        <Input
                          disabled={!editable}
                          type="date"
                          value={dateValue(row.period_start)}
                          onChange={(e) => updateField(row, 'period_start', e.target.value)}
                          onBlur={(e) => patchRow(row, { period_start: e.target.value })}
                          className="h-8 w-32"
                        />
                      </td>
                      <td className="px-3 py-2">
                        <Input
                          disabled={!editable}
                          type="date"
                          value={dateValue(row.period_end)}
                          onChange={(e) => updateField(row, 'period_end', e.target.value)}
                          onBlur={(e) => patchRow(row, { period_end: e.target.value })}
                          className="h-8 w-32"
                        />
                      </td>
                      {(['present_days', 'leave_days', 'late_marks'] as const).map((field) => (
                        <td key={field} className="px-3 py-2">
                          <Input
                            disabled={!editable}
                            min="0"
                            type="number"
                            value={row[field]}
                            onChange={(e) => updateField(row, field, e.target.value)}
                            onBlur={(e) => patchRow(row, { [field]: Number(e.target.value) })}
                            className="h-8 w-16 text-center"
                          />
                        </td>
                      ))}
                      <td className="px-3 py-2">
                        <Input
                          disabled={!editable}
                          min="0"
                          type="number"
                          value={row.proposed_salary ?? 0}
                          onChange={(e) => updateField(row, 'proposed_salary', e.target.value)}
                          onBlur={(e) => patchRow(row, { proposed_salary: Number(e.target.value) })}
                          className="h-8 w-28 text-right font-semibold"
                        />
                      </td>
                      <td className="px-3 py-2 text-center">
                        <Button
                          variant="ghost"
                          size="icon"
                          disabled={!editable}
                          onClick={() =>
                            patchRow(
                              row,
                              marked ? { unmark_present: true } : { mark_present: true },
                            )
                          }
                          title={marked ? 'Unmark this employee' : 'Mark this employee present'}
                          className="h-8 w-8"
                        >
                          {marked ? (
                            <CheckCircle2 className="h-5 w-5 text-success" />
                          ) : (
                            <Circle className="h-5 w-5 text-muted-foreground" />
                          )}
                        </Button>
                      </td>
                      <td className="px-3 py-2 text-center">
                        <span
                          className={
                            row.status === 'PAID'
                              ? 'font-semibold text-success'
                              : 'font-semibold text-warning'
                          }
                        >
                          {row.status}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
      <AlertDialog open={submitDialogOpen} onOpenChange={setSubmitDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Submit payroll for approval?</AlertDialogTitle>
            <AlertDialogDescription>
              {batch ? (
                <>
                  Submit <strong>{batch.reference_number}</strong> to Finance for approval? You will
                  no longer be able to edit this payroll until Finance responds.
                </>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={submitting}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={submit} disabled={submitting}>
              {submitting ? 'Submitting…' : 'Submit payroll'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
