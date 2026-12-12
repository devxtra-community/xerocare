'use client';

import {
  LayoutDashboard,
  UsersRound,
  UserPlus,
  ClipboardList,
  TrendingUp,
  Key,
  FileText,
  LogOut,
  Calendar,
  FileQuestion,
  RotateCcw,
  Bell,
  Award,
  Receipt,
  FileSignature,
  Wrench,
  Repeat,
} from 'lucide-react';
import { useNavCounts } from '@/hooks/useNavCounts';
import { navCountFor, EMPLOYEE_BADGE_OVERRIDES, TECHNICIAN_BADGE_OVERRIDES } from '@/lib/navCounts';
import { NavBadge } from '@/components/ui/NavBadge';

import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from '@/components/ui/sidebar';

import { logout, getUserFromToken } from '@/lib/auth';
import { hasJobAccess, EmployeeJob } from '@/lib/employeeJob';
import { toast } from 'sonner';
import { usePathname } from 'next/navigation';
import { useMemo, useState, useEffect } from 'react';
import { SidebarSearch } from '@/components/ui/SidebarSearch';

const menuItems = [
  {
    title: 'Dashboard',
    icon: LayoutDashboard,
    href: '/employee/dashboard',
    modules: ['*'], // Always accessible
  },
  {
    title: 'Leave',
    icon: Calendar,
    href: '/employee/leave',
    modules: ['*'], // Always accessible
  },
  {
    title: 'My Achievements',
    icon: Award,
    href: '/employee/achievements',
    modules: ['*'], // Always accessible
  },
  {
    title: 'My Expenses',
    icon: Receipt,
    href: '/employee/expenses',
    modules: ['*'], // Always accessible
  },
  {
    title: 'Customers',
    icon: UsersRound,
    href: '/employee/customers',
    modules: ['customers'],
  },
  {
    title: 'Opening Balances',
    icon: FileText,
    href: '/employee/opening-balances',
    modules: ['customers'],
  },
  {
    title: 'Leads',
    icon: UserPlus,
    href: '/employee/leads',
    modules: ['crm'],
  },
  {
    title: 'Orders',
    icon: ClipboardList,
    href: '/employee/orders',
    modules: ['sales', 'rent'],
  },
  {
    title: 'Sales',
    icon: TrendingUp,
    href: '/employee/sales',
    modules: ['sales'], // Only for SALES employees
  },
  {
    title: 'Rent',
    icon: Key,
    href: '/employee/rent',
    modules: ['rent'],
  },
  {
    title: 'Lease',
    icon: FileText,
    href: '/employee/lease',
    modules: ['lease'],
  },
  {
    title: 'Quotations',
    icon: FileQuestion,
    href: '/employee/quotations',
    modules: ['sales', 'rent', 'lease'],
  },
  {
    title: 'Returns',
    icon: RotateCcw,
    href: '/employee/sales/returns',
    modules: ['sales'],
  },
  {
    title: 'Service',
    icon: ClipboardList,
    href: '/employee/service',
    modules: ['service', 'service_desk'],
  },
  {
    title: 'Service Contracts',
    icon: FileText,
    href: '/employee/service/contracts',
    modules: ['service', 'service_desk'],
  },
  {
    title: 'Customer Contracts',
    icon: FileSignature,
    href: '/employee/service/sale-contracts',
    modules: ['service', 'service_desk'],
  },
  {
    title: 'Installation Requests',
    icon: Wrench,
    href: '/employee/service/installation-requests',
    modules: ['service'],
  },
  {
    // Service desk ONLY — deliberately not 'service'. Stages 04-05 of the replacement
    // chain (confirm the machine reached the customer, assign the technician who swaps
    // it) exist on this page and nowhere else, so the help desk needs the link or the
    // chain stalls at UNIT_SELECTED. Technicians do not: they pick their replacement
    // jobs up from the Replacement Requests tab on Installation Requests.
    title: 'Machine Replacements',
    icon: Repeat,
    href: '/employee/service/machine-replacements',
    modules: ['service_desk'],
  },
  {
    title: 'Salary History',
    icon: Receipt,
    href: '/employee/salary-history',
    modules: ['*'],
  },
  {
    title: 'Notifications',
    icon: Bell,
    href: '/employee/notifications',
    modules: ['*'],
  },
];

/**
 * Sidebar navigation for the employee application.
 * Dynamically filters menu items based on the employee's assigned job role and permissions.
 */
export default function EmployeeSidebar({
  initialEmployeeJob = null,
}: {
  initialEmployeeJob?: EmployeeJob | null;
}) {
  const pathname = usePathname();
  const navCounts = useNavCounts();
  const [employeeJob, setEmployeeJob] = useState<EmployeeJob | null | undefined>(
    initialEmployeeJob,
  );
  const [isManager, setIsManager] = useState(false);

  // Get user from JWT token on client-side only
  useEffect(() => {
    const user = getUserFromToken();
    setEmployeeJob(user?.employeeJob);
    setIsManager(user?.role === 'MANAGER');
  }, []);

  // Filter menu items based on employee job
  const allowedMenuItems = useMemo(() => {
    // Branch managers have access to every employee module
    if (isManager) {
      return menuItems;
    }

    if (!employeeJob) {
      // If no job assigned, show only dashboard
      return menuItems.filter((item) => item.modules.includes('*'));
    }

    return menuItems.filter((item) => {
      // Always show items with '*' (like Dashboard)
      if (item.modules.includes('*')) return true;

      // Check if employee's job has access to any of the item's required modules
      return item.modules.some((module) => hasJobAccess(employeeJob as EmployeeJob, module));
    });
  }, [employeeJob, isManager]);

  /**
   * Which queue each sidebar dot watches for THIS employee.
   *
   * The sales titles always take the employee's reading. The Service entry is the one that
   * genuinely differs inside this single sidebar: the help desk triages tickets nobody has
   * claimed, while a technician only cares about the ones assigned to them — so the same
   * menu item has to watch a different queue depending on who is signed in.
   */
  const badgeOverrides = useMemo(() => {
    if (employeeJob === 'SERVICE_TECHNICIAN') {
      return { ...EMPLOYEE_BADGE_OVERRIDES, ...TECHNICIAN_BADGE_OVERRIDES };
    }
    return EMPLOYEE_BADGE_OVERRIDES;
  }, [employeeJob]);

  const handleLogout = async () => {
    try {
      const res = await logout();

      if (!res?.data?.success) {
        toast.error(res?.data?.message);
        return;
      }

      toast.success(res.data.message);
      window.location.href = '/login';
    } catch (error) {
      console.error(error);
      toast.error('Logout failed');
      window.location.href = '/login';
    }
  };

  return (
    <Sidebar collapsible="icon" className="border-none !border-r-0">
      <SidebarHeader className="bg-sidebar">
        <div className="flex items-center gap-3 px-4 py-4">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-sidebar-accent">
            <LayoutDashboard className="h-5 w-5 text-primary" />
          </div>
          <span className="text-base font-semibold text-foreground group-data-[collapsible=icon]:hidden">
            Xerocare
          </span>
        </div>
        <SidebarSearch
          items={allowedMenuItems.map((item) => ({
            title: item.title,
            href: item.href,
            icon: item.icon,
          }))}
        />
      </SidebarHeader>

      <SidebarContent className="bg-sidebar">
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu className="space-y-1 px-2">
              {allowedMenuItems.map((item) => (
                <SidebarMenuItem key={item.title}>
                  <SidebarMenuButton
                    asChild
                    isActive={pathname === item.href}
                    className={`py-2.5 rounded-md ${
                      pathname === item.href
                        ? 'bg-card text-sidebar'
                        : 'hover:bg-card/10 text-sidebar-accent-foreground'
                    }`}
                  >
                    <a href={item.href} className="flex items-center gap-3 px-3">
                      <item.icon className="h-4 w-4" />
                      <span className="font-medium flex-1">{item.title}</span>
                      <NavBadge count={navCountFor(item.title, navCounts, badgeOverrides)} />
                    </a>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>

      <SidebarFooter className="bg-sidebar">
        <SidebarMenu className="px-2">
          <SidebarMenuItem>
            <SidebarMenuButton
              asChild
              className="py-3 hover:bg-destructive/20 hover:text-destructive"
            >
              <button className="flex items-center gap-3 px-3" onClick={handleLogout}>
                <LogOut className="h-4 w-4" />
                Logout
              </button>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
