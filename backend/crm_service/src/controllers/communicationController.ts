import { NextFunction, Request, Response } from 'express';
import { timingSafeEqual, createHmac } from 'crypto';
import { CommunicationChannel } from '../models/communicationModel';
import { CommunicationService } from '../services/communicationService';
import { AppError } from '../errors/appError';
import { LeadService } from '../services/leadService';
import { CustomerService } from '../services/customerService';

const asText = (value: unknown): string => (typeof value === 'string' ? value : '');
const rawBody = (req: Request): Buffer =>
  Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));

function verifyHmac(
  req: Request,
  secret: string | undefined,
  headerName: string,
  metaFormat = false,
): void {
  if (!secret) throw new AppError('Webhook integration is not configured', 503);
  const supplied = asText(req.headers[headerName.toLowerCase()]).replace(
    metaFormat ? /^sha256=/ : '',
    '',
  );
  const expected = createHmac('sha256', secret).update(rawBody(req)).digest('hex');
  if (
    !supplied ||
    supplied.length !== expected.length ||
    !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
  ) {
    throw new AppError('Invalid webhook signature', 401);
  }
}

function attachmentMetadata(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).map((item) => {
    const itemValue = item as Record<string, unknown>;
    return {
      name: asText(itemValue.name || itemValue.filename) || 'attachment',
      mimeType: asText(itemValue.mimeType || itemValue.type),
      size: typeof itemValue.size === 'number' ? itemValue.size : undefined,
      url: asText(itemValue.url || itemValue.contentUrl),
    };
  });
}

export class CommunicationController {
  private service = new CommunicationService();
  private leads = new LeadService();
  private customers = new CustomerService();

  listLead = async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) throw new AppError('Not authenticated', 401);
      const lead = await this.leads.getLeadById(
        req.params.id as string,
        req.user.userId,
        req.user.role,
      );
      if (req.user.role !== 'ADMIN' && lead.branch_id !== req.user.branchId)
        throw new AppError('Access denied', 403);
      const data = await this.service.listForLead(
        req.params.id as string,
        req.query as Record<string, string | undefined>,
      );
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  };

  listCustomer = async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) throw new AppError('Not authenticated', 401);
      const customer = await this.customers.getCustomerById(req.params.id as string);
      if (req.user.role !== 'ADMIN' && customer.branch_id !== req.user.branchId)
        throw new AppError('Access denied', 403);
      const data = await this.service.listForCustomer(
        req.params.id as string,
        req.query as Record<string, string | undefined>,
      );
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  };

  recordOutbound = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const communication = await this.service.recordOutbound(req.body);
      res.status(201).json({ success: true, data: communication });
    } catch (error) {
      next(error);
    }
  };

  recordManualLead = async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) throw new AppError('Not authenticated', 401);
      const lead = await this.leads.getLeadById(
        req.params.id as string,
        req.user.userId,
        req.user.role,
      );
      if (req.user.role !== 'ADMIN' && lead.branch_id !== req.user.branchId)
        throw new AppError('Access denied', 403);
      const communication = await this.service.recordManualLead(req.params.id as string, req.body);
      res.status(201).json({ success: true, data: communication });
    } catch (error) {
      next(error);
    }
  };

  recordWorkerOutbound = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const secret = process.env.CRM_INTERNAL_WEBHOOK_SECRET;
      if (!secret || req.headers['x-crm-internal-secret'] !== secret)
        throw new AppError('Unauthorized', 401);
      const communication = await this.service.recordOutbound(req.body);
      res.status(201).json({ success: true, data: communication });
    } catch (error) {
      next(error);
    }
  };

  updateDeliveryStatus = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const status = asText(req.body?.deliveryStatus);
      if (!status) throw new AppError('deliveryStatus is required', 400);
      const communication = await this.service.updateDeliveryStatus(
        req.params.providerMessageId as string,
        status,
      );
      res.json({ success: true, data: communication });
    } catch (error) {
      next(error);
    }
  };

  verifyWhatsApp = (req: Request, res: Response) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (
      mode === 'subscribe' &&
      token === process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN &&
      typeof challenge === 'string'
    ) {
      return res.status(200).send(challenge);
    }
    return res.sendStatus(403);
  };

  inboundWhatsApp = async (req: Request, res: Response, next: NextFunction) => {
    try {
      verifyHmac(req, process.env.WHATSAPP_APP_SECRET, 'x-hub-signature-256', true);
      const payload = JSON.parse(rawBody(req).toString('utf8')) as Record<string, unknown>;
      const entries = Array.isArray(payload.entry) ? payload.entry : [];
      for (const entry of entries as Record<string, unknown>[]) {
        for (const change of (Array.isArray(entry.changes) ? entry.changes : []) as Record<
          string,
          unknown
        >[]) {
          const value = change.value as Record<string, unknown> | undefined;
          const contacts = Array.isArray(value?.contacts)
            ? (value!.contacts as Record<string, unknown>[])
            : [];
          const messages = Array.isArray(value?.messages)
            ? (value!.messages as Record<string, unknown>[])
            : [];
          for (const message of messages) {
            const contact = contacts.find((item) => asText(item.wa_id) === asText(message.from));
            const messageType = asText(message.type);
            const text =
              messageType === 'text'
                ? asText((message.text as Record<string, unknown> | undefined)?.body)
                : `[${messageType || 'unsupported'} WhatsApp message]`;
            await this.service.ingestInbound({
              channel: CommunicationChannel.WHATSAPP,
              senderName: asText(
                contact?.profile && (contact.profile as Record<string, unknown>).name,
              ),
              senderAddress: asText(message.from),
              content: text,
              timestamp: message.timestamp
                ? new Date(Number(message.timestamp) * 1000)
                : new Date(),
              providerMessageId: asText(message.id),
            });
          }
        }
      }
      res.sendStatus(200);
    } catch (error) {
      next(error);
    }
  };

  inboundEmail = async (req: Request, res: Response, next: NextFunction) => {
    try {
      verifyHmac(req, process.env.INBOUND_EMAIL_WEBHOOK_SECRET, 'x-webhook-signature');
      const body = JSON.parse(rawBody(req).toString('utf8')) as Record<string, unknown>;
      // Provider-neutral envelope. Map your provider webhook to these fields at the edge.
      await this.service.ingestInbound({
        channel: CommunicationChannel.EMAIL,
        senderName: asText(body.senderName || body.fromName),
        senderAddress: asText(body.senderEmail || body.from),
        subject: asText(body.subject),
        content: asText(body.text || body.textBody || body.html || body.htmlBody),
        timestamp: body.timestamp ? new Date(asText(body.timestamp)) : new Date(),
        providerMessageId: asText(body.providerMessageId || body.messageId),
        attachments: attachmentMetadata(body.attachments),
      });
      res.sendStatus(202);
    } catch (error) {
      next(error);
    }
  };
}
