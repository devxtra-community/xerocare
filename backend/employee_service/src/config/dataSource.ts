import './env';
import 'reflect-metadata';
import { DataSource } from 'typeorm';

import { Admin } from '../entities/adminEntities';
import { Employee } from '../entities/employeeEntities';
import { Auth } from '../entities/authEntities';

import { Branch } from '../entities/branchEntity';
import { LeaveApplication } from '../entities/leaveApplicationEntity';
import { Payroll } from '../entities/payrollEntity'; // [x] Define `Payroll` entity
import { PayrollBatch } from '../entities/payrollBatchEntity';
import { Notification } from '../entities/notificationEntity';
import { LateMark } from '../entities/lateMarkEntity';
import { EmployeeDocument } from '../entities/employeeDocumentEntity';

import { logger } from './logger';
import { seedAdmin } from '../utils/seedAdmin';
import { AddNotificationEventId1791763260000 } from '../migrations/1791763260000-AddNotificationEventId';
import { RepairNotificationEventId1791763260001 } from '../migrations/1791763260001-RepairNotificationEventId';

const EMPLOYEE_DB_POOL_MAX = Number(process.env.EMPLOYEE_DB_POOL_MAX) || 10;

export const Source = new DataSource({
  type: 'postgres',
  url: process.env.EMPLOYEE_DATABASE_URL,
  ssl: process.env.EMPLOYEE_DATABASE_URL?.includes('neon.tech')
    ? { rejectUnauthorized: false }
    : false,
  synchronize: false,
  entities: [
    Admin,
    Employee,
    Auth,
    Branch,
    LeaveApplication,
    Payroll,
    PayrollBatch,
    Notification,
    LateMark,
    EmployeeDocument,
  ],
  migrations: [AddNotificationEventId1791763260000, RepairNotificationEventId1791763260001],
  migrationsTableName: 'employee_service_migrations',
  // A pool of 1 serializes every concurrent DB-backed request onto a single
  // connection — invoice-list enrichment alone fans out one employee lookup
  // per unique creator per page, and those all queue up behind this one slot.
  // billing_service hit the identical failure (see its dataSource.ts) before
  // this was made configurable there; mirroring that fix here.
  poolSize: EMPLOYEE_DB_POOL_MAX,
  extra: {
    max: EMPLOYEE_DB_POOL_MAX,
    min: 0,
    connectionTimeoutMillis: 5000,
    keepAlive: true,
    idleTimeoutMillis: 30000,
    statement_timeout: 10000,
  },
});

export const connectWithRetry = async (initialDelayMs = 2000): Promise<DataSource> => {
  let attempt = 1;
  let delay = initialDelayMs;

  while (true) {
    try {
      if (!Source.isInitialized) {
        logger.info(`Attempting database connection (Attempt ${attempt})...`);
        await Source.initialize();
        logger.info('Database connected successfully.');

        // `migrations` only registers migration classes with TypeORM; it does not
        // execute them.  Without this call an existing database is left behind
        // whenever an entity gains a column.  In particular, Notification now
        // selects event_id and the dashboard header's GET /notifications/my would
        // fail with "column Notification.event_id does not exist".
        await Source.runMigrations({ transaction: 'each' });
        logger.info('Employee service database migrations are up to date.');

        // Fresh database (no admin table yet): create the schema from entities.
        const adminTable = await Source.query(`SELECT to_regclass('public.admin') AS tbl;`);
        if (!adminTable[0].tbl) {
          logger.info('Fresh database — creating schema from entities via synchronize...');
          await Source.synchronize();
          logger.info('Schema created from entities.');
        }

        // Run SQL migration to add job values to employee job enums if they don't exist
        try {
          await Source.query(`
            CREATE TABLE IF NOT EXISTS payroll_batches (
              id UUID PRIMARY KEY DEFAULT gen_random_uuid(), reference_number VARCHAR(64) UNIQUE NOT NULL,
              branch_id VARCHAR NOT NULL, month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12), year INTEGER NOT NULL,
              period_start DATE NOT NULL, period_end DATE NOT NULL, status VARCHAR(24) NOT NULL DEFAULT 'DRAFT',
              total_employees INTEGER NOT NULL DEFAULT 0, total_proposed_salary NUMERIC(12,2) NOT NULL DEFAULT 0,
              total_approved_salary NUMERIC(12,2) NOT NULL DEFAULT 0, total_paid_salary NUMERIC(12,2) NOT NULL DEFAULT 0,
              submitted_by UUID NULL, submitted_at TIMESTAMPTZ NULL, approved_by UUID NULL, approved_at TIMESTAMPTZ NULL,
              rejected_by UUID NULL, rejected_at TIMESTAMPTZ NULL, rejection_reason TEXT NULL,
              audit_history JSONB NOT NULL DEFAULT '[]', "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(), "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
              CONSTRAINT uq_payroll_batches_branch_month_year UNIQUE(branch_id, month, year)
            );
            ALTER TABLE payrolls
              ADD COLUMN IF NOT EXISTS batch_id UUID NULL, ADD COLUMN IF NOT EXISTS period_start DATE NULL,
              ADD COLUMN IF NOT EXISTS period_end DATE NULL, ADD COLUMN IF NOT EXISTS present_days INTEGER NOT NULL DEFAULT 0,
              ADD COLUMN IF NOT EXISTS late_marks INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS system_leave_days INTEGER NOT NULL DEFAULT 0,
              ADD COLUMN IF NOT EXISTS system_late_marks INTEGER NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS base_salary_snapshot NUMERIC(12,2) NULL,
              ADD COLUMN IF NOT EXISTS proposed_salary NUMERIC(12,2) NULL, ADD COLUMN IF NOT EXISTS approved_salary NUMERIC(12,2) NULL,
              ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(12,2) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ NULL,
              ADD COLUMN IF NOT EXISTS approved_by UUID NULL, ADD COLUMN IF NOT EXISTS payment_method VARCHAR NULL,
              ADD COLUMN IF NOT EXISTS payment_reference VARCHAR NULL, ADD COLUMN IF NOT EXISTS paid_by UUID NULL;
            CREATE INDEX IF NOT EXISTS idx_payrolls_batch_id ON payrolls(batch_id);
            CREATE INDEX IF NOT EXISTS idx_payroll_batches_status ON payroll_batches(status);
          `);
          logger.info('Guaranteed payroll batch and snapshot schema exists.');
        } catch (err) {
          logger.error('Failed to migrate payroll batch schema:', err);
          throw err;
        }

        try {
          await Source.query(`
            DO $$
            BEGIN
              -- employee_employee_job_enum
              IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'employee_employee_job_enum') THEN
                IF NOT EXISTS (
                  SELECT 1 FROM pg_type t 
                  JOIN pg_enum e ON t.oid = e.enumtypid 
                  WHERE t.typname = 'employee_employee_job_enum' AND e.enumlabel = 'SERVICE_HELP_DESK'
                ) THEN
                  ALTER TYPE "employee_employee_job_enum" ADD VALUE 'SERVICE_HELP_DESK';
                END IF;
                IF NOT EXISTS (
                  SELECT 1 FROM pg_type t 
                  JOIN pg_enum e ON t.oid = e.enumtypid 
                  WHERE t.typname = 'employee_employee_job_enum' AND e.enumlabel = 'SERVICE_TECHNICIAN'
                ) THEN
                  ALTER TYPE "employee_employee_job_enum" ADD VALUE 'SERVICE_TECHNICIAN';
                END IF;
              END IF;

              -- employees_employee_job_enum
              IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'employees_employee_job_enum') THEN
                IF NOT EXISTS (
                  SELECT 1 FROM pg_type t 
                  JOIN pg_enum e ON t.oid = e.enumtypid 
                  WHERE t.typname = 'employees_employee_job_enum' AND e.enumlabel = 'SERVICE_HELP_DESK'
                ) THEN
                  ALTER TYPE "employees_employee_job_enum" ADD VALUE 'SERVICE_HELP_DESK';
                END IF;
                IF NOT EXISTS (
                  SELECT 1 FROM pg_type t 
                  JOIN pg_enum e ON t.oid = e.enumtypid 
                  WHERE t.typname = 'employees_employee_job_enum' AND e.enumlabel = 'SERVICE_TECHNICIAN'
                ) THEN
                  ALTER TYPE "employees_employee_job_enum" ADD VALUE 'SERVICE_TECHNICIAN';
                END IF;
              END IF;
            END
            $$;
          `);
          logger.info(
            "Checked/updated job enums to include 'SERVICE_HELP_DESK' and 'SERVICE_TECHNICIAN'",
          );
        } catch (err) {
          logger.warn('Could not alter job enums:', err);
        }

        // Retire the standalone TECHNICIAN job. It only ever granted the 'reading'
        // module (meter entry for Rent/Lease) while SERVICE_TECHNICIAN granted
        // 'service'; the two are now one job that holds both. Postgres cannot drop a
        // value from an enum, so the type has to be rebuilt: move every row off
        // TECHNICIAN first, then swap the column onto a type that no longer has it.
        //
        // Failures here are fatal rather than warned past — leaving the enum with a
        // value the application no longer knows means HR can still pick a job that
        // grants nothing, and the fix gets silently skipped on every later boot.
        try {
          await Source.query(`
            DO $$
            DECLARE
              t record;
              col record;
              new_labels text;
              old_type text;
            BEGIN
              FOR t IN
                SELECT ty.typname
                  FROM pg_type ty
                 WHERE ty.typname IN ('employee_employee_job_enum', 'employees_employee_job_enum')
                   AND EXISTS (
                     SELECT 1 FROM pg_enum e
                      WHERE e.enumtypid = ty.oid AND e.enumlabel = 'TECHNICIAN'
                   )
              LOOP
                -- A column default would still reference the old type after the swap.
                -- employee_job has none; fail loudly rather than corrupt one silently.
                IF EXISTS (
                  SELECT 1
                    FROM information_schema.columns c
                   WHERE c.udt_name = t.typname AND c.column_default IS NOT NULL
                ) THEN
                  RAISE EXCEPTION 'Cannot rebuild %: a column using it has a default', t.typname;
                END IF;

                FOR col IN
                  SELECT c.table_schema, c.table_name, c.column_name
                    FROM information_schema.columns c
                   WHERE c.udt_name = t.typname
                LOOP
                  EXECUTE format(
                    'UPDATE %I.%I SET %I = %L WHERE %I = %L',
                    col.table_schema, col.table_name, col.column_name,
                    'SERVICE_TECHNICIAN', col.column_name, 'TECHNICIAN'
                  );
                END LOOP;

                -- Rebuild from the type's own labels so no other value is lost.
                SELECT string_agg(quote_literal(e.enumlabel), ',' ORDER BY e.enumsortorder)
                  INTO new_labels
                  FROM pg_enum e
                  JOIN pg_type ty ON ty.oid = e.enumtypid
                 WHERE ty.typname = t.typname AND e.enumlabel <> 'TECHNICIAN';

                old_type := t.typname || '_old';
                EXECUTE format('ALTER TYPE %I RENAME TO %I', t.typname, old_type);
                EXECUTE format('CREATE TYPE %I AS ENUM (%s)', t.typname, new_labels);

                FOR col IN
                  SELECT c.table_schema, c.table_name, c.column_name
                    FROM information_schema.columns c
                   WHERE c.udt_name = old_type
                LOOP
                  EXECUTE format(
                    'ALTER TABLE %I.%I ALTER COLUMN %I TYPE %I USING %I::text::%I',
                    col.table_schema, col.table_name, col.column_name,
                    t.typname, col.column_name, t.typname
                  );
                END LOOP;

                EXECUTE format('DROP TYPE %I', old_type);
              END LOOP;
            END
            $$;
          `);
          logger.info("Retired the 'TECHNICIAN' job; existing holders moved to SERVICE_TECHNICIAN");
        } catch (err) {
          logger.error("Failed to retire the 'TECHNICIAN' job enum value:", err);
          throw err;
        }

        // notifications.employee_id was created as a real FK to employee(id) by an
        // earlier synchronize() run, but it's a recipient ID that must also accept
        // Admin IDs (a separate table, not an Employee row) — every notifyAdmins
        // broadcast insert was silently failing on this constraint. Drop it;
        // notificationEntity.ts's relation no longer recreates it on fresh syncs.
        try {
          await Source.query(`
            DO $$
            DECLARE
              fk_name text;
            BEGIN
              SELECT tc.constraint_name INTO fk_name
              FROM information_schema.table_constraints tc
              JOIN information_schema.key_column_usage kcu
                ON tc.constraint_name = kcu.constraint_name
              WHERE tc.constraint_type = 'FOREIGN KEY'
                AND tc.table_name = 'notifications'
                AND kcu.column_name = 'employee_id'
              LIMIT 1;

              IF fk_name IS NOT NULL THEN
                EXECUTE format('ALTER TABLE notifications DROP CONSTRAINT %I', fk_name);
              END IF;
            END
            $$;
          `);
          logger.info(
            'Guaranteed notifications.employee_id has no FK constraint (Admin recipients allowed).',
          );
        } catch (err) {
          logger.warn('Could not drop notifications employee_id FK constraint:', err);
        }

        // Guaranteed on every boot (not just fresh databases) since this table
        // was added after most environments' schemas were already synchronized.
        try {
          await Source.query(`
            CREATE TABLE IF NOT EXISTS late_marks (
              id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
              employee_id VARCHAR NOT NULL,
              branch_id VARCHAR NOT NULL,
              date DATE NOT NULL,
              note TEXT NULL,
              marked_by VARCHAR NOT NULL,
              "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
              CONSTRAINT uq_late_marks_employee_date UNIQUE (employee_id, date)
            );
            CREATE INDEX IF NOT EXISTS idx_late_marks_employee_id ON late_marks (employee_id);
            CREATE INDEX IF NOT EXISTS idx_late_marks_branch_id ON late_marks (branch_id);
          `);
          logger.info('Guaranteed late_marks table exists.');
        } catch (err) {
          logger.error('Failed to create late_marks table:', err);
        }

        try {
          await Source.query(`
            ALTER TABLE auth
            ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ NULL,
            ADD COLUMN IF NOT EXISTS superseded_by_token VARCHAR NULL;
          `);
          logger.info('Guaranteed auth.superseded_at / superseded_by_token columns exist.');
        } catch (err) {
          logger.error('Failed to add supersession columns to auth table:', err);
        }

        try {
          await Source.query(`
            ALTER TABLE employee ADD COLUMN IF NOT EXISTS phone VARCHAR(30) NULL;
          `);
          logger.info('Guaranteed employee.phone column exists.');
        } catch (err) {
          logger.error('Failed to add phone column to employee table:', err);
        }

        // Guaranteed on every boot — added after most environments were synchronized.
        try {
          await Source.query(`
            CREATE TABLE IF NOT EXISTS employee_documents (
              id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
              employee_id UUID NOT NULL,
              doc_type VARCHAR(40) NOT NULL,
              label VARCHAR(200) NULL,
              document_number VARCHAR(120) NULL,
              issue_date DATE NULL,
              expiry_date DATE NULL,
              file_key VARCHAR(500) NOT NULL,
              file_name VARCHAR(300) NULL,
              file_mime VARCHAR(100) NULL,
              uploaded_by UUID NULL,
              "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
              "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_employee_documents_employee_id ON employee_documents (employee_id);
            CREATE INDEX IF NOT EXISTS idx_employee_documents_expiry_date ON employee_documents (expiry_date);
          `);
          logger.info('Guaranteed employee_documents table exists.');
        } catch (err) {
          logger.error('Failed to create employee_documents table:', err);
        }

        try {
          await Source.query(`
            CREATE TABLE IF NOT EXISTS trusted_devices (
              id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
              user_id UUID NOT NULL,
              user_type VARCHAR(10) NOT NULL DEFAULT 'EMPLOYEE',
              device_token_hash VARCHAR(64) NOT NULL UNIQUE,
              device_name VARCHAR(255),
              ip_address VARCHAR(50),
              last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
              expires_at TIMESTAMPTZ NOT NULL,
              created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_trusted_devices_user_id ON trusted_devices (user_id);
            CREATE INDEX IF NOT EXISTS idx_trusted_devices_hash ON trusted_devices (device_token_hash);
          `);
          logger.info('Guaranteed trusted_devices table exists.');
        } catch (err) {
          logger.error('Failed to create trusted_devices table:', err);
        }

        await seedAdmin(Source);
      }
      return Source;
    } catch (error: unknown) {
      const err = error as Error & { code?: string };
      logger.error(`Database connection failed on attempt ${attempt}: ${err.code || err.message}`);
      logger.info(`Waiting ${delay / 1000} seconds before retrying...`);
      await new Promise((resolve) => setTimeout(resolve, delay));
      attempt++;
      delay = Math.min(delay * 2, 30000);
    }
  }
};
