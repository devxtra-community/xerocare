import React, { useState, useEffect } from 'react';
import api from '@/lib/api';
import { toast } from 'sonner';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Search, Download, Filter, Edit2, Loader2, Plus, History } from 'lucide-react';
import UpdatePayrollDialog from './UpdatePayrollDialog';
import AddPayrollDialog from './AddPayrollDialog';
import HRPayrollHistoryDialog from './HRPayrollHistoryDialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { EMPLOYEE_JOB_LABELS, EmployeeJob } from '@/lib/employeeJob';
import { FINANCE_JOB_LABELS, FinanceJob } from '@/lib/financeJob';
import { usePagination } from '@/hooks/usePagination';
import Pagination from '@/components/Pagination';

export type PayrollRecord = {
  id: string;
  name: string;
  email: string;
  role: string;
  branchName: string;
  department: string;
  salaryPerMonth: string;
  leaveDays: number;
  status: 'PAID' | 'PENDING';
  paidDate: string;
  payrollId?: string;
};

export default function HRPayrollTable({
  data,
  loading,
  onUpdate,
  selectedMonth,
  onMonthChange,
  selectedYear,
  onYearChange,
}: {
  data: PayrollRecord[];
  loading: boolean;
  onUpdate: () => void;
  selectedMonth: number;
  onMonthChange: (month: number) => void;
  selectedYear: number | 'all';
  onYearChange: (year: number | 'all') => void;
}) {
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('All');
  const [roleFilter, setRoleFilter] = useState('All');
  const [departmentFilter, setDepartmentFilter] = useState('');
  const [isUpdateOpen, setIsUpdateOpen] = useState(false);
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [selectedRecord, setSelectedRecord] = useState<PayrollRecord | null>(null);
  const months = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];
  const years = Array.from({ length: 5 }, (_, index) => new Date().getFullYear() - 2 + index);

  const { page, limit, total, setPage, setTotal, totalPages } = usePagination(10);

  const handleEditClick = (record: PayrollRecord) => {
    setSelectedRecord(record);
    setIsUpdateOpen(true);
  };

  const handleAddClick = () => {
    setIsAddOpen(true);
  };

  const handleHistoryClick = (record: PayrollRecord) => {
    setSelectedRecord(record);
    setIsHistoryOpen(true);
  };

  const handleUpdateSubmit = async (id: string, updatedData: Partial<PayrollRecord>) => {
    try {
      const payload = {
        employee_id: id,
        salary_amount: updatedData.salaryPerMonth?.replace(/^[A-Z]{3}\s*/, '').replace(/,/g, ''),
        leave_days: updatedData.leaveDays,
      };

      if (updatedData.payrollId) {
        await api.put(`/e/payroll/${updatedData.payrollId}`, payload);
      } else {
        await api.post('/e/payroll', payload);
      }

      toast.success('Payroll record updated successfully');
      onUpdate();
    } catch (error: unknown) {
      console.error('Error updating payroll:', error);
      const errorMessage =
        error instanceof Error ? error.message : 'Failed to update payroll record';
      const apiError = error as { response?: { data?: { message?: string } } };
      toast.error(apiError.response?.data?.message || errorMessage);
    }
  };

  const getDepartmentLabel = (dept: string) => {
    if (!dept) return 'N/A';
    if (dept === 'HR') return 'HR';
    if (dept === 'Management') return 'Management';
    if (dept === 'Administration') return 'Administration';
    return (
      EMPLOYEE_JOB_LABELS[dept as EmployeeJob] || FINANCE_JOB_LABELS[dept as FinanceJob] || dept
    );
  };

  const filteredData = data.filter((record) => {
    const matchesSearch =
      record.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      record.email.toLowerCase().includes(searchTerm.toLowerCase()) ||
      getDepartmentLabel(record.department).toLowerCase().includes(searchTerm.toLowerCase());
    const matchesStatus = statusFilter === 'All' || record.status === statusFilter;
    const matchesRole = roleFilter === 'All' || record.role === roleFilter;
    const matchesDepartment =
      !departmentFilter || getDepartmentLabel(record.department) === departmentFilter;
    return matchesSearch && matchesStatus && matchesRole && matchesDepartment;
  });

  const allDepartments = Array.from(
    new Set(data.map((record) => getDepartmentLabel(record.department))),
  ).sort();

  useEffect(() => {
    setTotal(filteredData.length);
  }, [filteredData.length, setTotal]);

  const paginatedData = filteredData.slice((page - 1) * limit, page * limit);

  return (
    <div className="space-y-4">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex flex-col sm:flex-row gap-3 w-full sm:w-auto flex-1">
          <div className="relative w-full sm:w-[300px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder="Search by name, department or email..."
              className="pl-10 h-10 bg-card border-primary/30 focus:border-primary/30 focus:ring-4 focus:ring-primary/30 outline-none shadow-sm rounded-xl transition-all w-full"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
            />
          </div>
          <div className="w-full sm:w-[150px]">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  className="w-full h-10 bg-card border-primary/30 focus:ring-primary/30 rounded-xl justify-between px-3"
                >
                  <div className="flex items-center gap-2 truncate">
                    <Filter className="h-4 w-4" />
                    <span className="truncate">Role: {roleFilter}</span>
                  </div>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-40 rounded-xl p-1 bg-card border-border shadow-xl"
              >
                <DropdownMenuItem onClick={() => setRoleFilter('All')}>All Roles</DropdownMenuItem>
                <DropdownMenuItem onClick={() => setRoleFilter('EMPLOYEE')}>
                  Employee
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setRoleFilter('FINANCE')}>
                  Finance
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setRoleFilter('MANAGER')}>
                  Manager
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setRoleFilter('HR')}>HR</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <div className="w-full sm:w-[150px]">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  className="w-full h-10 bg-card border-primary/30 focus:ring-primary/30 rounded-xl justify-between px-3"
                >
                  <div className="flex items-center gap-2 truncate">
                    <Filter className="h-4 w-4" />
                    <span className="truncate">Status: {statusFilter}</span>
                  </div>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-40 rounded-xl p-1 bg-card border-border shadow-xl"
              >
                <DropdownMenuItem onClick={() => setStatusFilter('All')}>
                  All Status
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setStatusFilter('PAID')}>Paid</DropdownMenuItem>
                <DropdownMenuItem onClick={() => setStatusFilter('PENDING')}>
                  Pending
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <div className="w-full sm:w-[150px]">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  className="w-full h-10 bg-card border-primary/30 focus:ring-primary/30 rounded-xl justify-between px-3"
                >
                  <div className="flex items-center gap-2 truncate">
                    <Filter className="h-4 w-4" />
                    <span className="truncate">Dept: {departmentFilter || 'All'}</span>
                  </div>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-48 rounded-xl p-1 bg-card border-border shadow-xl max-h-[300px] overflow-y-auto"
              >
                <DropdownMenuItem onClick={() => setDepartmentFilter('')}>
                  All Departments
                </DropdownMenuItem>
                {allDepartments.map((dept) => (
                  <DropdownMenuItem
                    key={dept}
                    onClick={() => setDepartmentFilter(dept)}
                    className="rounded-lg focus:bg-accent focus:text-accent-foreground cursor-pointer px-3 py-2"
                  >
                    {dept}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <select
            aria-label="Payroll month"
            value={selectedMonth}
            onChange={(event) => onMonthChange(Number(event.target.value))}
            className="h-10 rounded-xl border border-primary/30 bg-card px-3 text-sm font-medium outline-none"
          >
            {months.map((label, index) => (
              <option key={label} value={index + 1}>
                {label}
              </option>
            ))}
          </select>
          <select
            aria-label="Payroll year"
            value={selectedYear === 'all' ? '' : selectedYear}
            onChange={(event) =>
              onYearChange(event.target.value ? Number(event.target.value) : 'all')
            }
            className="h-10 rounded-xl border border-primary/30 bg-card px-3 text-sm font-medium outline-none"
          >
            {years.map((year) => (
              <option key={year} value={year}>
                {year}
              </option>
            ))}
          </select>
        </div>
        <div className="flex items-center gap-2 w-full sm:w-auto">
          <Button
            onClick={handleAddClick}
            className="h-10 bg-primary hover:bg-primary/90 rounded-xl flex-1 sm:flex-none font-bold shadow-sm"
          >
            <Plus className="h-4 w-4 mr-2" />
            Add Salary
          </Button>
          <Button
            variant="outline"
            className="h-10 bg-card border-primary/30 focus:ring-primary/30 rounded-xl flex-1 sm:flex-none"
          >
            <Download className="h-4 w-4 mr-2" />
            Export
          </Button>
        </div>
      </div>

      <div className="bg-card rounded-xl shadow-sm border border-border overflow-hidden">
        <div className="overflow-auto max-h-[500px] relative">
          <Table className="w-full text-left">
            <TableHeader className="bg-muted/50 sticky top-0 z-20 shadow-sm">
              <TableRow className="border-b border-border hover:bg-transparent">
                <TableHead className="px-3 py-2 text-xs font-bold text-primary uppercase tracking-wider whitespace-nowrap">
                  Employee Name
                </TableHead>
                <TableHead className="px-3 py-2 text-xs font-bold text-primary uppercase tracking-wider whitespace-nowrap">
                  Email
                </TableHead>
                <TableHead className="px-3 py-2 text-xs font-bold text-primary uppercase tracking-wider whitespace-nowrap">
                  Role
                </TableHead>
                <TableHead className="px-3 py-2 text-xs font-bold text-primary uppercase tracking-wider whitespace-nowrap">
                  Department
                </TableHead>
                <TableHead className="px-3 py-2 text-xs font-bold text-primary uppercase tracking-wider whitespace-nowrap text-right">
                  Salary / Month
                </TableHead>
                <TableHead className="px-1.5 py-2 text-xs font-bold text-primary uppercase tracking-wider whitespace-nowrap text-center">
                  Leave
                </TableHead>
                <TableHead className="px-3 py-2 text-xs font-bold text-primary uppercase tracking-wider whitespace-nowrap text-center">
                  Status
                </TableHead>
                <TableHead className="px-3 py-2 text-xs font-bold text-primary uppercase tracking-wider whitespace-nowrap">
                  Paid Date
                </TableHead>
                <TableHead className="px-3 py-2 text-xs font-bold text-primary uppercase tracking-wider whitespace-nowrap text-right">
                  Action
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                <TableRow>
                  <TableCell
                    colSpan={9}
                    className="px-3 py-20 text-center text-muted-foreground text-sm italic"
                  >
                    <div className="flex flex-col items-center justify-center gap-2">
                      <Loader2 className="h-8 w-8 animate-spin text-primary/40" />
                      <p>Fetching payroll records...</p>
                    </div>
                  </TableCell>
                </TableRow>
              ) : paginatedData.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={9}
                    className="px-3 py-20 text-center text-muted-foreground text-sm italic"
                  >
                    No payroll records found
                  </TableCell>
                </TableRow>
              ) : (
                paginatedData.map((record, index) => (
                  <TableRow
                    key={record.id}
                    className={`transition-colors h-11 border-b border-border hover:bg-primary/5 ${
                      index % 2 === 0 ? 'bg-card' : 'bg-primary/10'
                    }`}
                  >
                    <TableCell className="px-3 py-1.5 whitespace-nowrap font-medium text-primary capitalize">
                      {record.name}
                    </TableCell>
                    <TableCell className="px-3 py-1.5 text-muted-foreground whitespace-nowrap">
                      {record.email}
                    </TableCell>
                    <TableCell className="px-3 py-1.5 whitespace-nowrap">
                      <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-medium bg-muted text-foreground uppercase">
                        {record.role}
                      </span>
                    </TableCell>
                    <TableCell className="px-3 py-1.5 whitespace-nowrap uppercase text-[10px] font-bold text-primary">
                      {getDepartmentLabel(record.department)}
                    </TableCell>
                    <TableCell className="px-3 py-1.5 font-medium whitespace-nowrap text-right text-primary">
                      {record.salaryPerMonth}
                    </TableCell>
                    <TableCell className="px-3 py-1.5 text-muted-foreground whitespace-nowrap text-center">
                      {record.leaveDays}
                    </TableCell>
                    <TableCell className="px-3 py-1.5 whitespace-nowrap text-center">
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] font-bold
                        ${
                          record.status === 'PAID'
                            ? 'bg-success/10 text-success'
                            : 'bg-warning/10 text-warning'
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${record.status === 'PAID' ? 'bg-success' : 'bg-warning'}`}
                        />
                        {record.status}
                      </span>
                    </TableCell>
                    <TableCell className="px-3 py-1.5 text-muted-foreground whitespace-nowrap">
                      {record.paidDate}
                    </TableCell>
                    <TableCell className="px-3 py-1.5 text-right flex items-center justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-muted-foreground hover:text-primary hover:bg-muted"
                        onClick={() => handleHistoryClick(record)}
                        title="View Payment History"
                      >
                        <History className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-primary hover:text-primary hover:bg-primary/10"
                        onClick={() => handleEditClick(record)}
                        title="Update Current Month"
                      >
                        <Edit2 className="h-4 w-4" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>

        <Pagination
          page={page}
          totalPages={totalPages}
          total={total}
          limit={limit}
          onPageChange={setPage}
        />
      </div>

      <UpdatePayrollDialog
        open={isUpdateOpen}
        onOpenChange={setIsUpdateOpen}
        record={selectedRecord}
        onSubmit={handleUpdateSubmit}
      />

      <AddPayrollDialog
        open={isAddOpen}
        onOpenChange={setIsAddOpen}
        employees={data}
        onSuccess={onUpdate}
      />

      <HRPayrollHistoryDialog
        open={isHistoryOpen}
        onOpenChange={setIsHistoryOpen}
        employeeId={selectedRecord?.id || null}
        employeeName={selectedRecord?.name || null}
      />
    </div>
  );
}
