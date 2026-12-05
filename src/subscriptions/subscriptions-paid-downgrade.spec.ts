import { PaymentStatus, SubscriptionStatus } from '@prisma/client';
import { SubscriptionsService } from './subscriptions.service';

describe('paid subscription downgrade', () => {
  it('fulfills Payfest once and switches from Business to paid Premium only after Business ends', async () => {
    jest.useFakeTimers();
    try {
      const businessEnd = new Date('2027-08-24T15:37:30.599Z');
      jest.setSystemTime(new Date('2026-11-28T10:13:24.724Z'));
      const business = {
        id: 'business-sub',
        userId: 'user',
        endDate: businessEnd,
        scheduledPlanId: null,
        plan: { code: 'BUSINESS_12M' },
      };
      const payment = {
        id: 'payment',
        userId: 'user',
        status: PaymentStatus.PENDING,
        plan: {
          id: 'premium',
          code: 'PREMIUM_1Y',
          name: 'Premium',
          durationMonths: 12,
        },
      };
      const tx = {
        $queryRaw: jest.fn(),
        paymentTransaction: {
          updateMany: jest
            .fn()
            .mockResolvedValueOnce({ count: 1 })
            .mockResolvedValue({ count: 0 }),
        },
        userSubscription: {
          findFirst: jest.fn().mockResolvedValue(business),
          updateMany: jest.fn(),
          create: jest.fn(),
          update: jest.fn(),
        },
        log: { create: jest.fn() },
      };
      const prisma = {
        paymentTransaction: { findFirst: jest.fn().mockResolvedValue(payment) },
        payfestWebhookLog: { create: jest.fn() },
        userSubscription: {
          findMany: jest.fn().mockResolvedValue([{ userId: 'user' }]),
        },
        $transaction: jest.fn((run) => run(tx)),
      };
      const notifications = { create: jest.fn() };
      const promo = { grantToUser: jest.fn() };
      const service = new SubscriptionsService(
        prisma as never,
        {} as never,
        {} as never,
        {} as never,
        notifications as never,
        { fanOutToAllActiveAdmins: jest.fn() } as never,
        { verifyWebhookSignature: jest.fn().mockResolvedValue(true) } as never,
        promo as never,
      );

      const webhook = JSON.stringify({
        type: 'payment.succeeded',
        data: { payment_id: 'payfest', order_id: 'order', status: 'succeeded' },
      });
      await service.handlePayfestWebhook(webhook, 'timestamp', 'signature');
      await service.handlePayfestWebhook(webhook, 'timestamp', 'signature');

      expect(tx.userSubscription.updateMany).not.toHaveBeenCalled();
      expect(tx.userSubscription.create).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledTimes(1);
      const [{ data: queued }] = tx.userSubscription.create.mock.calls[0];
      expect(queued).toMatchObject({
        status: SubscriptionStatus.SCHEDULED,
        subscriptionPlanId: 'premium',
        startDate: businessEnd,
      });

      await service.expireSubscriptions();
      expect(tx.userSubscription.update).not.toHaveBeenCalled();

      jest.setSystemTime(businessEnd);
      tx.userSubscription.findFirst
        .mockResolvedValueOnce(business)
        .mockResolvedValueOnce({ id: 'queued', ...queued });
      await service.expireSubscriptions();

      expect(tx.userSubscription.update).toHaveBeenNthCalledWith(1, {
        where: { id: business.id },
        data: { status: SubscriptionStatus.EXPIRED },
      });
      expect(tx.userSubscription.update).toHaveBeenNthCalledWith(2, {
        where: { id: 'queued' },
        data: {
          status: SubscriptionStatus.ACTIVE,
          startDate: businessEnd,
          endDate: new Date('2028-08-23T15:37:30.599Z'),
          scheduledPlanId: null,
        },
      });
      expect(promo.grantToUser).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
