import api from './api';

export type CommunicationChannel = 'WHATSAPP' | 'EMAIL';
export type CommunicationDirection = 'INBOUND' | 'OUTBOUND';

export interface CommunicationAttachment {
  name: string;
  mimeType?: string;
  size?: number;
  url?: string;
}

export interface Communication {
  _id: string;
  leadId?: string;
  customerId?: string;
  channel: CommunicationChannel;
  direction: CommunicationDirection;
  senderName?: string;
  senderAddress?: string;
  recipientAddress?: string;
  subject?: string;
  content: string;
  messageTimestamp: string;
  attachments: CommunicationAttachment[];
  providerMessageId?: string;
  deliveryStatus?: string;
  readStatus?: boolean;
}

interface CommunicationPage {
  data: Communication[];
  total: number;
  page: number;
  limit: number;
}

const getCommunications = async (
  target: 'leads' | 'customers',
  id: string,
  params: Record<string, string | number | undefined>,
) => {
  const response = await api.get<{ success: boolean; data: CommunicationPage }>(
    `/c/communications/${target}/${id}`,
    { params },
  );
  return response.data.data;
};

export const getLeadCommunications = (
  id: string,
  params: Record<string, string | number | undefined> = {},
) => getCommunications('leads', id, params);
export const getCustomerCommunications = (
  id: string,
  params: Record<string, string | number | undefined> = {},
) => getCommunications('customers', id, params);
