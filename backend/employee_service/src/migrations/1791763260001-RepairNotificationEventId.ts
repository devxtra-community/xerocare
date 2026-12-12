import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Repairs databases where the original notification event-id migration was
 * recorded as applied before its DDL reached the schema.
 */
export class RepairNotificationEventId1791763260001 implements MigrationInterface {
  name = 'RepairNotificationEventId1791763260001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE notifications
        ADD COLUMN IF NOT EXISTS event_id VARCHAR(100) NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_notifications_event_recipient
        ON notifications (event_id, employee_id)
        WHERE event_id IS NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX IF EXISTS uq_notifications_event_recipient');
  }
}
