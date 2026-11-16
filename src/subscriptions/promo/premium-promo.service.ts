import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  LogActionType,
  NotificationType,
  Prisma,
  SubscriptionStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { LogsService } from '../../logs/logs.service';
import { UserNotificationsService } from '../../notifications/user-notifications/user-notifications.service';
import { demoAccountEmails } from '../../common/demo-account';

/** Hidden, non-purchasable plan row created by migration. */
export const PREMIUM_PROMO_PLAN_CODE = 'PREMIUM_PROMO_3M';
const DEFAULT_PROMO_DAYS = 90;

/**
 * "Premium gratis 3 bulan pertama" — every free-tier user who has never paid
 * for a plan gets Premium for 3 months, automatically and only once.
 *
 *  - New signups: granted right after registration.
 *  - Existing free users: backfilled at startup and by a daily cron (the
 *    cron also catches signups whose grant failed).
 *
 * When the promo subscription ends, the regular expiry job marks it EXPIRED
 * and the user is back on Free ("no active subscription" = Free).
 *
 * Set PREMIUM_PROMO_ENABLED=false to stop new grants (existing promo
 * subscriptions keep running until their end date).
 */
@Injectable()
export class PremiumPromoService implements OnApplicationBootstrap {
  private readonly logger = new Logger(PremiumPromoService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly logs: LogsService,
    private readonly notifications: UserNotificationsService,
  ) {}

  isEnabled(): boolean {
    return (
      (process.env.PREMIUM_PROMO_ENABLED ?? 'true').toLowerCase() !== 'false'
    );
  }

  promoDays(): number {
    const n = Number(process.env.PREMIUM_PROMO_DAYS);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_PROMO_DAYS;
  }

  onApplicationBootstrap() {
    // Fire-and-forget so a slow backfill never delays startup.
    setTimeout(() => void this.grantToEligibleUsers(), 10_000);
  }

  @Cron('30 2 * * *', { name: 'premium-promo-backfill' })
  async handleCron() {
    await this.grantToEligibleUsers();
  }

  /**
   * Who qualifies: active users on the free tier (no active non-FREE plan)
   * who never had a paid plan and never received the promo. Demo accounts
   * are excluded.
   */
  eligibilityWhere(): Prisma.UserWhereInput {
    return {
      isActive: true,
      premiumPromoGrantedAt: null,
      email: { notIn: demoAccountEmails(), mode: 'insensitive' },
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
    };
  }

  async grantToEligibleUsers(): Promise<number> {
    if (!this.isEnabled() || this.running) return 0;
    this.running = true;
    let granted = 0;
    try {
      const plan = await this.getPromoPlan();
      if (!plan) return 0;

      // Page through in batches; granted users drop out of the filter.
      for (;;) {
        const batch = await this.prisma.user.findMany({
          where: this.eligibilityWhere(),
          select: { id: true },
          take: 200,
          orderBy: { createdAt: 'asc' },
        });
        if (batch.length === 0) break;
        let progressed = 0;
        for (const u of batch) {
          if (await this.grantToUser(u.id, plan)) {
            granted++;
            progressed++;
          }
        }
        if (progressed === 0) break; // nothing grantable left — avoid looping
      }
      if (granted > 0)
        this.logger.log(`Premium promo granted to ${granted} user(s).`);
    } catch (err) {
      this.logger.error(`Premium promo backfill failed: ${String(err)}`);
    } finally {
      this.running = false;
    }
    return granted;
  }

  /**
   * Grant the promo to one user. Idempotent and race-safe: the user row is
   * claimed with a conditional update, so concurrent callers (signup + cron)
   * can never create two promo subscriptions. Returns true if granted.
   */
  async grantToUser(
    userId: string,
    plan?: { id: string; name: string } | null,
  ): Promise<boolean> {
    if (!this.isEnabled()) return false;
    const promoPlan = plan ?? (await this.getPromoPlan());
    if (!promoPlan) return false;

    const now = new Date();
    const endDate = new Date(
      now.getTime() + this.promoDays() * 24 * 60 * 60 * 1000,
    );

    const granted = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.user.updateMany({
        where: { id: userId, ...this.eligibilityWhere() },
        data: { premiumPromoGrantedAt: now },
      });
      if (claim.count === 0) return false;

      // Replace the Free row, like a normal upgrade does.
      await tx.userSubscription.updateMany({
        where: {
          userId,
          status: SubscriptionStatus.ACTIVE,
          plan: { code: 'FREE' },
        },
        data: { status: SubscriptionStatus.EXPIRED },
      });
      await tx.userSubscription.create({
        data: {
          userId,
          subscriptionPlanId: promoPlan.id,
          status: SubscriptionStatus.ACTIVE,
          startDate: now,
          endDate,
        },
      });
      return true;
    });
    if (!granted) return false;

    await this.logs
      .create({
        userId,
        actionType: LogActionType.SUBSCRIPTION_PROMO_GRANTED,
        entityType: 'UserSubscription',
        entityId: userId,
        description: `Premium promo granted until ${endDate.toISOString()}.`,
        details: {
          planCode: PREMIUM_PROMO_PLAN_CODE,
          endDate: endDate.toISOString(),
        },
      })
      .catch(() => null);

    const until = endDate.toLocaleDateString('id-ID', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });
    await this.notifications
      .create({
        userId,
        type: NotificationType.PROMOTION,
        title: 'Premium gratis 3 bulan untukmu! 🎉',
        body: `Nikmati semua fitur Premium tanpa biaya hingga ${until}. Setelah itu akunmu kembali ke paket Gratis, kecuali kamu memilih berlangganan.`,
        data: {
          planCode: PREMIUM_PROMO_PLAN_CODE,
          endDate: endDate.toISOString(),
        },
      })
      .catch(() => null);

    return true;
  }

  private async getPromoPlan() {
    const plan = await this.prisma.subscriptionPlan.findUnique({
      where: { code: PREMIUM_PROMO_PLAN_CODE },
      select: { id: true, name: true },
    });
    if (!plan) {
      this.logger.warn(
        `Plan ${PREMIUM_PROMO_PLAN_CODE} not found — run prisma migrate deploy.`,
      );
    }
    return plan;
  }
}
