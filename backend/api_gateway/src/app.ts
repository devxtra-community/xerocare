import './config/env';
import express, { Express, Request, Response } from 'express';
import cors from 'cors';
import compression from 'compression';
import { createProxyMiddleware, fixRequestBody } from 'http-proxy-middleware';
import type { IncomingMessage } from 'http';
import healthRouter from './routes/health';
import { startCustomerConsumer } from './events/consumers/customerUpdatedConsumer';
import invoiceRouter from './routes/invoiceRoutes';
import bankReferenceRouter from './routes/bankReferenceRoutes';
import { getAuditLogs } from './controllers/invoiceController';
import { getProductHistory } from './controllers/productHistoryController';
import { httpLogger } from './middleware/httplogger';
import { logger } from './config/logger';
import { errorHandler } from './middleware/errorHandler';
import {
  globalRateLimiter,
  otpSendLimiter,
  otpVerifyLimiter,
  loginLimiter,
} from './middleware/rateLimitter';
import { authMiddleware } from './middleware/authMiddleware';
import { requireRole } from './middleware/roleMiddleware';
import { requireServiceRole } from './middleware/serviceRoleMiddleware';
import { UserRole } from './constants/userRole';

/*
 * This is the main setup for the API Gateway.
 * Think of the Gateway as the "Front Door" of our system.
 * Every request from a user comes here first, and this door decides where to send it.
 */
const app: Express = express();

/**
 * Trust Proxy setup.
 * This tells our server that it's sitting behind another gatekeeper (like Nginx).
 * It helps our system correctly identify the real IP address of the person visiting.
 */
app.set('trust proxy', 1);

/**
 * Security: Allowed Websites (CORS)
 * This section defines which external websites or addresses are allowed to
 * communicate with our system. We only want our own trusted apps to talk to us.
 */
const CLIENT_URL = process.env.CLIENT_URL;
logger.info(`CORS configured for origin: ${CLIENT_URL}`);

const allowedOrigins = [CLIENT_URL, 'http://localhost:3000', 'http://127.0.0.1:3000'].filter(
  Boolean,
) as string[];

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      const isDev = process.env.NODE_ENV === 'development';
      if (
        allowedOrigins.includes(origin) ||
        (isDev && origin.startsWith('http://localhost:')) ||
        (isDev && origin.startsWith('http://127.0.0.1:')) ||
        // Exact match only — a prefix check would also admit e.g.
        // https://xerocare.apps.mastrovia.com.evil.com
        origin === 'https://xerocare.apps.mastrovia.com'
      ) {
        callback(null, true);
      } else {
        // Do not log a request body, credentials, or cookies here. The origin
        // is sufficient to distinguish a browser CORS rejection from a
        // downstream login/proxy failure.
        logger.warn('CORS origin rejected', { origin });
        callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
  }),
);

/**
 * Performance: Data Squashing (Compression)
 * This makes the information we send back to the user smaller,
 * which makes the app feel faster and saves data.
 */
app.use(compression());
app.use(globalRateLimiter);

/**
 * Activity Log: Record all incoming requests
 * This keeps a log of every time someone tries to talk to our server,
 * which is useful for debugging if something goes wrong.
 */
app.use(httpLogger);

/**
 * Health Check: A simple "Are you alive?" test.
 * This endpoint (/health) is used by our monitoring tools to make sure
 * the server is still running properly.
 */
app.use('/health', healthRouter);

/**
 * Welcome Route: The very base address.
 * Just a simple confirmation that the gateway is up and running.
 */
app.get('/', (_req: Request, res: Response) => {
  res.json({ service: 'api-gateway', status: 'running' });
});

/**
 * Bank/Branch Reference Data: shared, cross-cutting reference lookups for customer
 * and vendor bank-detail forms — not owned by any single domain service.
 */
app.use('/bank-reference', express.json(), bankReferenceRouter);

app.get(
  '/b/audit-logs/:entityId',
  authMiddleware,
  requireRole(UserRole.EMPLOYEE, UserRole.MANAGER, UserRole.FINANCE, UserRole.ADMIN),
  getAuditLogs,
);

/**
 * Safety: Prevention of Automated Attacks (Rate Limiting)
 * We limit how many times someone can try to login or request a password reset
 * in a short period. This prevents hackers from trying thousands of passwords
 * automatically.
 */
app.post('/e/auth/login', loginLimiter);
app.post('/e/admin/login', loginLimiter);
app.post(
  ['/e/auth/login/verify', '/e/auth/forgot-password/verify', '/e/auth/magic-link/verify'],
  otpVerifyLimiter,
);
app.post(['/e/auth/forgot-password', '/e/auth/magic-link'], otpSendLimiter);

/**
 * Traffic Director: Sending requests to the right service.
 * This function creates a "tunnel" to another part of our system.
 * If a request comes in for employees, this tunnel sends it to the Employee Service.
 *
 * @param target - The address of the internal service we want to talk to.
 */
function createServiceProxy(target: string) {
  return createProxyMiddleware({
    target,
    changeOrigin: true,
    pathRewrite: {
      '^/i/': '/',
      '^/b/': '/',
      '^/c/': '/',
      '^/e/': '/',
    },
    proxyTimeout: 60_000, // Wait up to 60 seconds for a response
    timeout: 60_000, // If nothing happens for 60 seconds, close the connection
    secure: false, // Trust our own internal network connections

    on: {
      // Re-send a body that an earlier express.json() already drained.
      //
      // Some paths hit a local gateway router before reaching this proxy — most of all
      // /b/invoices, which is mounted with express.json() so the aggregation routes can
      // read req.body. That parser consumes the request stream for EVERY request under
      // the prefix, including ones the local router has no route for. Those fall through
      // to this proxy, which then forwards a request whose body will never arrive: the
      // upstream service sits waiting for bytes that were already read, and the call
      // hangs until a 60s timeout instead of answering.
      //
      // The symptom is badly misleading — a mistyped or not-yet-proxied POST looks like
      // a frozen server rather than the 404 it actually is. fixRequestBody re-writes the
      // parsed body onto the proxied request, so a consumed stream is restored and the
      // request completes normally. GETs were never affected (no body to consume), which
      // is why this only ever showed up on POST/PUT.
      proxyReq: fixRequestBody,

      // If the destination service is down or doesn't respond, we tell the user.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      error(err: Error, req: IncomingMessage, res: any) {
        logger.error(`Proxy error → ${target}: ${err.message}`, {
          target,
          url: req.url,
          error: err.message,
        });

        if (res && typeof res.headersSent !== 'undefined' && !res.headersSent) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, message: 'Service temporarily unavailable' }));
        }
      },
    },
  });
}

// These are the addresses for the different "departments" in our system.
const EMPLOYEE_SERVICE_URL = process.env.EMPLOYEE_SERVICE_URL as string;
const VENDOR_INVENTORY_SERVICE_URL = process.env.VENDOR_INVENTORY_SERVICE_URL as string;
const BILLING_SERVICE_URL = process.env.BILLING_SERVICE_URL as string;
const CRM_SERVICE_URL = process.env.CRM_SERVICE_URL as string;

/**
 * Pre-Flight Check: Ensure we know where everyone is.
 * Before starting, we make sure we have the addresses for all our internal services.
 */
const requiredEnvVars: Record<string, string> = {
  EMPLOYEE_SERVICE_URL,
  VENDOR_INVENTORY_SERVICE_URL,
  BILLING_SERVICE_URL,
  CRM_SERVICE_URL,
};

for (const [key, value] of Object.entries(requiredEnvVars)) {
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

/**
 * Routing Table: Mapping paths to services.
 * We tell the gateway:
 * - "/e" goes to Employees
 * - "/i" goes to Inventory
 * - "/b" goes to Billing
 * - "/c" goes to CRM (Customer Management)
 */
app.use('/e', createServiceProxy(EMPLOYEE_SERVICE_URL));

// ─── Billing: new sale-workflow endpoints that share /b/invoices prefix ────────
// MUST be registered before the local /b/invoices handler (which runs
// express.json() and consumes the body stream, breaking downstream POSTs).
// Use app.all (route handler) NOT app.use (middleware): app.use strips the
// matched prefix from req.url before passing to the proxy, so the billing
// service would receive "/" instead of "/invoices/:id/contract-agreement".
// app.all preserves req.url, letting the proxy's pathRewrite do its job.
app.all('/b/invoices/:id/contract-agreement', createServiceProxy(BILLING_SERVICE_URL));
app.all(
  '/b/invoices/:id/contract-agreement/sign-employee',
  createServiceProxy(BILLING_SERVICE_URL),
);
app.all(
  '/b/invoices/:id/contract-agreement/sign-customer',
  createServiceProxy(BILLING_SERVICE_URL),
);
app.all(
  '/b/invoices/:id/contract-agreement/sign-customer-upload',
  createServiceProxy(BILLING_SERVICE_URL),
);
app.all(
  '/b/invoices/:id/contract-agreement/signing-token',
  createServiceProxy(BILLING_SERVICE_URL),
);
// The two "send the agreement to the customer" endpoints were never registered here.
// They fell through to the local /b/invoices router below, which parses (and therefore
// drains) the body for every request under the prefix before the fall-through proxy can
// forward it. fixRequestBody papers over that, but only for a body it can re-serialize —
// the senders post a bare `{}`, and the whole path then depends on one helper restoring a
// stream an earlier middleware consumed. Registering them here (like every sibling
// contract-agreement route) forwards them untouched, which is the contract these
// endpoints actually need.
app.all('/b/invoices/:id/contract-agreement/notify/email', createServiceProxy(BILLING_SERVICE_URL));
app.all(
  '/b/invoices/:id/contract-agreement/notify/whatsapp',
  createServiceProxy(BILLING_SERVICE_URL),
);
// Customer acceptance links bypass the local invoice aggregator and stay on the
// public billing handler, where no staff authentication is required.
app.all('/b/invoices/:id/respond', createServiceProxy(BILLING_SERVICE_URL));
app.all('/b/invoices/:id/sale-payments', createServiceProxy(BILLING_SERVICE_URL));
app.all('/b/invoices/:id/installation-request', createServiceProxy(BILLING_SERVICE_URL));

// Contract Renewals. These have to be pass-throughs, not local aggregator routes.
// /ongoing-contracts in particular MUST be matched here: the local router below has no
// route of its own for it, so it fell through to that router's catch-all GET '/:id'
// (getInvoiceById with id="ongoing-contracts"). That handler still proxied to the right
// billing URL and got the correct ARRAY back, then spread it into a single-invoice
// object — `{ ...invoice, employeeName, branchName, ... }` — which turns an array into
// `{ "0": {...}, employeeName: 'Unknown', ... }`. The Contract Renewals page received an
// object where it expected a list and died on `contracts.filter is not a function`.
// The two POSTs below had no local route at all and never reached billing.
app.all('/b/invoices/ongoing-contracts', createServiceProxy(BILLING_SERVICE_URL));
app.all('/b/invoices/:id/renewal-decision', createServiceProxy(BILLING_SERVICE_URL));
app.all('/b/invoices/:id/extend-contract', createServiceProxy(BILLING_SERVICE_URL));

// Card processing fee (MDR) engine — quoting and merchant-agreement administration.
// Proxied straight through: the gateway has no business re-deriving a rate, and the
// quote the form shows must come from the same engine that posts the transaction.
app.all('/b/card-fees/preview', createServiceProxy(BILLING_SERVICE_URL));
app.all('/b/card-fees/settlements', createServiceProxy(BILLING_SERVICE_URL));
app.all('/b/card-fees/rules', createServiceProxy(BILLING_SERVICE_URL));
app.all('/b/card-fees/rules/:id', createServiceProxy(BILLING_SERVICE_URL));

/**
 * Invoice Management: Local Billing Routes
 * These routes handle financial documents (invoices).
 * We process these directly here at the gateway for convenience.
 */
app.use(
  '/b/invoices',
  express.json({ limit: '50mb' }),
  express.urlencoded({ limit: '50mb', extended: true }),
  invoiceRouter,
);

// --- Service Management Module Gateway Routes ---
app.post(
  '/i/service/tickets',
  authMiddleware,
  requireRole(UserRole.ADMIN, UserRole.MANAGER, UserRole.EMPLOYEE),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/tickets',
  authMiddleware,
  requireRole(UserRole.ADMIN, UserRole.MANAGER, UserRole.FINANCE, UserRole.EMPLOYEE),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/tickets/:id',
  authMiddleware,
  requireRole(UserRole.ADMIN, UserRole.MANAGER, UserRole.FINANCE, UserRole.EMPLOYEE),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.put(
  '/i/service/tickets/:id',
  authMiddleware,
  requireServiceRole(['SERVICE_HELP_DESK']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/assign',
  authMiddleware,
  requireServiceRole(['SERVICE_HELP_DESK']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/diagnose',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/quote',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.patch(
  '/i/service/tickets/:id/revise-estimate',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/tickets/:id/revisions',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN', 'SERVICE_HELP_DESK', 'FINANCE']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/customer-approve',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/customer-approve-upload',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/customer-reject',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/start',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/start-diagnosis',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/start-repair',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/pause-repair',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/resume-repair',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/complete',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/extend-validity',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN', 'SERVICE_HELP_DESK', 'FINANCE']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/cancel',
  authMiddleware,
  requireServiceRole([]), // Only ADMIN and MANAGER allowed
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/tickets/:id/quotation-pdf',
  authMiddleware,
  requireServiceRole(['FINANCE', 'SERVICE_HELP_DESK', 'SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/tickets/:id/completion-bill-pdf',
  authMiddleware,
  requireServiceRole(['FINANCE', 'SERVICE_HELP_DESK', 'SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/send-quotation',
  authMiddleware,
  requireServiceRole(['FINANCE', 'SERVICE_HELP_DESK', 'SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/send-completion-bill',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN', 'SERVICE_HELP_DESK']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/tickets/:id/estimates',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN', 'SERVICE_HELP_DESK', 'FINANCE']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/estimates',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/estimates/submit',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/estimates/finance-pending',
  authMiddleware,
  requireRole(UserRole.FINANCE, UserRole.ADMIN, UserRole.MANAGER),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/estimates/:estimateId/approve-finance',
  authMiddleware,
  requireRole(UserRole.FINANCE, UserRole.ADMIN, UserRole.MANAGER),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/estimates/:estimateId/reject-finance',
  authMiddleware,
  requireRole(UserRole.FINANCE, UserRole.ADMIN, UserRole.MANAGER),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/estimates/:estimateId/approve-customer',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/estimates/:estimateId/approve-customer-upload',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/estimates/:estimateId/reject-customer',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/tickets/:id/estimates/revisions',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/estimates/revisions/:revisionId/approve-finance',
  authMiddleware,
  requireRole(UserRole.FINANCE, UserRole.ADMIN, UserRole.MANAGER),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/estimates/revisions/:revisionId/reject-finance',
  authMiddleware,
  requireRole(UserRole.FINANCE, UserRole.ADMIN, UserRole.MANAGER),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/estimates/revisions/:revisionId/approve-customer',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/machines/:serialNumber/context',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN', 'SERVICE_HELP_DESK', 'FINANCE']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/machines/:serialNumber/lifetime-cost',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN', 'SERVICE_HELP_DESK', 'FINANCE']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/machines/:serialNumber/yield-history',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN', 'SERVICE_HELP_DESK', 'FINANCE']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/machines/:serialNumber/analytics',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN', 'SERVICE_HELP_DESK', 'FINANCE']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/machine/:productId/history',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN', 'SERVICE_HELP_DESK', 'FINANCE']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/technicians/:technicianId/performance',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN', 'SERVICE_HELP_DESK', 'FINANCE']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/technicians',
  authMiddleware,
  requireRole(UserRole.ADMIN, UserRole.MANAGER, UserRole.FINANCE, UserRole.EMPLOYEE),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/customers/:customerId/history',
  authMiddleware,
  requireRole(UserRole.ADMIN, UserRole.MANAGER, UserRole.FINANCE, UserRole.EMPLOYEE),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/i/service/contracts',
  authMiddleware,
  requireServiceRole(['SERVICE_HELP_DESK']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/contracts',
  authMiddleware,
  requireServiceRole(['SERVICE_HELP_DESK', 'SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/service/contracts/:id',
  authMiddleware,
  requireServiceRole(['SERVICE_HELP_DESK', 'SERVICE_TECHNICIAN']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.put(
  '/i/service/contracts/:id',
  authMiddleware,
  requireServiceRole(['SERVICE_HELP_DESK']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.delete(
  '/i/service/contracts/:id',
  authMiddleware,
  requireServiceRole(['SERVICE_HELP_DESK']),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.post(
  '/b/service-quotation',
  authMiddleware,
  requireServiceRole(['SERVICE_TECHNICIAN']),
  createServiceProxy(BILLING_SERVICE_URL),
);

// Barcode scan and print endpoints with explicit role checks at the Gateway
app.get(
  '/i/inventory/scan',
  authMiddleware,
  requireRole(UserRole.ADMIN, UserRole.FINANCE, UserRole.MANAGER, UserRole.EMPLOYEE),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/inventory/products/barcode-pdf',
  authMiddleware,
  requireRole(UserRole.ADMIN, UserRole.MANAGER),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);
app.get(
  '/i/inventory/spare-parts/barcode-pdf',
  authMiddleware,
  requireRole(UserRole.ADMIN, UserRole.MANAGER),
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);

app.get(
  ['/i/spareparts/:id/stock', '/i/spare-parts/:id/stock'],
  authMiddleware,
  createServiceProxy(VENDOR_INVENTORY_SERVICE_URL),
);

app.get(
  '/i/products/:id/history',
  authMiddleware,
  requireRole(UserRole.ADMIN, UserRole.FINANCE, UserRole.MANAGER, UserRole.EMPLOYEE),
  getProductHistory,
);

app.use('/i', createServiceProxy(VENDOR_INVENTORY_SERVICE_URL));
app.use('/b', createServiceProxy(BILLING_SERVICE_URL));
app.use('/c', createServiceProxy(CRM_SERVICE_URL));

/**
 * Universal Safety Net: Catch-all for errors.
 * If anything goes wrong anywhere in the gateway, this ensures we
 * send a clean error message back to the user instead of letting the app crash.
 */
app.use(errorHandler);

/**
 * Launch Sequence: Starting the engine.
 * This function connects to our message system (RabbitMQ) first,
 * then starts listening for users on the internet.
 */
async function startServer(): Promise<void> {
  const PORT = process.env.API_GATEWAY_PORT || process.env.PORT || 3001;

  // Let's make sure our internal communication channel is open.
  await startCustomerConsumer();
  logger.info('Customer consumer initialised');

  // Announce where we are sending traffic for debugging purposes.
  logger.info(`Proxying /e → ${EMPLOYEE_SERVICE_URL}`);
  logger.info(`Proxying /i → ${VENDOR_INVENTORY_SERVICE_URL}`);
  logger.info(`Proxying /b → ${BILLING_SERVICE_URL}`);
  logger.info(`Proxying /c → ${CRM_SERVICE_URL}`);

  // Start listening for incoming traffic.
  app.listen(PORT, () => {
    logger.info(`API Gateway running on port ${PORT}`);
  });
}

// Fire up the server!
startServer().catch((err: Error) => {
  logger.error('Fatal error during API Gateway startup', { error: err.message, stack: err.stack });
  process.exit(1);
});
