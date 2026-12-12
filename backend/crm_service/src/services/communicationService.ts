import { AppError } from '../errors/appError';
import { CustomerService } from './customerService';
import { LeadService } from './leadService';
import { LeadRepository } from '../repositories/leadRepository';
import { CommunicationRepository } from '../repositories/communicationRepository';
import {
  CommunicationChannel,
  CommunicationDirection,
  ICommunication,
  ICommunicationAttachment,
} from '../models/communicationModel';

const cleanAddress = (value?: string) => value?.trim().toLowerCase();
const cleanPhone = (value?: string) => value?.replace(/[^\d]/g, '');

export class CommunicationService {
  private communications = new CommunicationRepository();
  private leads = new LeadRepository();
  private leadService = new LeadService();
  private customers = new CustomerService();

  private paging(pageValue?: string, limitValue?: string) {
    const page = Math.max(1, Number.parseInt(pageValue || '1', 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(limitValue || '25', 10) || 25));
    return { page, limit };
  }

  async listForLead(leadId: string, query: Record<string, string | undefined>) {
    const { page, limit } = this.paging(query.page, query.limit);
    const result = await this.communications.findForLead(
      leadId,
      page,
      limit,
      query.channel,
      query.direction,
    );
    return { ...result, page, limit };
  }

  async listForCustomer(customerId: string, query: Record<string, string | undefined>) {
    const { page, limit } = this.paging(query.page, query.limit);
    const result = await this.communications.findForCustomer(
      customerId,
      page,
      limit,
      query.channel,
      query.direction,
    );
    return { ...result, page, limit };
  }

  async recordOutbound(data: Partial<ICommunication>) {
    if (!data.content?.trim()) throw new AppError('Message content is required', 400);
    if (!Object.values(CommunicationChannel).includes(data.channel as CommunicationChannel)) {
      throw new AppError('Invalid communication channel', 400);
    }
    if (data.providerMessageId) {
      const existing = await this.communications.findByProviderMessageId(data.providerMessageId);
      if (existing) return existing;
    }
    let leadId = data.leadId;
    let customerId = data.customerId;
    // Worker-originated notifications identify the recipient, not a CRM record.
    // Resolve it here so the existing send pipeline need not duplicate CRM data.
    if (!leadId && !customerId && data.recipientAddress) {
      const address =
        data.channel === CommunicationChannel.EMAIL
          ? cleanAddress(data.recipientAddress)
          : cleanPhone(data.recipientAddress);
      const customer =
        data.channel === CommunicationChannel.EMAIL
          ? await this.customers.findByEmail(address || '')
          : await this.customers.findByPhone(address || '');
      if (customer) customerId = customer.id;
      else {
        const lead =
          data.channel === CommunicationChannel.EMAIL
            ? await this.leads.findActiveByEmail(address || '')
            : await this.leads.findActiveByPhone(address || '');
        leadId = lead ? String(lead._id) : undefined;
      }
    }
    if (!leadId && !customerId)
      throw new AppError('No CRM lead or customer matches the recipient', 404);
    return this.communications.create({
      ...data,
      leadId,
      customerId,
      direction: CommunicationDirection.OUTBOUND,
      messageTimestamp: data.messageTimestamp || new Date(),
    });
  }

  async recordManualLead(leadId: string, data: Partial<ICommunication>) {
    if (!data.content?.trim()) throw new AppError('Notes are required', 400);
    if (!Object.values(CommunicationChannel).includes(data.channel as CommunicationChannel)) {
      throw new AppError('Invalid communication channel', 400);
    }
    if (!Object.values(CommunicationDirection).includes(data.direction as CommunicationDirection)) {
      throw new AppError('Invalid communication direction', 400);
    }
    const messageTimestamp = data.messageTimestamp ? new Date(data.messageTimestamp) : new Date();
    if (Number.isNaN(messageTimestamp.getTime()))
      throw new AppError('Invalid communication date and time', 400);
    const followUpAt = data.followUpAt ? new Date(data.followUpAt) : undefined;
    if (followUpAt && Number.isNaN(followUpAt.getTime()))
      throw new AppError('Invalid follow-up date', 400);
    return this.communications.create({
      leadId,
      channel: data.channel,
      direction: data.direction,
      subject: data.subject?.trim() || undefined,
      content: data.content.trim(),
      messageTimestamp,
      followUpAt,
      attachments: [],
    });
  }

  async updateDeliveryStatus(providerMessageId: string, status: string) {
    const communication = await this.communications.updateDeliveryStatus(providerMessageId, status);
    if (!communication) throw new AppError('Communication not found', 404);
    return communication;
  }

  async ingestInbound(input: {
    channel: CommunicationChannel;
    senderName?: string;
    senderAddress: string;
    subject?: string;
    content: string;
    timestamp?: Date;
    providerMessageId?: string;
    attachments?: ICommunicationAttachment[];
  }) {
    if (!input.senderAddress || !input.content?.trim())
      throw new AppError('Sender and message content are required', 400);
    if (input.providerMessageId) {
      const existing = await this.communications.findByProviderMessageId(input.providerMessageId);
      if (existing) return { communication: existing, duplicate: true };
    }

    const address =
      input.channel === CommunicationChannel.EMAIL
        ? cleanAddress(input.senderAddress)
        : cleanPhone(input.senderAddress);
    const customer =
      input.channel === CommunicationChannel.EMAIL
        ? await this.customers.findByEmail(address || '')
        : await this.customers.findByPhone(address || '');
    let lead = null;
    if (!customer) {
      lead =
        input.channel === CommunicationChannel.EMAIL
          ? await this.leads.findActiveByEmail(address || '')
          : await this.leads.findActiveByPhone(address || '');
      if (!lead) {
        lead = await this.leadService.createInboundLead({
          name: input.senderName?.trim() || address || 'Inbound contact',
          email: input.channel === CommunicationChannel.EMAIL ? address : undefined,
          phone: input.channel === CommunicationChannel.WHATSAPP ? address : undefined,
          source: input.channel === CommunicationChannel.WHATSAPP ? 'WhatsApp' : 'Email',
        });
      }
    }

    try {
      const communication = await this.communications.create({
        leadId: lead ? String(lead._id) : undefined,
        customerId: customer?.id,
        channel: input.channel,
        direction: CommunicationDirection.INBOUND,
        senderName: input.senderName?.trim(),
        senderAddress: address,
        subject: input.subject?.trim(),
        content: input.content.trim(),
        messageTimestamp: input.timestamp || new Date(),
        providerMessageId: input.providerMessageId,
        attachments: input.attachments || [],
        deliveryStatus: 'RECEIVED',
        readStatus: false,
      });
      return { communication, duplicate: false };
    } catch (error: unknown) {
      if ((error as { code?: number }).code === 11000 && input.providerMessageId) {
        const communication = await this.communications.findByProviderMessageId(
          input.providerMessageId,
        );
        if (communication) return { communication, duplicate: true };
      }
      throw error;
    }
  }

  async preserveLeadHistory(leadId: string, customerId: string) {
    await this.communications.attachCustomerToLeadHistory(leadId, customerId);
  }
}
