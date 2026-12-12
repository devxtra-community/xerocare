'use client';

import React, { useState } from 'react';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { Edit, Trash2, User, Mail, Phone, Loader2, FileText, MessageCircle } from 'lucide-react';
import { Lead, deleteLead } from '@/lib/lead';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { usePagination } from '@/hooks/usePagination';
import Pagination from '@/components/Pagination';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { CommunicationHistoryPanel } from './CommunicationHistoryPanel';

interface LeadTableProps {
  leads: Lead[];
  onRefresh: () => void;
  onEdit: (lead: Lead) => void;
}

/**
 * Table displaying a list of leads.
 * Shows contact info, source, status, and allows editing or deleting leads.
 */
export function LeadTable({ leads, onRefresh, onEdit }: LeadTableProps) {
  const [isDeleting, setIsDeleting] = useState<string | null>(null);

  const { page, limit, total, setPage, setTotal, totalPages } = usePagination(10);

  React.useEffect(() => {
    setTotal(leads.length);
  }, [leads.length, setTotal]);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletingLeadId, setDeletingLeadId] = useState<string | null>(null);
  const [historyLead, setHistoryLead] = useState<Lead | null>(null);

  const handleDeleteClick = (id: string) => {
    setDeletingLeadId(id);
    setDeleteOpen(true);
  };

  const executeDelete = async () => {
    if (!deletingLeadId) return;
    try {
      setIsDeleting(deletingLeadId);
      await deleteLead(deletingLeadId);
      toast.success('Lead deleted successfully');
      onRefresh();
    } catch (error) {
      toast.error('Failed to delete lead');
      console.error(error);
    } finally {
      setIsDeleting(null);
      setDeleteOpen(false);
    }
  };

  const paginatedLeads = leads.slice((page - 1) * limit, page * limit);

  return (
    <div className="rounded-2xl bg-card shadow-sm overflow-hidden border p-4">
      <div className="overflow-x-auto mb-4">
        <Table className="min-w-[800px] sm:min-w-full">
          <TableHeader>
            <TableRow className="bg-muted/50">
              <TableHead className="text-primary font-bold whitespace-nowrap">CONTACT</TableHead>
              <TableHead className="text-primary font-bold whitespace-nowrap">SOURCE</TableHead>
              <TableHead className="text-primary font-bold whitespace-nowrap">STATUS</TableHead>
              <TableHead className="text-primary font-bold whitespace-nowrap">DATE</TableHead>
              <TableHead className="text-primary font-bold whitespace-nowrap text-center">
                ACTION
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {paginatedLeads.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center py-12 text-muted-foreground">
                  <FileText className="h-10 w-10 mx-auto mb-2 opacity-20" />
                  No leads found.
                </TableCell>
              </TableRow>
            ) : (
              paginatedLeads.map((lead, index) => (
                <TableRow key={lead._id} className={index % 2 !== 0 ? 'bg-primary/10' : 'bg-card'}>
                  <TableCell>
                    <div className="flex flex-col space-y-1">
                      <span className="font-bold text-primary flex items-center gap-2">
                        <User size={14} className="text-primary" />
                        {lead.name || 'No Name'}
                      </span>
                      {lead.email && (
                        <span className="text-[10px] text-muted-foreground flex items-center gap-2">
                          <Mail size={12} />
                          {lead.email}
                        </span>
                      )}
                      {lead.phone && (
                        <span className="text-[10px] text-muted-foreground flex items-center gap-2">
                          <Phone size={12} />
                          {lead.phone}
                        </span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <span className="inline-flex px-2 py-1 rounded-full text-[10px] font-bold uppercase tracking-wide bg-primary/10 text-primary">
                      {lead.source || 'Direct'}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span
                      className={`inline-flex px-2 py-1 rounded-full text-[10px] font-bold uppercase tracking-wide
                                            ${
                                              lead.status === 'converted'
                                                ? 'bg-success/10 text-success'
                                                : lead.status === 'lost'
                                                  ? 'bg-destructive/10 text-destructive'
                                                  : 'bg-primary/10 text-primary'
                                            }`}
                    >
                      {lead.status}
                    </span>
                  </TableCell>
                  <TableCell className="text-muted-foreground text-xs font-medium whitespace-nowrap">
                    {lead.createdAt &&
                      new Date(lead.createdAt).toLocaleDateString(undefined, {
                        day: '2-digit',
                        month: 'short',
                        year: 'numeric',
                      })}
                  </TableCell>
                  <TableCell className="text-center">
                    <div className="flex items-center justify-center gap-2">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-primary hover:text-primary/80 hover:bg-primary/10"
                        onClick={() => onEdit(lead)}
                      >
                        <Edit className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`View communication history for ${lead.name || 'lead'}`}
                        className="h-8 w-8 text-primary hover:text-primary/80 hover:bg-primary/10"
                        onClick={() => setHistoryLead(lead)}
                      >
                        <MessageCircle className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-destructive hover:text-destructive hover:bg-destructive/10"
                        disabled={isDeleting === lead._id}
                        onClick={() => handleDeleteClick(lead._id)}
                      >
                        {isDeleting === lead._id ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Trash2 className="h-4 w-4" />
                        )}
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {totalPages > 1 && (
        <Pagination
          page={page}
          totalPages={totalPages}
          total={total}
          limit={limit}
          onPageChange={setPage}
        />
      )}
      <ConfirmDialog
        isOpen={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title="Delete Lead"
        description="Are you sure you want to delete this lead? This action cannot be undone."
        type="destructive"
        confirmText="Delete Lead"
        onConfirm={executeDelete}
      />
      <Dialog open={!!historyLead} onOpenChange={(open) => !open && setHistoryLead(null)}>
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Communication History — {historyLead?.name || 'Lead'}</DialogTitle>
          </DialogHeader>
          {historyLead && <CommunicationHistoryPanel target="lead" id={historyLead._id} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}
