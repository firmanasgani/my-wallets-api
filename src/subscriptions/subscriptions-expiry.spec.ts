import { SubscriptionsService } from './subscriptions.service';

describe('subscription expiry promo', () => {
  it.each([
    ['scheduled Free', { code: 'FREE' }, true],
    ['no scheduled plan', null, true],
    [
      'scheduled paid plan',
      { code: 'PREMIUM_1M', durationMonths: 1, id: 'paid' },
      false,
    ],
  ])('handles %s', async (_name, scheduledPlan, shouldGrant) => {
    const tx = {
      $queryRaw: jest.fn(),
      userSubscription: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'sub',
            userId: 'user',
            endDate: new Date(0),
            scheduledPlan,
          })
          .mockResolvedValueOnce(null),
        update: jest.fn(),
        create: jest.fn(),
      },
      log: { create: jest.fn() },
    };
    const prisma = {
      userSubscription: {
        findMany: jest.fn().mockResolvedValue([{ userId: 'user' }]),
      },
      $transaction: jest.fn((run) => run(tx)),
    };
    const promo = { grantToUser: jest.fn().mockResolvedValue(true) };
    const service = new SubscriptionsService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      promo as never,
    );

    await service.expireSubscriptions();

    if (shouldGrant) {
      expect(promo.grantToUser).toHaveBeenCalledWith('user');
      expect(tx.userSubscription.create).not.toHaveBeenCalled();
    } else {
      expect(promo.grantToUser).not.toHaveBeenCalled();
      expect(tx.userSubscription.create).toHaveBeenCalled();
    }
  });
});
