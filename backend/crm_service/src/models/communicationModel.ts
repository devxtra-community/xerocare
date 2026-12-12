import mongoose, { Document, Schema } from 'mongoose';

export enum CommunicationChannel {
  CALL = 'CALL',
  WHATSAPP = 'WHATSAPP',
  EMAIL = 'EMAIL',
}

export enum CommunicationDirection {
  INBOUND = 'INBOUND',
  OUTBOUND = 'OUTBOUND',
}

export interface ICommunicationAttachment {
  name: string;
  mimeType?: string;
  size?: number;
  url?: string;
}

export interface ICommunication extends Document {
  leadId?: string;
  customerId?: string;
  channel: CommunicationChannel;
  direction: CommunicationDirection;
  senderName?: string;
  senderAddress?: string;
  recipientAddress?: string;
  subject?: string;
  content: string;
  messageTimestamp: Date;
  attachments: ICommunicationAttachment[];
  providerMessageId?: string;
  deliveryStatus?: string;
  readStatus?: boolean;
  followUpAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const AttachmentSchema = new Schema<ICommunicationAttachment>(
  {
    name: { type: String, required: true, maxlength: 512 },
    mimeType: { type: String, maxlength: 255 },
    size: { type: Number, min: 0 },
    // A provider/file-storage URL only. Attachment bytes must never be persisted here.
    url: { type: String, maxlength: 4096 },
  },
  { _id: false },
);

const CommunicationSchema = new Schema<ICommunication>(
  {
    leadId: { type: String, index: true },
    customerId: { type: String, index: true },
    channel: {
      type: String,
      enum: Object.values(CommunicationChannel),
      required: true,
      index: true,
    },
    direction: { type: String, enum: Object.values(CommunicationDirection), required: true },
    senderName: { type: String, maxlength: 255 },
    senderAddress: { type: String, maxlength: 320 },
    recipientAddress: { type: String, maxlength: 320 },
    subject: { type: String, maxlength: 998 },
    content: { type: String, required: true, maxlength: 100000 },
    messageTimestamp: { type: Date, required: true, index: true },
    attachments: { type: [AttachmentSchema], default: [] },
    providerMessageId: { type: String, sparse: true, unique: true, index: true },
    deliveryStatus: { type: String, maxlength: 64 },
    readStatus: { type: Boolean },
    followUpAt: { type: Date, index: true },
  },
  { timestamps: true },
);

CommunicationSchema.index({ leadId: 1, messageTimestamp: -1 });
CommunicationSchema.index({ customerId: 1, messageTimestamp: -1 });

export const CommunicationModel = mongoose.model<ICommunication>(
  'Communication',
  CommunicationSchema,
);
