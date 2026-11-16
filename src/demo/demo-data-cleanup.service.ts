import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { LogActionType, Prisma, TransactionType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MinioService } from '../common/minio/minio.service';
import { LogsService } from '../logs/logs.service';
import { demoAccountEmails } from '../common/demo-account';

const DEFAULT_RETENTION_DAYS = 3;

class ConcurrentCleanupError extends Error {}

export interface DemoCleanupResult {
  userId: string;
  personalTransactions: number;
  invoices: number;
  journalEntries: number;
}

/**
 * The public demo account is shared by every visitor, so data they create
 * must not pile up. Personal transactions, business journal entries and
 * invoices older than `DEMO_DATA_RETENTION_DAYS` (default 3) are removed.
 *
 * Only data owned by the demo user is touched: their personal transactions
 * and the company they *own* — never a company they were invited into.
 */
@Injectable()
export class DemoDataCleanupService {
  private readonly logger = new Logger(DemoDataCleanupService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly minio: MinioService,
    private readonly logs: LogsService,
  ) {}

  retentionDays(): number {
    const n = Number(process.env.DEMO_DATA_RETENTION_DAYS);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_RETENTION_DAYS;
  }

  @Cron(CronExpression.EVERY_HOUR, { name: 'demo-data-cleanup' })
  async handleCron() {
    if (this.running) return; // never overlap runs
    this.running = true;
    try {
      await this.cleanupAll();
    } catch (err) {
      this.logger.error(`Demo cleanup failed: ${String(err)}`);
    } finally {
      this.running = false;
    }
  }

  async cleanupAll(now = new Date()): Promise<DemoCleanupResult[]> {
    const emails = demoAccountEmails();
    if (emails.length === 0) return [];

    const users = await this.prisma.user.findMany({
      where: { email: { in: emails, mode: 'insensitive' } },
      select: { id: true, email: true },
    });

    const cutoff = new Date(
      now.getTime() - this.retentionDays() * 24 * 60 * 60 * 1000,
    );
    const results: DemoCleanupResult[] = [];
    for (const user of users) {
      results.push(await this.cleanupUser(user.id, cutoff));
    }
    return results;
  }

  async cleanupUser(userId: string, cutoff: Date): Promise<DemoCleanupResult> {
    const files: string[] = [];
    const personalTransactions = await this.cleanupPersonalTransactions(
      userId,
      cutoff,
      files,
    );
    const business = await this.cleanupBusiness(userId, cutoff, files);

    // Storage cleanup after the DB commit; a failed file delete only leaves
    // an orphaned object, never inconsistent data.
    for (const path of files) {
      await this.minio.deleteFile(path).catch(() => null);
    }

    const result = { userId, personalTransactions, ...business };
    if (
      personalTransactions + business.invoices + business.journalEntries >
      0
    ) {
      this.logger.log(
        `Demo cleanup for ${userId}: ${personalTransactions} transaction(s), ${business.invoices} invoice(s), ${business.journalEntries} journal entr(ies) older than ${cutoff.toISOString()}.`,
      );
      await this.logs.create({
        userId,
        actionType: LogActionType.DEMO_DATA_CLEANUP,
        entityType: 'User',
        entityId: userId,
        description: `Demo data older than ${this.retentionDays()} day(s) removed automatically.`,
        details: { ...result, cutoff: cutoff.toISOString() },
      });
    }
    return result;
  }

  /**
   * Delete personal transactions and reverse their effect on account
   * balances, mirroring TransactionsService.remove().
   */
  private async cleanupPersonalTransactions(
    userId: string,
    cutoff: Date,
    files: string[],
  ) {
    const txs = await this.prisma.transaction.findMany({
      where: { userId, createdAt: { lt: cutoff } },
      select: {
        id: true,
        transactionType: true,
        amount: true,
        sourceAccountid: true,
        destinationAccountId: true,
        attachmentPath: true,
      },
    });
    if (txs.length === 0) return 0;

    const attachments: string[] = [];
    const delta = new Map<string, Prisma.Decimal>();
    const add = (accountId: string | null, amount: Prisma.Decimal) => {
      if (!accountId) return;
      delta.set(
        accountId,
        (delta.get(accountId) ?? new Prisma.Decimal(0)).add(amount),
      );
    };
    for (const tx of txs) {
      const amount = new Prisma.Decimal(tx.amount);
      if (tx.transactionType === TransactionType.INCOME) {
        add(tx.destinationAccountId, amount.neg()); // income removed → balance down
      } else if (tx.transactionType === TransactionType.EXPENSE) {
        add(tx.sourceAccountid, amount); // expense removed → balance up
      } else if (tx.transactionType === TransactionType.TRANSFER) {
        add(tx.sourceAccountid, amount);
        add(tx.destinationAccountId, amount.neg());
      }
      if (tx.attachmentPath) attachments.push(tx.attachmentPath);
    }

    const ids = txs.map((t) => t.id);
    // Delete first, then adjust balances only if *we* deleted every row.
    // If another run (e.g. a second pm2 instance) or a user already removed
    // some of them, roll back so balances are never reversed twice; the next
    // hourly run recomputes from what is left.
    const deleted = await this.prisma
      .$transaction(async (db) => {
        const { count } = await db.transaction.deleteMany({
          where: { id: { in: ids }, userId },
        });
        if (count !== ids.length) throw new ConcurrentCleanupError();
        for (const [accountId, amount] of delta) {
          if (amount.isZero()) continue;
          // updateMany: silently skips accounts that were deleted meanwhile
          await db.account.updateMany({
            where: { id: accountId, userId },
            data: { currentBalance: { increment: amount } },
          });
        }
        return count;
      })
      .catch((err: unknown) => {
        if (err instanceof ConcurrentCleanupError) {
          this.logger.warn(
            'Demo transactions changed during cleanup; retrying next run.',
          );
          return 0;
        }
        throw err;
      });
    // Only remove stored files once their rows are actually gone.
    if (deleted > 0) files.push(...attachments);
    return deleted;
  }

  private async cleanupBusiness(userId: string, cutoff: Date, files: string[]) {
    const company = await this.prisma.company.findUnique({
      where: { ownerId: userId },
      select: { id: true },
    });
    if (!company) return { invoices: 0, journalEntries: 0 };
    const companyId = company.id;

    const invoices = await this.prisma.invoice.findMany({
      where: { companyId, createdAt: { lt: cutoff } },
      select: { id: true, attachments: { select: { fileUrl: true } } },
    });
    const invoiceIds = invoices.map((i) => i.id);

    // Journals to remove: old ones, plus any payment journal of an invoice we
    // delete (so no orphaned payment journal stays behind). Depreciation
    // journals are kept — removing them would desync the asset register.
    const journals = await this.prisma.journalEntry.findMany({
      where: {
        companyId,
        OR: [
          { createdAt: { lt: cutoff } },
          ...(invoiceIds.length ? [{ invoiceId: { in: invoiceIds } }] : []),
        ],
        NOT: { id: { in: await this.depreciationJournalIds(companyId) } },
      },
      select: { id: true, attachments: { select: { fileUrl: true } } },
    });
    const journalIds = journals.map((j) => j.id);

    if (invoiceIds.length === 0 && journalIds.length === 0) {
      return { invoices: 0, journalEntries: 0 };
    }

    await this.prisma.$transaction([
      // Lines and attachment rows cascade from the journal entry.
      this.prisma.journalEntry.deleteMany({
        where: { id: { in: journalIds }, companyId },
      }),
      // Items and attachment rows cascade from the invoice.
      this.prisma.invoice.deleteMany({
        where: { id: { in: invoiceIds }, companyId },
      }),
    ]);

    for (const i of invoices)
      files.push(...i.attachments.map((a) => a.fileUrl));
    for (const j of journals)
      files.push(...j.attachments.map((a) => a.fileUrl));
    return { invoices: invoiceIds.length, journalEntries: journalIds.length };
  }

  private async depreciationJournalIds(companyId: string): Promise<string[]> {
    const rows = await this.prisma.assetDepreciation.findMany({
      where: { companyId, journalEntryId: { not: null } },
      select: { journalEntryId: true },
    });
    return rows.map((r) => r.journalEntryId).filter((id): id is string => !!id);
  }
}
