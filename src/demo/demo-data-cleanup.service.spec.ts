import { Prisma, TransactionType } from '@prisma/client';
import { DemoDataCleanupService } from './demo-data-cleanup.service';

const D = (n: number) => new Prisma.Decimal(n);

function setup(overrides: { company?: { id: string } | null } = {}) {
  const db = {
    account: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    transaction: {
      deleteMany: jest.fn((args: { where: { id: { in: string[] } } }) =>
        Promise.resolve({ count: args.where.id.in.length }),
      ),
    },
  };
  const prisma = {
    user: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 'demo', email: 'demo@moneytory.id' }]),
    },
    transaction: { findMany: jest.fn().mockResolvedValue([]) },
    company: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          overrides.company === undefined ? { id: 'co' } : overrides.company,
        ),
    },
    invoice: {
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn((a) => a),
    },
    journalEntry: {
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn((a) => a),
    },
    assetDepreciation: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn((arg: unknown) =>
      Promise.resolve(
        typeof arg === 'function'
          ? (arg as (d: typeof db) => unknown)(db)
          : arg,
      ),
    ),
  };
  const minio = { deleteFile: jest.fn().mockResolvedValue(undefined) };
  const logs = { create: jest.fn().mockResolvedValue(undefined) };
  const service = new DemoDataCleanupService(
    prisma as never,
    minio as never,
    logs as never,
  );
  return { service, prisma, db, minio, logs };
}

describe('DemoDataCleanupService', () => {
  const now = new Date('2026-11-16T12:00:00Z');
  const cutoff = new Date('2026-11-13T12:00:00Z');

  it('only targets demo accounts and uses a 3-day cutoff', async () => {
    const { service, prisma } = setup();
    await service.cleanupAll(now);
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { email: { in: ['demo@moneytory.id'], mode: 'insensitive' } },
      }),
    );
    expect(prisma.transaction.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'demo', createdAt: { lt: cutoff } },
      }),
    );
  });

  it('reverses account balances for deleted personal transactions', async () => {
    const { service, prisma, db, minio } = setup({ company: null });
    prisma.transaction.findMany.mockResolvedValue([
      {
        id: 't1',
        transactionType: TransactionType.INCOME,
        amount: D(100),
        sourceAccountid: null,
        destinationAccountId: 'A',
        attachmentPath: 'r/1.jpg',
      },
      {
        id: 't2',
        transactionType: TransactionType.EXPENSE,
        amount: D(30),
        sourceAccountid: 'A',
        destinationAccountId: null,
        attachmentPath: null,
      },
      {
        id: 't3',
        transactionType: TransactionType.TRANSFER,
        amount: D(50),
        sourceAccountid: 'A',
        destinationAccountId: 'B',
        attachmentPath: null,
      },
    ]);

    const result = await service.cleanupUser('demo', cutoff);

    // A: -100 (income) +30 (expense) +50 (transfer out) = -20 ; B: -50
    const calls = db.account.updateMany.mock.calls.map(([a]) => [
      a.where.id,
      a.data.currentBalance.increment.toString(),
    ]);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['A', '-20'],
        ['B', '-50'],
      ]),
    );
    expect(db.transaction.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['t1', 't2', 't3'] }, userId: 'demo' },
    });
    expect(minio.deleteFile).toHaveBeenCalledWith('r/1.jpg');
    expect(result.personalTransactions).toBe(3);
  });

  it('does not reverse balances twice if another run already deleted rows', async () => {
    const { service, prisma, db, minio } = setup({ company: null });
    prisma.transaction.findMany.mockResolvedValue([
      {
        id: 't1',
        transactionType: TransactionType.INCOME,
        amount: D(100),
        sourceAccountid: null,
        destinationAccountId: 'A',
        attachmentPath: 'r/1.jpg',
      },
    ]);
    db.transaction.deleteMany.mockResolvedValue({ count: 0 });

    const result = await service.cleanupUser('demo', cutoff);

    expect(db.account.updateMany).not.toHaveBeenCalled();
    expect(minio.deleteFile).not.toHaveBeenCalled();
    expect(result.personalTransactions).toBe(0);
  });

  it('deletes old invoices with their payment journals, but keeps depreciation journals', async () => {
    const { service, prisma } = setup();
    prisma.invoice.findMany.mockResolvedValue([
      { id: 'inv1', attachments: [{ fileUrl: 'i/1.pdf' }] },
    ]);
    prisma.assetDepreciation.findMany.mockResolvedValue([
      { journalEntryId: 'dep1' },
    ]);
    prisma.journalEntry.findMany.mockResolvedValue([
      { id: 'j1', attachments: [] },
    ]);

    const result = await service.cleanupUser('demo', cutoff);

    expect(prisma.journalEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          companyId: 'co',
          OR: [{ createdAt: { lt: cutoff } }, { invoiceId: { in: ['inv1'] } }],
          NOT: { id: { in: ['dep1'] } },
        },
      }),
    );
    expect(prisma.invoice.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['inv1'] }, companyId: 'co' },
    });
    expect(result).toMatchObject({ invoices: 1, journalEntries: 1 });
  });

  it('never touches a company the demo user does not own', async () => {
    const { service, prisma } = setup({ company: null });
    await service.cleanupUser('demo', cutoff);
    expect(prisma.company.findUnique).toHaveBeenCalledWith({
      where: { ownerId: 'demo' },
      select: { id: true },
    });
    expect(prisma.invoice.findMany).not.toHaveBeenCalled();
  });
});
