'use client';

import React, { useState, useEffect, useCallback } from 'react';
import Image from 'next/image';
import { Search, Filter, Download, Loader2, Plus, Eye, UserCog } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from 'sonner';
import {
  getAllEmployees,
  deleteEmployee,
  createEmployee,
  updateEmployee,
  Employee,
  EmployeeResponse,
} from '@/lib/employee';

import EmployeeFormDialog from '@/components/AdminDahboardComponents/hrComponents/EmployeeFormDialog';
import DeleteEmployeeDialog from '@/components/AdminDahboardComponents/hrComponents/DeleteEmployeeDialog';
import { useRouter } from 'next/navigation';
import Pagination from '@/components/Pagination';

/**
 * HR Employee Management Component.
 * Comprehensive table for managing employee records with CRUD capabilities.
 * Features:
 * - List all employees with pagination.
 * - Add new employees.
 * - Edit existing employee details.
 * - Enable/Disable employee access (Soft delete).
 * - Filter by Role and Branch.
 */
/**
 * HR Employee Management Table.
 * Provides a comprehensive interface for managing employee records, including
 * adding, editing, enabling/disabling, and filtering by role and branch.
 */
export default function HREmployeeManagementTable() {
  const [searchTerm, setSearchTerm] = useState('');
  const [roleFilter, setRoleFilter] = useState('All');
  const router = useRouter();
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [pagination, setPagination] = useState<EmployeeResponse['pagination']>({
    total: 0,
    page: 1,
    limit: 10,
    totalPages: 0,
  });
  const [isLoading, setIsLoading] = useState(true);
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const [selectedEmployee, setSelectedEmployee] = useState<Employee | null>(null);

  const fetchEmployees = useCallback(
    async (page = 1) => {
      setIsLoading(true);
      try {
        const response = await getAllEmployees(page, pagination.limit, roleFilter);
        if (response.success) {
          setEmployees(response.data.employees);
          setPagination(response.data.pagination);
        }
      } catch {
        toast.error('Failed to load employee details');
      } finally {
        setIsLoading(false);
      }
    },
    [pagination.limit, roleFilter],
  );

  useEffect(() => {
    fetchEmployees(1);
  }, [fetchEmployees]);

  const filteredEmployees = employees.filter((emp) => {
    const fullName = `${emp.first_name || ''} ${emp.last_name || ''}`.toLowerCase();
    const matchesSearch =
      fullName.includes(searchTerm.toLowerCase()) ||
      emp.email?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      emp.display_id?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      emp.phone?.toLowerCase().includes(searchTerm.toLowerCase());
    const matchesRole = roleFilter === 'All' || emp.role === roleFilter;
    return matchesSearch && matchesRole;
  });

  const handleAdd = () => {
    setSelectedEmployee(null);
    setIsFormOpen(true);
  };

  const handleEdit = (emp: Employee) => {
    setSelectedEmployee(emp);
    setIsFormOpen(true);
  };

  const handleDeleteTrigger = (emp: Employee) => {
    setSelectedEmployee(emp);
    setIsDeleteOpen(true);
  };

  const handleFormSubmit = async (formData: FormData) => {
    try {
      let employeeId = selectedEmployee?.id;
      if (selectedEmployee) {
        await updateEmployee(selectedEmployee.id, formData);
        toast.success('Employee updated successfully');
      } else {
        const res = await createEmployee(formData);
        employeeId = res?.data?.id;
        toast.success('Employee created successfully');
      }
      fetchEmployees(pagination.page);
      return { ok: true, employeeId };
    } catch (error: unknown) {
      const err = error as { response?: { data?: { message?: string } } };
      toast.error(err.response?.data?.message || 'Action failed');
      return { ok: false };
    }
  };

  const handleDeleteConfirm = async () => {
    if (!selectedEmployee) return;
    try {
      if (selectedEmployee.status === 'ACTIVE') {
        await deleteEmployee(selectedEmployee.id);
        toast.success('Employee disabled successfully');
      } else {
        const formData = new FormData();
        formData.append('status', 'ACTIVE');
        await updateEmployee(selectedEmployee.id, formData);
        toast.success('Employee enabled successfully');
      }
      fetchEmployees(pagination.page);
    } catch (error: unknown) {
      const err = error as { response?: { data?: { message?: string } } };
      toast.error(err.response?.data?.message || 'Action failed');
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex flex-col sm:flex-row gap-3 w-full sm:w-auto flex-1">
          <div className="relative w-full sm:w-[300px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
            <Input
              placeholder="Search employees..."
              className="pl-11 h-11 text-base bg-card border-primary/30 focus:border-primary/30 focus:ring-4 focus:ring-primary/30 outline-none shadow-sm rounded-xl transition-all w-full"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
            />
          </div>
          <div className="w-full sm:w-[150px]">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  className="w-full h-11 text-base bg-card border-primary/30 focus:ring-primary/30 rounded-xl justify-between px-3"
                >
                  <div className="flex items-center gap-2 truncate">
                    <Filter className="h-5 w-5" />
                    <span className="truncate">Role: {roleFilter}</span>
                  </div>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-40 rounded-xl p-1 bg-card border-border shadow-xl"
              >
                <DropdownMenuItem
                  onClick={() => setRoleFilter('All')}
                  className="rounded-lg focus:bg-accent focus:text-accent-foreground cursor-pointer px-3 py-2"
                >
                  All Roles
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setRoleFilter('MANAGER')}
                  className="rounded-lg focus:bg-accent focus:text-accent-foreground cursor-pointer px-3 py-2"
                >
                  Manager
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setRoleFilter('HR')}
                  className="rounded-lg focus:bg-accent focus:text-accent-foreground cursor-pointer px-3 py-2"
                >
                  HR
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setRoleFilter('EMPLOYEE')}
                  className="rounded-lg focus:bg-accent focus:text-accent-foreground cursor-pointer px-3 py-2"
                >
                  Employee
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setRoleFilter('FINANCE')}
                  className="rounded-lg focus:bg-accent focus:text-accent-foreground cursor-pointer px-3 py-2"
                >
                  Finance
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        <div className="flex items-center gap-2 w-full sm:w-auto">
          <Button
            variant="outline"
            className="h-11 text-base bg-card border-primary/30 focus:ring-primary/30 rounded-xl flex-1 sm:flex-none"
          >
            <Download className="h-5 w-5 mr-2" />
            Export
          </Button>
          <Button
            className="h-11 text-base rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground flex-1 sm:flex-none"
            onClick={handleAdd}
          >
            <Plus className="h-5 w-5 mr-2" />
            Add Employee
          </Button>
          {isLoading && <Loader2 className="h-4 w-4 animate-spin text-primary" />}
        </div>
      </div>

      <div className="bg-card rounded-xl shadow-sm border border-border overflow-hidden">
        <div className="overflow-auto max-h-[560px] relative">
          <Table className="min-w-[900px] w-full text-left">
            <TableHeader className="bg-muted/50 sticky top-0 z-20 shadow-sm">
              <TableRow className="border-b border-border hover:bg-transparent">
                <TableHead className="px-4 py-3 text-xs font-bold text-primary uppercase tracking-wider">
                  Employee ID
                </TableHead>
                <TableHead className="px-4 py-3 text-xs font-bold text-primary uppercase tracking-wider">
                  Name
                </TableHead>
                <TableHead className="px-4 py-3 text-xs font-bold text-primary uppercase tracking-wider">
                  Email
                </TableHead>
                <TableHead className="px-4 py-3 text-xs font-bold text-primary uppercase tracking-wider">
                  Role
                </TableHead>
                <TableHead className="px-4 py-3 text-xs font-bold text-primary uppercase tracking-wider">
                  Status
                </TableHead>
                <TableHead className="px-4 py-3 text-xs font-bold text-primary uppercase tracking-wider text-center">
                  Actions
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="">
              {isLoading ? (
                <TableRow>
                  <TableCell
                    colSpan={6}
                    className="px-3 py-20 text-center text-muted-foreground text-sm italic"
                  >
                    <div className="flex flex-col items-center justify-center gap-2">
                      <Loader2 className="h-8 w-8 animate-spin text-primary/40" />
                      <p>Fetching employee records...</p>
                    </div>
                  </TableCell>
                </TableRow>
              ) : !isLoading && filteredEmployees.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={7}
                    className="px-3 py-20 text-center text-muted-foreground text-sm italic"
                  >
                    No employees found
                  </TableCell>
                </TableRow>
              ) : (
                filteredEmployees.map((emp, index) => (
                  <TableRow
                    key={emp.id}
                    className={`transition-colors h-14 border-b border-border hover:bg-primary/5 ${
                      index % 2 === 0 ? 'bg-card' : 'bg-primary/10'
                    }`}
                  >
                    <TableCell className="px-4 py-2.5 text-sm font-mono text-muted-foreground whitespace-nowrap">
                      {emp.display_id || '---'}
                    </TableCell>
                    <TableCell className="px-4 py-2.5 whitespace-nowrap">
                      <div className="flex items-center gap-3">
                        <div className="h-9 w-9 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold text-xs flex-shrink-0 overflow-hidden relative">
                          {emp.profile_image_url ? (
                            <Image
                              src={emp.profile_image_url}
                              alt=""
                              fill
                              className="object-cover"
                              unoptimized={true}
                            />
                          ) : (
                            (emp.first_name?.[0] || emp.email[0]).toUpperCase()
                          )}
                        </div>
                        <span className="text-sm font-bold text-primary">
                          {emp.first_name} {emp.last_name}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell className="px-4 py-2.5 text-sm text-foreground whitespace-nowrap">
                      {emp.email}
                    </TableCell>
                    <TableCell className="px-4 py-2.5 whitespace-nowrap">
                      <span className="px-2 py-1 rounded-full text-[11px] font-semibold uppercase bg-primary/10 text-primary">
                        {emp.role}
                      </span>
                    </TableCell>
                    <TableCell className="px-4 py-2.5 whitespace-nowrap">
                      <span
                        className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-full text-[11px] font-bold
                        ${
                          emp.status === 'ACTIVE'
                            ? 'bg-success/10 text-success'
                            : 'bg-destructive/10 text-destructive'
                        }`}
                      >
                        <span
                          className={`h-2 w-2 rounded-full ${
                            emp.status === 'ACTIVE' ? 'bg-success' : 'bg-destructive'
                          }`}
                        />
                        {emp.status}
                      </span>
                    </TableCell>
                    <TableCell className="px-4 py-2.5 whitespace-nowrap">
                      <div className="flex items-center justify-center gap-1.5">
                        <Button
                          variant="ghost"
                          className="h-9 w-9 p-0 text-primary hover:text-primary hover:bg-primary/10"
                          onClick={() => router.push(`/hr/employees/${emp.id}`)}
                          title="View Profile"
                        >
                          <Eye className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          title="Enable Access"
                          className={`h-9 w-9 transition-all ${
                            emp.status === 'ACTIVE'
                              ? 'text-muted-foreground cursor-not-allowed'
                              : 'text-muted-foreground hover:text-success hover:bg-success/10'
                          }`}
                          disabled={emp.status === 'ACTIVE'}
                          onClick={() => handleDeleteTrigger(emp)}
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                            <polyline points="22 4 12 14.01 9 11.01" />
                          </svg>
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          title="Disable Access"
                          className={`h-9 w-9 transition-all ${
                            emp.status !== 'ACTIVE'
                              ? 'text-muted-foreground cursor-not-allowed'
                              : 'text-muted-foreground hover:text-destructive hover:bg-destructive/10'
                          }`}
                          disabled={emp.status !== 'ACTIVE'}
                          onClick={() => handleDeleteTrigger(emp)}
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <circle cx="12" cy="12" r="10" />
                            <line x1="15" y1="9" x2="9" y2="15" />
                            <line x1="9" y1="9" x2="15" y2="15" />
                          </svg>
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          title="Edit Details"
                          className="h-9 w-9 text-muted-foreground hover:text-primary hover:bg-primary/5"
                          onClick={() => handleEdit(emp)}
                        >
                          <UserCog className="h-4 w-4" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
        {pagination.totalPages > 1 && (
          <Pagination
            page={pagination.page}
            totalPages={pagination.totalPages}
            total={pagination.total}
            limit={pagination.limit}
            onPageChange={fetchEmployees}
          />
        )}
      </div>

      <EmployeeFormDialog
        open={isFormOpen}
        onOpenChange={setIsFormOpen}
        initialData={selectedEmployee}
        onSubmit={handleFormSubmit}
      />

      <DeleteEmployeeDialog
        open={isDeleteOpen}
        onOpenChange={setIsDeleteOpen}
        employeeName={`${selectedEmployee?.first_name || ''} ${selectedEmployee?.last_name || ''}`}
        employeeStatus={selectedEmployee?.status}
        onConfirm={handleDeleteConfirm}
      />
    </div>
  );
}
