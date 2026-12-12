import { CommunicationModel, ICommunication } from '../models/communicationModel';

export class CommunicationRepository {
  async create(data: Partial<ICommunication>): Promise<ICommunication> {
    return CommunicationModel.create(data);
  }

  async findByProviderMessageId(providerMessageId: string): Promise<ICommunication | null> {
    return CommunicationModel.findOne({ providerMessageId });
  }

  async findForLead(
    leadId: string,
    page: number,
    limit: number,
    channel?: string,
    direction?: string,
  ) {
    const filter: Record<string, unknown> = { leadId };
    if (channel) filter.channel = channel;
    if (direction) filter.direction = direction;
    const [data, total] = await Promise.all([
      CommunicationModel.find(filter)
        .sort({ messageTimestamp: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      CommunicationModel.countDocuments(filter),
    ]);
    return { data, total };
  }

  async findForCustomer(
    customerId: string,
    page: number,
    limit: number,
    channel?: string,
    direction?: string,
  ) {
    const filter: Record<string, unknown> = { customerId };
    if (channel) filter.channel = channel;
    if (direction) filter.direction = direction;
    const [data, total] = await Promise.all([
      CommunicationModel.find(filter)
        .sort({ messageTimestamp: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      CommunicationModel.countDocuments(filter),
    ]);
    return { data, total };
  }

  async attachCustomerToLeadHistory(leadId: string, customerId: string): Promise<void> {
    await CommunicationModel.updateMany(
      { leadId, customerId: { $exists: false } },
      { $set: { customerId } },
    );
  }

  async updateDeliveryStatus(
    providerMessageId: string,
    deliveryStatus: string,
  ): Promise<ICommunication | null> {
    return CommunicationModel.findOneAndUpdate(
      { providerMessageId },
      { $set: { deliveryStatus } },
      { new: true },
    );
  }
}
