'use client';

import { useEffect, useState } from 'react';
import api from '@/lib/api';
import { getActiveCurrency } from '@/lib/currency';

type SalaryRecord = {
  id: string;
  month: number;
  year: number;
  period_start: string | null;
  period_end: string | null;
  present_days: number;
  leave_days: number;
  late_marks: number;
  proposed_salary: string | number | null;
  approved_salary: string | number | null;
  paid_amount: string | number;
  paid_date: string | null;
  status: string;
};

const date = (value: string | null) => (value ? new Date(value).toLocaleDateString() : '—');
const amount = (value: string | number | null) =>
  `${getActiveCurrency()} ${Number(value || 0).toLocaleString()}`;

export default function SalaryHistoryPage() {
  const [records, setRecords] = useState<SalaryRecord[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    api
      .get('/e/payroll/my-history')
      .then((response) => setRecords(response.data))
      .finally(() => setLoading(false));
  }, []);
  return (
    <div className="space-y-5 p-6">
      <div>
        <h1 className="text-2xl font-semibold text-primary">Salary History</h1>
        <p className="text-sm text-muted-foreground">
          Your payroll, attendance, leave, and payment details.
        </p>
      </div>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full min-w-[1050px] text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase text-primary">
            <tr>
              <th className="p-3">Month / Year</th>
              <th className="p-3">From</th>
              <th className="p-3">To</th>
              <th className="p-3 text-center">Present</th>
              <th className="p-3 text-center">Leave</th>
              <th className="p-3 text-center">Late</th>
              <th className="p-3 text-right">Proposed</th>
              <th className="p-3 text-right">Paid</th>
              <th className="p-3">Paid date</th>
              <th className="p-3">Status</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={10} className="p-10 text-center text-muted-foreground">
                  Loading salary history…
                </td>
              </tr>
            ) : records.length === 0 ? (
              <tr>
                <td colSpan={10} className="p-10 text-center text-muted-foreground">
                  No salary history yet.
                </td>
              </tr>
            ) : (
              records.map((record) => (
                <tr key={record.id} className="border-t">
                  <td className="p-3 font-medium">
                    {new Date(record.year, record.month - 1).toLocaleString('default', {
                      month: 'long',
                      year: 'numeric',
                    })}
                  </td>
                  <td className="p-3">{date(record.period_start)}</td>
                  <td className="p-3">{date(record.period_end)}</td>
                  <td className="p-3 text-center">{record.present_days}</td>
                  <td className="p-3 text-center">{record.leave_days}</td>
                  <td className="p-3 text-center">{record.late_marks}</td>
                  <td className="p-3 text-right">{amount(record.proposed_salary)}</td>
                  <td className="p-3 text-right">
                    {amount(record.paid_amount || record.approved_salary)}
                  </td>
                  <td className="p-3">{date(record.paid_date)}</td>
                  <td className="p-3">
                    <span
                      className={
                        record.status === 'PAID'
                          ? 'font-medium text-success'
                          : 'font-medium text-warning'
                      }
                    >
                      {record.status}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
