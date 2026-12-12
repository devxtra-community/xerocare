'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import ProtectedRoute from '@/components/ProtectedRoute';
import { Button } from '@/components/ui/button';
import {
  ArrowLeft,
  Edit,
  Mail,
  Phone,
  MapPin,
  Globe,
  Landmark,
  User,
  Building2,
  Wrench,
  Loader2,
} from 'lucide-react';
import { toast } from 'sonner';
import { getCustomerById, updateCustomer, Customer, CreateCustomerData } from '@/lib/customer';
import { getCustomerServiceHistory, CustomerServiceHistory } from '@/lib/serviceTicket';
import { getAllModels, Model } from '@/lib/model';
import { getServiceContracts, ServiceContract } from '@/lib/serviceContract';
import CustomerFormDialog from '@/components/employeeComponents/CustomerFormDialog';
import {
  ServiceTicketHistoryPanel,
  BillingHistoryPanel,
} from '@/components/employeeComponents/CustomerHistoryPanels';
import {
  MachineAllocation,
  getRentedMachines,
  getLeasedMachines,
  getPurchasedMachines,
  getExternalMachines,
  getContractMachines,
} from '@/lib/machineAllocations';
import { isoToFlag } from '@/lib/countryOptions';
import { getBankCodeLabel } from '@/lib/bankCodeType';
import { CommunicationHistoryPanel } from '@/components/employeeComponents/CommunicationHistoryPanel';

export default function CustomerDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const router = useRouter();
  const { id } = React.use(params);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [history, setHistory] = useState<CustomerServiceHistory | null>(null);
  const [models, setModels] = useState<Model[]>([]);
  const [activeContracts, setActiveContracts] = useState<ServiceContract[]>([]);
  const [loading, setLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);

  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      const [customerRes, historyRes, modelsRes, contractsRes] = await Promise.all([
        getCustomerById(id),
        getCustomerServiceHistory(id),
        getAllModels().catch(() => ({ data: [] as Model[] })),
        getServiceContracts({ customerId: id, status: 'ACTIVE' }).catch(
          () => [] as ServiceContract[],
        ),
      ]);
      setCustomer(customerRes);
      setHistory(historyRes);
      setModels(modelsRes.data);
      setActiveContracts(contractsRes);
    } catch (error) {
      console.error('Failed to load customer:', error);
      setCustomer(null);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (id) fetchData();
  }, [id, fetchData]);

  const handleFormSubmit = async (data: Partial<CreateCustomerData>) => {
    if (!customer) return;
    try {
      // Same fix as EmployeeCustomerTable's handleFormSubmit: forward customerType/
      // vatStatus/exemptionReason (previously dropped here too) and map status ->
      // isActive (the real column — `status` itself isn't a column on Customer).
      await updateCustomer(customer.id, {
        name: data.name,
        email: data.email,
        phone: data.phone,
        address: data.address,
        vatNumber: data.vatNumber,
        vatStatus: data.vatStatus,
        exemptionReason: data.exemptionReason,
        customerType: data.customerType,
        country: data.country,
        stateProvince: data.stateProvince,
        city: data.city,
        bankName: data.bankName,
        bankAccountNumber: data.bankAccountNumber,
        bankAccounts: data.bankAccounts,
        isActive: data.status !== 'INACTIVE',
      });
      toast.success('Customer updated successfully');
      setDialogOpen(false);
      fetchData();
    } catch (error) {
      console.error(error);
      const err = error as { response?: { data?: { message?: string } } };
      toast.error(err.response?.data?.message || 'Failed to update customer');
    }
  };

  if (loading) {
    return (
      <div className="bg-card min-h-full flex items-center justify-center p-6">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (!customer) {
    return (
      <div className="bg-card min-h-full flex flex-col items-center justify-center gap-4 p-6">
        <div className="text-primary font-bold">Customer not found</div>
        <Button onClick={() => router.back()}>Go Back</Button>
      </div>
    );
  }

  const bankAccounts = customer.bankAccounts?.length
    ? customer.bankAccounts
    : customer.bankName || customer.bankAccountNumber
      ? [
          {
            bankName: customer.bankName || '',
            accountHolderName: customer.name,
            accountNumber: customer.bankAccountNumber || '',
            isPrimary: true,
          },
        ]
      : [];

  return (
    <ProtectedRoute requiredModules={['customers']}>
      <div className="bg-card min-h-full p-3 sm:p-4 md:p-6 space-y-4 sm:space-y-6">
        {/* HEADER */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 hover:bg-primary/10"
              onClick={() => router.back()}
            >
              <ArrowLeft className="h-5 w-5 text-primary" />
            </Button>
            <div>
              <h3 className="text-sm sm:text-base md:text-lg font-bold text-primary flex items-center gap-2">
                {customer.name}
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] uppercase font-bold ${
                    customer.isActive
                      ? 'bg-success/10 text-success'
                      : 'bg-destructive/10 text-destructive'
                  }`}
                >
                  {customer.isActive ? 'ACTIVE' : 'INACTIVE'}
                </span>
              </h3>
              <p className="text-xs text-primary font-medium uppercase tracking-wider">
                ID: #{customer.id}
              </p>
            </div>
          </div>
          <Button
            size="sm"
            className="h-8 text-[11px] rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground gap-1.5 font-semibold"
            onClick={() => setDialogOpen(true)}
          >
            <Edit className="h-3.5 w-3.5" /> EDIT PROFILE
          </Button>
        </div>

        {/* MAIN CONTENT */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
          {/* COLUMN 1: PROFILE INFO */}
          <div className="lg:col-span-1 flex flex-col gap-6">
            {/* Contact & Address Card */}
            <div className="bg-card rounded-xl shadow-sm p-4 border border-primary/30">
              <h3 className="text-xs font-bold text-primary uppercase flex items-center gap-2 border-b border-border pb-3 mb-4">
                <User className="h-3.5 w-3.5 text-primary" /> Contact Profile
              </h3>
              <div className="space-y-4">
                <div className="flex items-start gap-3">
                  <div className="p-2 bg-primary/10 rounded-lg">
                    <Mail className="h-4 w-4 text-primary" />
                  </div>
                  <div>
                    <p className="text-[10px] text-muted-foreground uppercase font-bold tracking-wider">
                      Email
                    </p>
                    <p className="text-xs font-semibold text-foreground">
                      {customer.email || 'N/A'}
                    </p>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <div className="p-2 bg-primary/10 rounded-lg">
                    <Phone className="h-4 w-4 text-primary" />
                  </div>
                  <div>
                    <p className="text-[10px] text-muted-foreground uppercase font-bold tracking-wider">
                      Phone
                    </p>
                    <p className="text-xs font-semibold text-foreground">
                      {customer.phone || 'N/A'}
                    </p>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <div className="p-2 bg-primary/10 rounded-lg">
                    <MapPin className="h-4 w-4 text-primary" />
                  </div>
                  <div>
                    <p className="text-[10px] text-muted-foreground uppercase font-bold tracking-wider">
                      Address
                    </p>
                    <p className="text-xs font-semibold text-foreground leading-relaxed">
                      {customer.address || 'N/A'}
                    </p>
                    {(customer.stateProvince || customer.city) && (
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        {[customer.city, customer.stateProvince].filter(Boolean).join(', ')}
                      </p>
                    )}
                  </div>
                </div>
                {customer.country && (
                  <div className="flex items-start gap-3">
                    <div className="p-2 bg-primary/10 rounded-lg">
                      <Globe className="h-4 w-4 text-primary" />
                    </div>
                    <div>
                      <p className="text-[10px] text-muted-foreground uppercase font-bold tracking-wider">
                        Country
                      </p>
                      <p className="text-xs font-semibold text-foreground">
                        {isoToFlag(customer.country)} {customer.country}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Business & Tax Card */}
            <div className="bg-card rounded-xl shadow-sm p-4 border border-primary/30">
              <h3 className="text-xs font-bold text-primary uppercase flex items-center gap-2 border-b border-border pb-3 mb-4">
                <Building2 className="h-3.5 w-3.5 text-primary" /> Business & Tax
              </h3>
              <div className="bg-primary/10 p-3 rounded-lg border border-primary/30">
                <p className="text-[10px] text-primary uppercase font-bold tracking-wider">
                  VAT Number
                </p>
                <p className="text-sm font-bold text-primary">{customer.vatNumber || 'N/A'}</p>
              </div>
            </div>

            {/* Bank Accounts Card */}
            <div className="bg-card rounded-xl shadow-sm p-4 border border-primary/30">
              <h3 className="text-xs font-bold text-primary uppercase flex items-center gap-2 border-b border-border pb-3 mb-4">
                <Landmark className="h-3.5 w-3.5 text-primary" /> Bank Accounts
                <span className="ml-auto text-[10px] font-normal text-muted-foreground normal-case">
                  {bankAccounts.length} account{bankAccounts.length !== 1 ? 's' : ''}
                </span>
              </h3>
              {bankAccounts.length === 0 ? (
                <p className="text-xs text-muted-foreground italic">
                  No bank accounts on file. Edit customer to add.
                </p>
              ) : (
                <div className="space-y-2">
                  {bankAccounts.map((acc, i) => (
                    <div
                      key={i}
                      className={`p-3 rounded-xl border ${acc.isPrimary ? 'border-primary/30 bg-primary/10' : 'border-border bg-muted/40'}`}
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-xs font-bold text-foreground">{acc.bankName}</span>
                        {acc.isPrimary && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-primary/10 text-primary uppercase tracking-wide">
                            Primary
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-muted-foreground">{acc.accountHolderName}</p>
                      <p className="text-[11px] font-mono font-semibold text-foreground mt-0.5">
                        {acc.accountNumber}
                      </p>
                      {(acc.swiftCode || acc.iban || acc.address || acc.routingNumber) && (
                        <div className="flex flex-wrap gap-x-3 mt-1">
                          {acc.swiftCode && (
                            <span className="text-[10px] text-muted-foreground">
                              SWIFT:{' '}
                              <span className="font-mono text-foreground">{acc.swiftCode}</span>
                            </span>
                          )}
                          {acc.iban && (
                            <span className="text-[10px] text-muted-foreground">
                              {getBankCodeLabel(acc.bankCountry)}:{' '}
                              <span className="font-mono text-foreground">{acc.iban}</span>
                            </span>
                          )}
                          {acc.address && (
                            <span className="text-[10px] text-muted-foreground">
                              Address: <span className="text-foreground">{acc.address}</span>
                            </span>
                          )}
                          {acc.routingNumber && (
                            <span className="text-[10px] text-muted-foreground">
                              Routing:{' '}
                              <span className="font-mono text-foreground">{acc.routingNumber}</span>
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* COLUMN 2 & 3: MACHINES + HISTORY */}
          <div className="lg:col-span-2 flex flex-col gap-6">
            {/* Assigned Machines Card */}
            {(() => {
              const machines: MachineAllocation[] = [
                ...getRentedMachines(history, models),
                ...getLeasedMachines(history, models),
                ...getPurchasedMachines(history, models),
                ...getContractMachines(history, models),
                ...getExternalMachines(history, activeContracts),
              ];
              const typeBadgeClass: Record<string, string> = {
                RENT: 'bg-primary/10 text-primary',
                LEASE: 'bg-lease/10 text-lease',
                SALE: 'bg-success/10 text-success',
                AMC: 'bg-primary/10 text-primary',
                FSMA: 'bg-primary/10 text-primary',
                SMA: 'bg-primary/10 text-primary',
                EXTERNAL: 'bg-muted text-foreground',
              };
              return (
                <div className="bg-card rounded-xl shadow-sm p-4 border border-primary/30">
                  <h3 className="text-xs font-bold text-primary uppercase flex items-center gap-2 border-b border-border pb-3 mb-4">
                    <Wrench className="h-3.5 w-3.5 text-primary" /> Assigned Machines
                    <span className="ml-auto text-[10px] font-normal text-muted-foreground normal-case">
                      {machines.length} machine{machines.length !== 1 ? 's' : ''}
                    </span>
                  </h3>
                  {machines.length === 0 ? (
                    <p className="text-xs text-muted-foreground italic">
                      No machines assigned to this customer.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {machines.map((m, idx) => {
                        const showWarranty = m.type === 'LEASE' || m.type === 'SALE';
                        const showContractDate =
                          ['RENT', 'AMC', 'FSMA', 'SMA'].includes(m.type) ||
                          (m.type === 'EXTERNAL' && !!m.contractType);
                        return (
                          <div
                            key={`${m.type}-${m.id}-${idx}`}
                            className="p-3 rounded-xl border border-border bg-muted/40 flex items-center justify-between gap-3"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <p className="text-xs font-bold text-foreground truncate">
                                  {m.brandName ? `${m.brandName} — ` : ''}
                                  {m.modelName}
                                </p>
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 ${
                                    typeBadgeClass[m.type] || 'bg-muted text-foreground'
                                  }`}
                                >
                                  {m.type === 'EXTERNAL' && m.contractType
                                    ? `EXTERNAL · ${m.contractType}`
                                    : m.type}
                                </span>
                              </div>
                              <p className="text-[11px] font-mono text-muted-foreground">
                                SN: {m.serialNumber}
                              </p>
                            </div>
                            <div className="text-right shrink-0">
                              {showWarranty && (
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                    m.isUnderWarranty
                                      ? 'bg-success/10 text-success'
                                      : 'bg-muted text-muted-foreground'
                                  }`}
                                >
                                  {m.isUnderWarranty ? m.remainingTime : 'Warranty Expired'}
                                </span>
                              )}
                              {!showWarranty && showContractDate && m.effectiveTo && (
                                <span className="text-[10px] text-muted-foreground font-medium">
                                  Until {new Date(m.effectiveTo).toLocaleDateString()}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <ServiceTicketHistoryPanel tickets={history?.tickets} />
              <BillingHistoryPanel
                billingHistory={history?.billingHistory}
                tickets={history?.tickets}
              />
            </div>
            <CommunicationHistoryPanel target="customer" id={customer.id} />
          </div>
        </div>
      </div>

      <CustomerFormDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        customer={customer}
        onSubmit={handleFormSubmit}
      />
    </ProtectedRoute>
  );
}
