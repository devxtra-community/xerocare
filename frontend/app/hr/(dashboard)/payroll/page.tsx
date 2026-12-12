'use client';

import React, { useState, useEffect } from 'react';
import HRPayrollStats from '@/components/HrComponents/HRPayrollStats';
import HRPayrollTable, { PayrollRecord } from '@/components/HrComponents/HRPayrollTable';
import api from '@/lib/api';
import { toast } from 'sonner';
import { YearSelector } from '@/components/ui/YearSelector';

import { getActiveCurrency } from '@/lib/currency';
import MonthlyPayrollBatch from '@/components/HrComponents/MonthlyPayrollBatch';
export default function PayrollPage() {
  const [data, setData] = useState<PayrollRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const [selectedYear, setSelectedYear] = useState<number | 'all'>(new Date().getFullYear());
  const [selectedMonth, setSelectedMonth] = useState(new Date().getMonth() + 1);

  const fetchPayroll = async () => {
    try {
      setLoading(true);
      const response = await api.get('/e/payroll/summary', {
        params: {
          month: selectedMonth,
          year: selectedYear === 'all' ? new Date().getFullYear() : selectedYear,
        },
      });
      const mappedData: PayrollRecord[] = response.data.map(
        (item: {
          id: string;
          name: string;
          email: string;
          role: string;
          branch_name: string;
          department: string;
          salary: string;
          leave_days: number;
          status: 'PAID' | 'PENDING';
          paid_date: string;
          payroll_id?: string;
        }) => ({
          id: item.id,
          name: item.name,
          email: item.email,
          role: item.role,
          branchName: item.branch_name,
          department: item.department,
          salaryPerMonth: `${getActiveCurrency()} ${parseFloat(item.salary).toLocaleString()}`,
          leaveDays: item.leave_days,
          status: item.status,
          paidDate: item.paid_date ? new Date(item.paid_date).toLocaleDateString() : '-',
          payrollId: item.payroll_id,
        }),
      );
      setData(mappedData);
    } catch (error) {
      console.error('Error fetching payroll:', error);
      toast.error('Failed to fetch payroll data');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchPayroll();
  }, [selectedYear, selectedMonth]);

  return (
    <div className="flex flex-col gap-6 p-6">
      {/* Page Header */}
      <div className="flex items-center justify-between">
        <div className="space-y-1">
          <h1 className="text-xl sm:text-2xl font-medium tracking-tight text-primary">
            Payroll Management
          </h1>
          <p className="text-sm text-muted-foreground font-medium">
            Manage employee salaries and payroll records
          </p>
        </div>
        <YearSelector selectedYear={selectedYear} onYearChange={setSelectedYear} />
      </div>

      {/* Stats Cards */}
      <MonthlyPayrollBatch />
      <HRPayrollStats data={data} loading={loading} />

      {/* Payroll Table */}
      <HRPayrollTable
        data={data}
        loading={loading}
        onUpdate={fetchPayroll}
        selectedMonth={selectedMonth}
        onMonthChange={setSelectedMonth}
        selectedYear={selectedYear}
        onYearChange={setSelectedYear}
      />
    </div>
  );
}
