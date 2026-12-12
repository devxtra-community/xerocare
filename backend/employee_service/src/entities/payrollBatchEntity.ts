import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum PayrollBatchStatus {
  DRAFT = 'DRAFT',
  SUBMITTED = 'SUBMITTED',
  REJECTED = 'REJECTED',
  APPROVED = 'APPROVED',
  PARTIALLY_PAID = 'PARTIALLY_PAID',
  PAID = 'PAID',
  CANCELLED = 'CANCELLED',
}

@Entity('payroll_batches')
@Index(['branch_id', 'month', 'year'], { unique: true })
export class PayrollBatch {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Index({ unique: true }) @Column({ type: 'varchar', length: 64 }) reference_number!: string;
  @Index() @Column({ type: 'varchar' }) branch_id!: string;
  @Column({ type: 'integer' }) month!: number;
  @Column({ type: 'integer' }) year!: number;
  @Column({ type: 'date' }) period_start!: Date;
  @Column({ type: 'date' }) period_end!: Date;
  @Index()
  @Column({ type: 'varchar', length: 24, default: PayrollBatchStatus.DRAFT })
  status!: PayrollBatchStatus;
  @Column({ type: 'integer', default: 0 }) total_employees!: number;
  @Column({ type: 'numeric', precision: 12, scale: 2, default: 0 }) total_proposed_salary!: number;
  @Column({ type: 'numeric', precision: 12, scale: 2, default: 0 }) total_approved_salary!: number;
  @Column({ type: 'numeric', precision: 12, scale: 2, default: 0 }) total_paid_salary!: number;
  @Column({ type: 'uuid', nullable: true }) submitted_by!: string | null;
  @Column({ type: 'timestamptz', nullable: true }) submitted_at!: Date | null;
  @Column({ type: 'uuid', nullable: true }) approved_by!: string | null;
  @Column({ type: 'timestamptz', nullable: true }) approved_at!: Date | null;
  @Column({ type: 'uuid', nullable: true }) rejected_by!: string | null;
  @Column({ type: 'timestamptz', nullable: true }) rejected_at!: Date | null;
  @Column({ type: 'text', nullable: true }) rejection_reason!: string | null;
  @Column({ type: 'jsonb', default: () => "'[]'" }) audit_history!: Record<string, unknown>[];
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}
