import { SubscriptionStatus } from '@prisma/client';
import {
  PREMIUM_PROMO_PLAN_CODE,
  PremiumPromoService,
} from './premium-promo.service';

function setup(claimCount = 1) {
  const tx = {
    user: { updateMany: jest.fn().mockResolvedValue({ count: claimCount }) },
    userSubscription: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockResolvedValue({}),
    },
  };
  const prisma = {
    subscriptionPlan: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 'promo-plan', name: 'Promo' }),
    },
    user: { findMany: jest.fn() },
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) =>
      Promise.resolve(fn(tx)),
    ),
  };
  const logs = { create: jest.fn().mockResolvedValue(undefined) };
  const notifications = { create: jest.fn().mockResolvedValue(undefined) };
  const service = new PremiumPromoService(
    prisma as never,
    logs as never,
    notifications as never,
  );
  return { service, prisma, tx, notifications };
}

describe('PremiumPromoService', () => {
  const env = process.env;
  afterEach(() => {
    process.env = env;
  });

  it('only targets free-tier users who never paid and never got the promo', () => {
    const { service } = setup();
    expect(service.eligibilityWhere()).toEqual({
      isActive: true,
      premiumPromoGrantedAt: null,
      email: { notIn: ['demo@moneytory.id'], mode: 'insensitive' },
      AND: [
        {
          subscriptions: {
            none: {
              status: SubscriptionStatus.ACTIVE,
              plan: { code: { not: 'FREE' } },
            },
          },
        },
        { subscriptions: { none: { plan: { price: { gt: 0 } } } } },
      ],
    });
  });

  it('grants 90 days of the promo plan and retires the Free row', async () => {
    const { service, tx, notifications } = setup();
    const before = Date.now();

    await expect(service.grantToUser('u1')).resolves.toBe(true);

    expect(tx.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'u1',
          premiumPromoGrantedAt: null,
        }),
      }),
    );
    expect(tx.userSubscription.updateMany).toHaveBeenCalledWith({
      where: {
        userId: 'u1',
        status: SubscriptionStatus.ACTIVE,
        plan: { code: 'FREE' },
      },
      data: { status: SubscriptionStatus.EXPIRED },
    });
    const created = tx.userSubscription.create.mock.calls[0][0].data;
    expect(created.subscriptionPlanId).toBe('promo-plan');
    const days = (created.endDate.getTime() - before) / 86_400_000;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThan(90.1);
    expect(notifications.create).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'PROMOTION', userId: 'u1' }),
    );
  });

  it('is idempotent: no subscription when the user is no longer eligible', async () => {
    const { service, tx, notifications } = setup(0);
    await expect(service.grantToUser('u1')).resolves.toBe(false);
    expect(tx.userSubscription.create).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('can be switched off', async () => {
    process.env = { ...env, PREMIUM_PROMO_ENABLED: 'false' };
    const { service, prisma } = setup();
    await expect(service.grantToUser('u1')).resolves.toBe(false);
    await expect(service.grantToEligibleUsers()).resolves.toBe(0);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('exposes the promo plan code', () => {
    expect(PREMIUM_PROMO_PLAN_CODE).toBe('PREMIUM_PROMO_3M');
  });
});
