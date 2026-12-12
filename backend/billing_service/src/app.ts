import 'reflect-metadata';
import express from 'express';
import './config/env';
import { logger } from './config/logger';
import { errorHandler } from './middlewares/errorHandler';
import { httpLogger } from './middlewares/httpLogger';
import healthRouter from './routes/healthRoutes';
import { connectWithRetry } from './config/dataSource';
import { getRabbitChannel } from './config/rabbitmq';
import invoiceRouter from './routes/invoiceRoutes';
import usageRouter from './routes/usageRoutes';
import paymentRouter from './routes/paymentRoutes';
import openingBalanceRouter from './routes/openingBalanceRoutes';
import { signFileUrls } from './middlewares/signFileUrls';

/**
 * This is the main engine for the Billing Service.
 * This service is responsible for everything related to money:
 * creating bills, tracking usage, and sending invoices to customers.
 */
const app = express();

/**
 * Preparation: Set up the internal tools.
 * - express.json(): Helps the server understand the data customers send to it.
 * - httpLogger: Keeps a diary of who visits the server and why.
 */
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(httpLogger);
// Rewrites stored file keys into loadable (public or signed) URLs on the way out
app.use(signFileUrls);

import creditNoteRouter from './routes/creditNoteRoutes';
import accountsRouter from './routes/accountsRoutes';
import adminAccountsRouter from './routes/adminAccountsRoutes';
import expenseRequestRouter from './routes/expenseRequestRoutes';
import targetRouter from './routes/targetRoutes';
import saleWorkflowRouter from './routes/saleWorkflowRoutes';
import cardProcessingFeeRouter from './routes/cardProcessingFeeRoutes';
import internalPayrollRouter from './routes/internalPayrollRoutes';

/**
 * Routing: Directing users to the right department.
 * - /health: A quick check to see if the service is awake.
 * - /invoices: Everything related to bills and payments.
 * - /usage: Tracks how much of our service a customer has used.
 */
app.use('/health', healthRouter);
app.use('/invoices', invoiceRouter);
app.use('/usage', usageRouter);
app.use('/payments', paymentRouter);
app.use('/opening-balance', openingBalanceRouter);
app.use('/credit-notes', creditNoteRouter);
// expense request routes mount BEFORE /accounts to avoid parseBranchFilter blocking non-finance roles
app.use('/expenses/requests', expenseRequestRouter);
app.use('/internal', internalPayrollRouter);
app.use('/accounts/admin', adminAccountsRouter);
app.use('/accounts', accountsRouter);
app.use('/targets', targetRouter);
app.use('/card-fees', cardProcessingFeeRouter);
app.use('/', saleWorkflowRouter);

/**
 * Safety Net: Handling mistakes.
 * If something goes wrong in any of the departments above, this step
 * ensures we send a polite error message instead of letting the system crash.
 */
app.use(errorHandler);

/**
 * Resilience: Keeping the lights on.
 * These settings ensure that if there's a minor hiccup or a temporary connection
 * problem, the service tries to stay running rather than giving up entirely.
 */
process.on('uncaughtException', (err) => {
  logger.error('Unexpected problem (staying alive):', err);
});
process.on('unhandledRejection', (reason) => {
  logger.error('Request issue (staying alive):', reason);
});

/**
 * Launch Sequence: Starting the Billing Department.
 * This function connects to our database (where we store all the bills)
 * and starts our email sender to keep customers informed.
 */
const startServer = async () => {
  try {
    logger.info('Preparing the Billing Department...');

    // Connect to the memory bank (Database)
    await connectWithRetry();

    // Open the communication channel (RabbitMQ)
    await getRabbitChannel();
    const { startServiceEstimateDecisionOutbox } =
      await import('./services/serviceEstimateDecisionOutbox');
    startServiceEstimateDecisionOutbox();

    // Start Contract Expiry Scheduler
    const { startContractExpiryScheduler, startReminderCronJobs, startTargetFinalizationCron } =
      await import('./services/cron');
    startContractExpiryScheduler();
    startReminderCronJobs();
    startTargetFinalizationCron();

    // Start Exchange Rate Cron (daily at midnight)
    const { startExchangeRateCron } = await import('./services/exchangeRateCron');
    startExchangeRateCron();

    // Share Rent/Lease meter readings already on contracts with each machine's product
    // record (see utils/meterReadingSync).
    const { scheduleAllocatedMeterReadingCatchUp } = await import('./utils/meterReadingSync');
    scheduleAllocatedMeterReadingCatchUp();

    const PORT = process.env.PORT || 3004;

    // Start listening for requests
    app.listen(PORT, () => {
      logger.info(`Billing Department is open and ready on port ${PORT}`);
    });
  } catch (error) {
    logger.error('The Billing Department failed to open:', error);
  }
};

startServer();
