import { LeadModel, ILead, LeadStatus } from '../models/leadModel';

export class LeadRepository {
  /**
   * Creates a new lead in the database.
   */
  async createLead(data: Partial<ILead>): Promise<ILead> {
    return await LeadModel.create(data);
  }

  /**
   * Retrieves all leads, optionally filtering by branch or deletion status.
   */
  async findAllLeads(includeDeleted = false, branchId?: string): Promise<ILead[]> {
    const filter: Record<string, unknown> = includeDeleted ? {} : { isDeleted: false };
    if (branchId) {
      filter.branch_id = branchId;
    }
    return await LeadModel.find(filter).sort({ createdAt: -1 });
  }

  /**
   * Finds a lead by ID.
   */
  async findLeadById(id: string): Promise<ILead | null> {
    return await LeadModel.findById(id);
  }

  /**
   * Updates a lead.
   */
  async updateLead(id: string, data: Partial<ILead>): Promise<ILead | null> {
    return await LeadModel.findByIdAndUpdate(id, data, { new: true });
  }

  /**
   * Soft deletes a lead.
   */
  async deleteLead(id: string): Promise<ILead | null> {
    return await this.updateLead(id, { isDeleted: true });
  }

  /**
   * Finds a lead by the customer ID it was converted into.
   */
  async findLeadByCustomerId(customerId: string): Promise<ILead | null> {
    return await LeadModel.findOne({ customerId, isDeleted: false });
  }

  async findActiveByEmail(email: string): Promise<ILead | null> {
    return LeadModel.findOne({ email, isDeleted: false }).sort({ createdAt: -1 });
  }

  async findActiveByPhone(phone: string): Promise<ILead | null> {
    return LeadModel.findOne({ phone, isDeleted: false }).sort({ createdAt: -1 });
  }

  /**
   * Updates a lead's status and optionally links a customer ID.
   */
  async updateLeadStatus(
    id: string,
    status: LeadStatus,
    customerId?: string,
  ): Promise<ILead | null> {
    const updateData: Partial<ILead> = { status };
    if (customerId) {
      updateData.customerId = customerId;
      updateData.isCustomer = true;
    }
    return await this.updateLead(id, updateData);
  }
}
