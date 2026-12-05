import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  InternalServerErrorException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  PREMIUM_PROMO_PLAN_CODE,
  PremiumPromoService,
} from './promo/premium-promo.service';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import { LogsService } from '../logs/logs.service';
import { MinioService } from '../common/minio/minio.service';
import {
  LogActionType,
  NotificationType,
  PaymentMethod,
  PaymentStatus,
  PayfestWebhookLogStatus,
  Prisma,
  SubscriptionPlan,
  SubscriptionStatus,
} from '@prisma/client';
import * as crypto from 'crypto';
import { randomUUID } from 'crypto';
import { UserNotificationsService } from '../notifications/user-notifications/user-notifications.service';
import { AdminNotificationsService } from '../notifications/admin-notifications/admin-notifications.service';
import { PayfestClientService } from '../payfest/payfest-client.service';

// Maps Payfest's payment.status wire values (docs/api-contract-consumer.md
// §4.3 in dashboard-financial-api) onto this app's PaymentStatus. Refund
// variants (refunded/partially_refunded/chargeback) are intentionally
// unmapped — this subscription model has no refund flow to drive from
// them yet, same as the Midtrans path.
function mapPayfestStatus(
  payfestStatus: string | undefined,
): PaymentStatus | null {
  switch (payfestStatus) {
    case 'succeeded':
      return PaymentStatus.SUCCESS;
    case 'failed':
      return PaymentStatus.FAILED;
    case 'expired':
      return PaymentStatus.EXPIRED;
    case 'cancelled':
      return PaymentStatus.CANCELLED;
    default:
      return null;
  }
}

function planTier(code: string): number {
  if (code.startsWith('BUSINESS_') && code !== 'BUSINESS_MEMBER') return 2;
  if (code.startsWith('PREMIUM_')) return 1;
  return 0;
}

@Injectable()
export class SubscriptionsService {
  private readonly logger = new Logger(SubscriptionsService.name);

  constructor(
    private prisma: PrismaService,
    private configService: ConfigService,
    private logsService: LogsService,
    private minioService: MinioService,
    private userNotificationsService: UserNotificationsService,
    private adminNotificationsService: AdminNotificationsService,
    private payfestClient: PayfestClientService,
    private premiumPromoService: PremiumPromoService,
  ) {}

  async getPlans() {
    return this.prisma.subscriptionPlan.findMany({
      where: { code: { not: 'BUSINESS_MEMBER' }, isActive: true },
      orderBy: { price: 'asc' },
    });
  }

  async getPlanByCode(code: string) {
    const plan = await this.prisma.subscriptionPlan.findUnique({
      where: { code },
    });
    if (!plan) throw new NotFoundException('Plan not found');
    return plan;
  }

  // Payfest is used only while it's switched on in Settings > Integrations.
  // When it's off, checkout falls back to the direct Midtrans Snap flow
  // (provider "midtrans"), where the Snap popup lets the user pick the
  // channel itself, so there's no method list to return.
  async getAvailablePaymentMethods() {
    if (!(await this.payfestClient.isEnabled())) {
      return {
        provider: 'midtrans',
        available: !!this.configService.get<string>('MIDTRANS_SERVER_KEY'),
        methods: [],
      };
    }
    const [methods, disabledCodes] = await Promise.all([
      this.payfestClient.listPaymentMethods(),
      this.disabledPayfestMethodCodes(),
    ]);
    return {
      provider: 'payfest',
      available: true,
      methods: methods.filter((m) => !disabledCodes.has(m.code)),
    };
  }

  // Moneytory's own opt-out on top of whatever Payfest exposes for this
  // app (Settings > Integrations > Payment methods) — kept here too,
  // not just in the admin listing, so a client that calls
  // POST /subscriptions/checkout directly with a disabled code is still
  // rejected (see createPayfestCheckout) rather than relying on the UI
  // never offering it.
  private async disabledPayfestMethodCodes(): Promise<Set<string>> {
    const disabled = await this.prisma.payfestDisabledMethod.findMany({
      select: { code: true },
    });
    return new Set(disabled.map((d) => d.code));
  }

  // Payfest on  -> Payfest checkout, paymentMethodCode required.
  // Payfest off -> direct Midtrans Snap checkout (the pre-Payfest flow),
  //                paymentMethodCode ignored.
  async createCheckoutToken(
    userId: string,
    planCode: string,
    paymentMethodCode?: string,
  ) {
    const plan = await this.getPlanByCode(planCode);
    // Promo / member / retired plans are never sold directly.
    if (
      !plan.isActive ||
      plan.code === PREMIUM_PROMO_PLAN_CODE ||
      plan.code === 'BUSINESS_MEMBER'
    ) {
      throw new BadRequestException('This plan cannot be purchased.');
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    if (await this.payfestClient.isEnabled()) {
      if (!paymentMethodCode) {
        throw new BadRequestException(
          'paymentMethodCode is required — call GET /subscriptions/payment-methods first',
        );
      }
      return this.createPayfestCheckout(user, plan, paymentMethodCode);
    }

    return this.createMidtransCheckout(user, plan);
  }

  private async createMidtransCheckout(
    user: {
      id: string;
      email: string;
      username: string;
      fullName: string | null;
    },
    plan: SubscriptionPlan,
  ) {
    const midtransServerKey = this.configService.get<string>(
      'MIDTRANS_SERVER_KEY',
    );
    if (!midtransServerKey) {
      throw new InternalServerErrorException('Midtrans Server Key not found');
    }

    const orderId = `SUB-${user.id.substring(0, 8)}-${Date.now()}`;
    const amount = Number(plan.discountPrice || plan.price);

    const isProduction =
      this.configService.get<string>('MIDTRANS_IS_PRODUCTION') === 'true';
    const snapUrl = isProduction
      ? 'https://app.midtrans.com/snap/v1/transactions'
      : 'https://app.sandbox.midtrans.com/snap/v1/transactions';

    const authString = Buffer.from(`${midtransServerKey}:`).toString('base64');

    const payload = {
      transaction_details: {
        order_id: orderId,
        gross_amount: amount,
      },
      customer_details: {
        first_name: user.fullName || user.username,
        email: user.email,
      },
      item_details: [
        {
          id: plan.id,
          price: amount,
          quantity: 1,
          name: plan.name,
        },
      ],
    };

    let data: {
      token?: string;
      redirect_url?: string;
      error_messages?: string[];
    };
    try {
      const response = await fetch(snapUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Basic ${authString}`,
        },
        body: JSON.stringify(payload),
      });
      data = (await response.json()) as typeof data;
      if (!response.ok || !data.token) {
        throw new Error(data.error_messages?.[0] || 'Midtrans error');
      }
    } catch (error) {
      this.logger.error(`Midtrans Checkout Error: ${(error as Error).message}`);
      throw new InternalServerErrorException(
        (error as Error).message || 'Failed to initiate payment',
      );
    }

    await this.prisma.paymentTransaction.create({
      data: {
        orderId,
        userId: user.id,
        planId: plan.id,
        amount,
        snapToken: data.token,
        status: PaymentStatus.PENDING,
        method: PaymentMethod.MIDTRANS,
      },
    });

    await this.logsService.create({
      userId: user.id,
      actionType: LogActionType.SUBSCRIPTION_CHECKOUT,
      entityType: 'SubscriptionPlan',
      entityId: plan.id,
      description: `User initiated Midtrans checkout for ${plan.name}`,
      details: { orderId, planCode: plan.code, amount },
    });

    // Fire-and-forget — a Sheets outage must never block checkout.
    this.logCheckoutToSheets({
      userId: user.id,
      email: user.email,
      fullName: user.fullName || user.username,
      planCode: plan.code,
      planName: plan.name,
      amount,
      orderId,
    }).catch((err: Error) =>
      this.logger.warn(`[GoogleSheets] Failed to log checkout: ${err.message}`),
    );

    return {
      provider: 'midtrans',
      order_id: orderId,
      snap_token: data.token,
      redirect_url: data.redirect_url,
    };
  }

  private async createPayfestCheckout(
    user: {
      id: string;
      email: string;
      username: string;
      fullName: string | null;
    },
    plan: SubscriptionPlan,
    paymentMethodCode: string,
  ) {
    const disabledCodes = await this.disabledPayfestMethodCodes();
    if (disabledCodes.has(paymentMethodCode)) {
      throw new BadRequestException(
        `Payment method "${paymentMethodCode}" is not available`,
      );
    }

    const amount = Math.round(Number(plan.discountPrice || plan.price));

    await this.payfestClient.upsertCustomer(user.id, user.email, {
      username: user.username,
    });

    const payment = await this.payfestClient.createPayment({
      customerRef: user.id,
      amountMinor: amount,
      currency: 'IDR',
      description: `${plan.name} subscription`,
      paymentMethodCode,
      metadata: { planCode: plan.code, userId: user.id },
    });

    await this.prisma.paymentTransaction.create({
      data: {
        orderId: payment.order_id,
        userId: user.id,
        planId: plan.id,
        amount,
        status: PaymentStatus.PENDING,
        method: PaymentMethod.PAYFEST,
        payfestPaymentId: payment.id,
        paymentMethodCode,
        payfestCheckout: (payment.checkout ?? {}) as Prisma.JsonObject,
      },
    });

    await this.logsService.create({
      userId: user.id,
      actionType: LogActionType.SUBSCRIPTION_CHECKOUT,
      entityType: 'SubscriptionPlan',
      entityId: plan.id,
      description: `User initiated Payfest checkout for ${plan.name} via ${paymentMethodCode}`,
      details: {
        orderId: payment.order_id,
        planCode: plan.code,
        amount,
        paymentMethodCode,
      },
    });

    // Fire-and-forget — a Sheets outage must never block checkout.
    this.logCheckoutToSheets({
      userId: user.id,
      email: user.email,
      fullName: user.fullName || user.username,
      planCode: plan.code,
      planName: plan.name,
      amount,
      orderId: payment.order_id,
    }).catch((err) =>
      this.logger.warn(`[GoogleSheets] Failed to log checkout: ${err.message}`),
    );

    return {
      provider: 'payfest',
      order_id: payment.order_id,
      status: payment.status,
      checkout: payment.checkout,
    };
  }

  async getPaymentHistory(userId: string) {
    return this.prisma.paymentTransaction.findMany({
      where: { userId },
      include: {
        plan: {
          select: {
            name: true,
            code: true,
            price: true,
            durationMonths: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async resumePayment(userId: string, orderId: string) {
    const payment = await this.prisma.paymentTransaction.findFirst({
      where: { orderId, userId, status: PaymentStatus.PENDING },
      include: { plan: true },
    });

    if (!payment) {
      throw new NotFoundException(
        'Pending payment not found for the given order ID',
      );
    }

    // Payfest never re-exposes checkout instructions after creation
    // (see createPayfestCheckout) — what was saved at creation time is
    // all there is to show again, there is no "generate a new one" call.
    if (payment.method === PaymentMethod.PAYFEST) {
      return {
        provider: 'payfest',
        order_id: payment.orderId,
        checkout: payment.payfestCheckout,
      };
    }

    // Jika snap token masih tersimpan, kembalikan langsung
    if (payment.snapToken) {
      return {
        snap_token: payment.snapToken,
        order_id: payment.orderId,
      };
    }

    // Snap token tidak ada — buat token baru dari Midtrans
    const midtransServerKey = this.configService.get<string>(
      'MIDTRANS_SERVER_KEY',
    );
    if (!midtransServerKey) {
      throw new InternalServerErrorException('Midtrans Server Key not found');
    }

    const isProduction =
      this.configService.get<string>('MIDTRANS_IS_PRODUCTION') === 'true';
    const snapUrl = isProduction
      ? 'https://app.midtrans.com/snap/v1/transactions'
      : 'https://app.sandbox.midtrans.com/snap/v1/transactions';

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    const authString = Buffer.from(`${midtransServerKey}:`).toString('base64');
    const amount = Number(payment.amount);

    const snapPayload = {
      transaction_details: {
        order_id: payment.orderId,
        gross_amount: amount,
      },
      customer_details: {
        first_name: user.fullName || user.username,
        email: user.email,
      },
      item_details: [
        {
          id: payment.plan.id,
          price: amount,
          quantity: 1,
          name: payment.plan.name,
        },
      ],
    };

    try {
      const response = await fetch(snapUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Basic ${authString}`,
        },
        body: JSON.stringify(snapPayload),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error_messages?.[0] || 'Midtrans error');
      }

      await this.prisma.paymentTransaction.update({
        where: { orderId: payment.orderId },
        data: { snapToken: data.token },
      });

      return {
        snap_token: data.token,
        order_id: payment.orderId,
      };
    } catch (error) {
      console.error('Resume Payment Error:', error);
      throw new InternalServerErrorException(
        error.message || 'Failed to resume payment',
      );
    }
  }

  async handleMidtransWebhook(payload: any) {
    const {
      order_id: orderId,
      transaction_status: transactionStatus,
      fraud_status: fraudStatus,
      signature_key: signatureKey,
      status_code: statusCode,
      gross_amount: grossAmount,
    } = payload;

    // Signature Key Verification
    const midtransServerKey = this.configService.get<string>(
      'MIDTRANS_SERVER_KEY',
    );
    const serverSignature = crypto
      .createHash('sha512')
      .update(orderId + statusCode + grossAmount + midtransServerKey)
      .digest('hex');

    console.log(
      `[Midtrans Webhook] Order: ${orderId}, Status: ${transactionStatus}`,
    );
    console.log(`[Midtrans Webhook] Payload Signature: ${signatureKey}`);
    console.log(`[Midtrans Webhook] Server Signature: ${serverSignature}`);
    console.log(
      `[Midtrans Webhook] String to Sign: ${orderId}${statusCode}${grossAmount}${midtransServerKey}`,
    );

    if (!signatureKey) {
      console.log(
        '[Midtrans Webhook] No signature key — treating as test ping, skipping processing.',
      );
      return { status: 'OK' };
    }

    if (serverSignature !== signatureKey) {
      console.warn(
        `[Midtrans Webhook] Invalid Signature! Expected ${serverSignature}, got ${signatureKey}`,
      );
      return { status: 'OK' };
    }

    const payment = await this.prisma.paymentTransaction.findUnique({
      where: { orderId },
      include: { plan: true, user: true },
    });

    if (!payment) {
      console.warn(
        `[Midtrans Webhook] Payment not found for OrderId: ${orderId}`,
      );
      return { status: 'OK', message: 'Payment not found' };
    }

    let status: PaymentStatus = PaymentStatus.PENDING;

    if (
      transactionStatus === 'capture' ||
      transactionStatus === 'settlement' ||
      transactionStatus === 'settlement'
    ) {
      if (fraudStatus === 'challenge') {
        status = PaymentStatus.PENDING;
      } else {
        status = PaymentStatus.SUCCESS;
      }
    } else if (
      transactionStatus === 'cancel' ||
      transactionStatus === 'deny' ||
      transactionStatus === 'expire'
    ) {
      status = PaymentStatus.FAILED;
    } else if (transactionStatus === 'pending') {
      status = PaymentStatus.PENDING;
    }

    // Update payment record
    await this.prisma.paymentTransaction.update({
      where: { orderId },
      data: {
        status,
        midtransResponse: payload,
      },
    });

    if (status === PaymentStatus.SUCCESS) {
      // Handle Success: Update user subscription
      const plan = payment.plan;

      await this.activateSubscriptionForPayment({
        userId: payment.userId,
        plan,
        paymentId: payment.id,
        description: `Payment success for order ${orderId}. Plan upgraded to ${plan.name}`,
      });
    } else if (status === PaymentStatus.FAILED) {
      // Log Failure
      await this.logsService.create({
        userId: payment.userId,
        actionType: LogActionType.PAYMENT_FAILED,
        entityType: 'PaymentTransaction',
        entityId: payment.id,
        description: `Payment failed for order ${orderId}. Status: ${transactionStatus}`,
        details: { orderId, transactionStatus },
      });

      await this.userNotificationsService.create({
        userId: payment.userId,
        type: NotificationType.PAYMENT_FAILED,
        title: 'Payment failed',
        body: `Your payment for ${payment.plan.name} could not be completed.`,
        data: { orderId, paymentId: payment.id },
      });
    }

    return { status: 'OK' };
  }

  /**
   * Payfest's webhook (docs/api-contract-consumer.md §4 in
   * dashboard-financial-api) — unlike Midtrans's, delivery is currently
   * best-effort/single-attempt on Payfest's side, and events can arrive
   * more than once, so this must be a no-op on replay (checked below via
   * payment.status already matching).
   */
  async handlePayfestWebhook(
    rawBody: string,
    timestamp: string,
    signature: string,
  ) {
    // Best-effort parse up front purely so an invalid-signature or
    // malformed delivery still logs *something* identifiable rather than
    // just the raw bytes — none of these fields are trusted until the
    // signature check below passes.
    type PayfestWebhookEnvelope = {
      id?: string;
      type?: string;
      data?: { payment_id?: string; order_id?: string; status?: string };
    };
    let envelope: PayfestWebhookEnvelope = {};
    try {
      envelope = JSON.parse(rawBody) as PayfestWebhookEnvelope;
    } catch {
      // left as {} — logged as INVALID_SIGNATURE/malformed below
    }
    const data = envelope.data ?? {};
    const { payment_id: payfestPaymentId, order_id: orderId, status } = data;

    try {
      const valid = await this.payfestClient.verifyWebhookSignature(
        rawBody,
        timestamp,
        signature,
      );
      if (!valid) {
        this.logger.warn('[Payfest Webhook] Invalid or missing signature');
        await this.logPayfestWebhook({
          status: 'INVALID_SIGNATURE',
          eventId: envelope.id,
          eventType: envelope.type,
          orderId,
          payload: envelope,
        });
        return { status: 'ok' };
      }

      const payment = await this.prisma.paymentTransaction.findFirst({
        where: {
          OR: [
            ...(payfestPaymentId ? [{ payfestPaymentId }] : []),
            ...(orderId ? [{ orderId }] : []),
          ],
        },
        include: { plan: true },
      });

      if (!payment) {
        this.logger.warn(
          `[Payfest Webhook] No local payment for payfest payment_id=${payfestPaymentId} order_id=${orderId}`,
        );
        await this.logPayfestWebhook({
          status: 'UNKNOWN_PAYMENT',
          eventId: envelope.id,
          eventType: envelope.type,
          orderId,
          payload: envelope,
        });
        return { status: 'ok' };
      }

      const nextStatus = mapPayfestStatus(status);
      if (
        !nextStatus ||
        payment.status === PaymentStatus.SUCCESS ||
        payment.status === nextStatus
      ) {
        // Unmapped status (e.g. refund variants, not modeled on this
        // subscription yet) or already processed — no-op either way.
        await this.logPayfestWebhook({
          status: 'IGNORED',
          eventId: envelope.id,
          eventType: envelope.type,
          orderId,
          paymentId: payment.id,
          payload: envelope,
        });
        return { status: 'ok' };
      }

      if (nextStatus === PaymentStatus.SUCCESS) {
        await this.activateSubscriptionForPayment({
          userId: payment.userId,
          plan: payment.plan,
          paymentId: payment.id,
          description: `Payment success for order ${orderId} (Payfest).`,
          settlePayfestPayment: true,
        });
      } else {
        const updated = await this.prisma.paymentTransaction.updateMany({
          where: { id: payment.id, status: { not: PaymentStatus.SUCCESS } },
          data: { status: nextStatus },
        });
        if (!updated.count) return { status: 'ok' };

        await this.logsService.create({
          userId: payment.userId,
          actionType: LogActionType.PAYMENT_FAILED,
          entityType: 'PaymentTransaction',
          entityId: payment.id,
          description: `Payment ${nextStatus.toLowerCase()} for order ${orderId} (Payfest). Status: ${status}`,
          details: { orderId, payfestStatus: status },
        });

        await this.userNotificationsService.create({
          userId: payment.userId,
          type: NotificationType.PAYMENT_FAILED,
          title: 'Payment failed',
          body: `Your payment for ${payment.plan.name} could not be completed.`,
          data: { orderId, paymentId: payment.id },
        });
      }

      await this.logPayfestWebhook({
        status: 'PROCESSED',
        eventId: envelope.id,
        eventType: envelope.type,
        orderId,
        paymentId: payment.id,
        payload: envelope,
      });
      return { status: 'ok' };
    } catch (err: unknown) {
      // Always still ack 2xx — Payfest doesn't retry anyway (single
      // best-effort attempt, see the class doc above), so refusing here
      // only loses the event with no compensating benefit. The log row
      // is what makes this failure visible to an admin.
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `[Payfest Webhook] Unexpected error: ${message}`,
        err instanceof Error ? err.stack : undefined,
      );
      await this.logPayfestWebhook({
        status: 'ERROR',
        eventId: envelope.id,
        eventType: envelope.type,
        orderId,
        payload: envelope,
        errorMessage: message,
      });
      return { status: 'ok' };
    }
  }

  private async logPayfestWebhook(params: {
    status: PayfestWebhookLogStatus;
    eventId?: string;
    eventType?: string;
    orderId?: string;
    paymentId?: string;
    payload: unknown;
    errorMessage?: string;
  }) {
    try {
      await this.prisma.payfestWebhookLog.create({
        data: {
          status: params.status,
          eventId: params.eventId,
          eventType: params.eventType,
          orderId: params.orderId,
          paymentId: params.paymentId,
          payload: params.payload as Prisma.JsonObject,
          errorMessage: params.errorMessage,
        },
      });
    } catch (err: unknown) {
      // Logging must never be the reason a webhook response fails.
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`[Payfest Webhook] Failed to write log: ${message}`);
    }
  }

  /**
   * Handle notifikasi recurring payment dari Midtrans.
   *
   * Recurring notification berbeda dari payment notification biasa:
   * - orderId bisa jadi tidak ada di DB kita (Midtrans generate sendiri untuk auto-charge)
   * - Jika orderId tidak ditemukan, kita cari user via customer_details.email
   *   lalu perpanjang subscription mereka berdasarkan plan yang sedang aktif
   * - Jika orderId ada di DB, proses seperti payment biasa
   *
   * Endpoint ini harus SELALU return 2xx agar Midtrans tidak retry.
   */
  async handleRecurringNotification(payload: any) {
    const {
      order_id: orderId,
      transaction_status: transactionStatus,
      fraud_status: fraudStatus,
      signature_key: signatureKey,
      status_code: statusCode,
      gross_amount: grossAmount,
      customer_details: customerDetails,
    } = payload;

    // Signature verification — same algorithm as payment notification
    const midtransServerKey = this.configService.get<string>(
      'MIDTRANS_SERVER_KEY',
    );
    const serverSignature = crypto
      .createHash('sha512')
      .update(orderId + statusCode + grossAmount + midtransServerKey)
      .digest('hex');

    console.log(
      `[Recurring Notification] Order: ${orderId}, Status: ${transactionStatus}`,
    );

    if (!signatureKey) {
      console.log(
        `[Recurring Notification] No signature key — treating as test ping, skipping processing.`,
      );
      return { status: 'OK' };
    }

    if (serverSignature !== signatureKey) {
      console.warn(
        `[Recurring Notification] Invalid signature for orderId: ${orderId}`,
      );
      return { status: 'OK' };
    }

    // Determine success/failure
    let isSuccess = false;
    let isFailed = false;

    if (transactionStatus === 'capture' || transactionStatus === 'settlement') {
      isSuccess = fraudStatus !== 'challenge';
    } else if (
      transactionStatus === 'cancel' ||
      transactionStatus === 'deny' ||
      transactionStatus === 'expire'
    ) {
      isFailed = true;
    }

    // Cari PaymentTransaction yang sudah ada (jika orderId dibuat sistem kita)
    const existingPayment = await this.prisma.paymentTransaction.findUnique({
      where: { orderId },
      include: { plan: true, user: true },
    });

    if (existingPayment) {
      // orderId ditemukan — proses seperti payment notification biasa
      await this.prisma.paymentTransaction.update({
        where: { orderId },
        data: {
          status: isSuccess
            ? PaymentStatus.SUCCESS
            : isFailed
              ? PaymentStatus.FAILED
              : PaymentStatus.PENDING,
          midtransResponse: payload,
        },
      });

      if (isSuccess) {
        const plan = existingPayment.plan;

        await this.activateSubscriptionForPayment({
          userId: existingPayment.userId,
          plan,
          paymentId: existingPayment.id,
          description: `Recurring payment success for order ${orderId}. Subscription renewed to ${plan.name}`,
        });
      } else if (isFailed) {
        await this.logsService.create({
          userId: existingPayment.userId,
          actionType: LogActionType.PAYMENT_FAILED,
          entityType: 'PaymentTransaction',
          entityId: existingPayment.id,
          description: `Recurring payment failed for order ${orderId}. Status: ${transactionStatus}`,
          details: { orderId, transactionStatus },
        });

        await this.userNotificationsService.create({
          userId: existingPayment.userId,
          type: NotificationType.PAYMENT_FAILED,
          title: 'Payment failed',
          body: `Your recurring payment for ${existingPayment.plan.name} could not be completed.`,
          data: { orderId, paymentId: existingPayment.id },
        });
      }

      return { status: 'OK' };
    }

    // orderId TIDAK ditemukan — ini auto-charge dari Midtrans (orderId generated by Midtrans)
    // Cari user berdasarkan email dari customer_details
    console.log(
      `[Recurring Notification] No PaymentTransaction found for ${orderId}. Looking up user by email.`,
    );

    const userEmail = customerDetails?.email;
    if (!userEmail) {
      console.warn(
        `[Recurring Notification] No customer email in payload for orderId: ${orderId}`,
      );
      await this.logsService.create({
        actionType: LogActionType.SUBSCRIPTION_WEBHOOK,
        entityType: 'RecurringPayment',
        entityId: orderId,
        description: `Recurring notification received but no customer email found. orderId: ${orderId}`,
        details: payload,
      });
      return { status: 'OK' };
    }

    const user = await this.prisma.user.findUnique({
      where: { email: userEmail },
      include: {
        subscriptions: {
          where: { status: SubscriptionStatus.ACTIVE },
          include: { plan: true },
          take: 1,
        },
      },
    });

    if (!user) {
      console.warn(
        `[Recurring Notification] User not found for email: ${userEmail}`,
      );
      await this.logsService.create({
        actionType: LogActionType.SUBSCRIPTION_WEBHOOK,
        entityType: 'RecurringPayment',
        entityId: orderId,
        description: `Recurring notification received but user not found for email: ${userEmail}`,
        details: payload,
      });
      return { status: 'OK' };
    }

    const activePlan = user.subscriptions[0]?.plan;

    if (!activePlan) {
      console.warn(
        `[Recurring Notification] No active plan for user: ${user.id}`,
      );
      await this.logsService.create({
        userId: user.id,
        actionType: LogActionType.SUBSCRIPTION_WEBHOOK,
        entityType: 'RecurringPayment',
        entityId: orderId,
        description: `Recurring notification received but user has no active plan. orderId: ${orderId}`,
        details: payload,
      });
      return { status: 'OK' };
    }

    // Buat PaymentTransaction record untuk recurring charge ini
    const newPayment = await this.prisma.paymentTransaction.create({
      data: {
        orderId,
        userId: user.id,
        planId: activePlan.id,
        amount: parseFloat(grossAmount),
        status: isSuccess
          ? PaymentStatus.SUCCESS
          : isFailed
            ? PaymentStatus.FAILED
            : PaymentStatus.PENDING,
        midtransResponse: payload,
      },
    });

    if (isSuccess) {
      await this.activateSubscriptionForPayment({
        userId: user.id,
        plan: activePlan,
        paymentId: newPayment.id,
        description: `Auto-recurring payment success for order ${orderId}. Subscription renewed to ${activePlan.name}`,
      });
    } else if (isFailed) {
      await this.logsService.create({
        userId: user.id,
        actionType: LogActionType.PAYMENT_FAILED,
        entityType: 'PaymentTransaction',
        entityId: newPayment.id,
        description: `Auto-recurring payment failed for order ${orderId}. Subscription may expire soon.`,
        details: { orderId, transactionStatus },
      });

      await this.userNotificationsService.create({
        userId: user.id,
        type: NotificationType.PAYMENT_FAILED,
        title: 'Payment failed',
        body: `Your recurring payment for ${activePlan.name} could not be completed. Your subscription may expire soon.`,
        data: { orderId, paymentId: newPayment.id },
      });
    }

    return { status: 'OK' };
  }

  /**
   * Handle notifikasi dari Midtrans ketika user berhasil/gagal linking/unlinking akun GoPay.
   *
   * Midtrans mengirim payload dengan field:
   * - account_id     : ID akun GoPay di sisi Midtrans
   * - customer_id    : ID user di sistem kita (userId yang dikirim saat buat token GoPay)
   * - payment_type   : "gopay"
   * - account_status : "ENABLED" (linked) | "DISABLED" (unlinked)
   *
   * Endpoint harus selalu return 2xx agar Midtrans tidak retry.
   */
  async handleGopayLinkNotification(payload: any) {
    const {
      account_id: accountId,
      customer_id: customerId,
      payment_type: paymentType,
      account_status: accountStatus,
    } = payload;

    console.log(
      `[GoPay Link Notification] customer: ${customerId}, account: ${accountId}, status: ${accountStatus}`,
    );

    try {
      await this.logsService.create({
        userId: customerId ?? null,
        actionType: LogActionType.SUBSCRIPTION_WEBHOOK,
        entityType: 'GopayAccount',
        entityId: accountId ?? 'unknown',
        description: `GoPay account ${accountStatus} for customer ${customerId} (payment_type: ${paymentType})`,
        details: payload,
      });
    } catch (err) {
      // Jangan lempar error — Midtrans akan retry jika response bukan 2xx
      console.error('[GoPay Link Notification] Failed to write log:', err);
    }

    return { status: 'OK' };
  }

  /**
   * Plan durations are stored in months, but renewals/upgrades extend by a
   * fixed number of days rather than calendar months: 1 month -> 30 days,
   * 6 months -> 180 days, 12 months (1 year) -> 365 days.
   */
  private getDurationDays(durationMonths: number | null): number | null {
    if (durationMonths == null) return null;
    const map: Record<number, number> = { 1: 30, 6: 180, 12: 365 };
    return map[durationMonths] ?? durationMonths * 30;
  }

  // Serialize fulfillment and expiration for the same user's subscription.
  private async lockSubscriptionOwner(
    tx: Prisma.TransactionClient,
    userId: string,
  ) {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
  }

  private async activateSubscriptionForPayment(params: {
    userId: string;
    plan: SubscriptionPlan;
    paymentId: string;
    description: string;
    settlePayfestPayment?: boolean;
  }) {
    const { userId, plan, paymentId, description, settlePayfestPayment } =
      params;

    const result = await this.prisma.$transaction(async (tx) => {
      await this.lockSubscriptionOwner(tx, userId);

      if (settlePayfestPayment) {
        const settled = await tx.paymentTransaction.updateMany({
          where: { id: paymentId, status: { not: PaymentStatus.SUCCESS } },
          data: { status: PaymentStatus.SUCCESS },
        });
        if (!settled.count) return null;
      } else {
        const fulfilled = await tx.log.findFirst({
          where: {
            actionType: LogActionType.PAYMENT_SUCCESS,
            entityType: 'PaymentTransaction',
            entityId: paymentId,
          },
          select: { id: true },
        });
        if (fulfilled) return null;
      }

      const now = new Date();
      const active = await tx.userSubscription.findFirst({
        where: { userId, status: SubscriptionStatus.ACTIVE },
        orderBy: { createdAt: 'desc' },
        include: { plan: true },
      });
      const remainingUntil =
        active?.endDate && active.endDate > now ? active.endDate : null;
      const durationDays = this.getDurationDays(plan.durationMonths);
      const isDowngrade = !!(
        active &&
        remainingUntil &&
        durationDays &&
        planTier(plan.code) < planTier(active.plan.code)
      );
      const baseDate = remainingUntil ?? now;
      const endDate = durationDays
        ? new Date(baseDate.getTime() + durationDays * 24 * 60 * 60 * 1000)
        : null;

      if (isDowngrade) {
        // The purchase supersedes the previous unpaid plan change.
        if (active.scheduledPlanId) {
          await tx.userSubscription.update({
            where: { id: active.id },
            data: { scheduledPlanId: null },
          });
        }
      } else {
        await tx.userSubscription.updateMany({
          where: { userId, status: SubscriptionStatus.ACTIVE },
          data: { status: SubscriptionStatus.EXPIRED },
        });
      }
      await tx.userSubscription.create({
        data: {
          userId,
          subscriptionPlanId: plan.id,
          status: isDowngrade
            ? SubscriptionStatus.SCHEDULED
            : SubscriptionStatus.ACTIVE,
          startDate: isDowngrade ? baseDate : now,
          endDate,
        },
      });
      const message = isDowngrade
        ? `${plan.name} will start after your current subscription and any earlier scheduled purchases end.`
        : `Your payment was successful. Plan activated: ${plan.name}.`;
      await tx.log.create({
        data: {
          userId,
          actionType: LogActionType.PAYMENT_SUCCESS,
          entityType: 'PaymentTransaction',
          entityId: paymentId,
          description: isDowngrade ? message : description,
          details: { paymentId, planCode: plan.code, scheduled: isDowngrade },
        },
      });

      return { message, isDowngrade };
    });
    if (!result) return;

    await this.userNotificationsService.create({
      userId,
      type: NotificationType.PAYMENT_SUCCESS,
      title: 'Payment successful',
      body: result.message,
      data: { paymentId, planCode: plan.code },
    });

    await this.adminNotificationsService.fanOutToAllActiveAdmins({
      type: NotificationType.PAYMENT_SUCCESS,
      title: 'Payment received',
      body: result.isDowngrade ? result.message : description,
      data: { paymentId, userId, planCode: plan.code },
    });
  }

  /**
   * Self-service downgrade (including cancel, which is a downgrade to
   * FREE). No payment is involved: the user keeps access to their current
   * plan until it naturally expires, at which point `expireSubscriptions()`
   * applies the scheduled plan.
   */
  async scheduleDowngrade(userId: string, planCode: string) {
    const targetPlan = await this.getPlanByCode(planCode);
    const active = await this.prisma.userSubscription.findFirst({
      where: { userId, status: SubscriptionStatus.ACTIVE },
      include: { plan: true },
    });
    if (!active) {
      throw new BadRequestException('You are already on the Free plan.');
    }
    if (active.plan.code === PREMIUM_PROMO_PLAN_CODE) {
      throw new BadRequestException(
        'Promo Premium gratis akan berakhir otomatis dan akun kembali ke paket Gratis — tidak perlu dibatalkan.',
      );
    }
    if (
      !active.endDate ||
      active.endDate <= new Date() ||
      !targetPlan.isActive ||
      targetPlan.code === PREMIUM_PROMO_PLAN_CODE ||
      targetPlan.code === 'BUSINESS_MEMBER' ||
      planTier(targetPlan.code) >= planTier(active.plan.code)
    ) {
      throw new BadRequestException(
        'You can only downgrade to a lower-tier plan.',
      );
    }

    const updated = await this.prisma.userSubscription.update({
      where: { id: active.id },
      data: { scheduledPlanId: targetPlan.id },
      include: { plan: true, scheduledPlan: true },
    });

    await this.logsService.create({
      userId,
      actionType: LogActionType.SUBSCRIPTION_DOWNGRADE_SCHEDULED,
      entityType: 'UserSubscription',
      entityId: active.id,
      description: `User scheduled downgrade from ${active.plan.name} to ${targetPlan.name}, effective ${active.endDate?.toISOString() ?? 'N/A'}`,
      details: { fromPlanCode: active.plan.code, toPlanCode: targetPlan.code },
    });

    return {
      currentPlan: updated.plan.code,
      scheduledPlan: updated.scheduledPlan?.code ?? null,
      effectiveDate: updated.endDate,
    };
  }

  async cancelScheduledDowngrade(userId: string) {
    const active = await this.prisma.userSubscription.findFirst({
      where: {
        userId,
        status: SubscriptionStatus.ACTIVE,
        scheduledPlanId: { not: null },
      },
    });
    if (!active) {
      throw new BadRequestException('No scheduled plan change to cancel.');
    }

    await this.prisma.userSubscription.update({
      where: { id: active.id },
      data: { scheduledPlanId: null },
    });

    await this.logsService.create({
      userId,
      actionType: LogActionType.SUBSCRIPTION_DOWNGRADE_CANCELLED,
      entityType: 'UserSubscription',
      entityId: active.id,
      description: 'User cancelled their scheduled plan downgrade.',
      details: {},
    });

    return { message: 'Scheduled downgrade cancelled.' };
  }

  async submitManualPayment(
    userId: string,
    planCode: string,
    file: Express.Multer.File,
  ) {
    const allowedMimeTypes = [
      'image/jpeg',
      'image/png',
      'image/jpg',
      'image/webp',
      'application/pdf',
    ];
    if (!allowedMimeTypes.includes(file.mimetype)) {
      throw new BadRequestException(
        'Invalid file type. Only JPEG, PNG, WebP images or PDF are allowed',
      );
    }
    const maxSize = 5 * 1024 * 1024; // 5MB
    if (file.size > maxSize) {
      throw new BadRequestException('File size must not exceed 5MB');
    }

    const plan = await this.getPlanByCode(planCode);
    const orderId = `MANUAL-${userId.substring(0, 8)}-${Date.now()}`;
    const amount = Number(plan.discountPrice || plan.price);

    const fileExtension = file.originalname.split('.').pop();
    const proofImageUrl = `manual-payments/${userId}/${Date.now()}-${randomUUID()}.${fileExtension}`;
    await this.minioService.uploadFile(file, proofImageUrl);

    const payment = await this.prisma.paymentTransaction.create({
      data: {
        orderId,
        userId,
        planId: plan.id,
        amount,
        method: PaymentMethod.MANUAL_TRANSFER,
        status: PaymentStatus.PENDING_REVIEW,
        proofImageUrl,
      },
    });

    await this.logsService.create({
      userId,
      actionType: LogActionType.PAYMENT_MANUAL_SUBMITTED,
      entityType: 'PaymentTransaction',
      entityId: payment.id,
      description: `User submitted a manual transfer proof for ${plan.name}`,
      details: { orderId, planCode, amount },
    });

    await this.adminNotificationsService.fanOutToAllActiveAdmins({
      type: NotificationType.PAYMENT_PENDING_REVIEW,
      title: 'Manual payment awaiting review',
      body: `A manual transfer proof for ${plan.name} needs review.`,
      data: { orderId, paymentId: payment.id, planCode },
    });

    return payment;
  }

  async approveManualPayment(paymentId: string, adminId: string) {
    const payment = await this.prisma.paymentTransaction.findFirst({
      where: {
        id: paymentId,
        method: PaymentMethod.MANUAL_TRANSFER,
        status: PaymentStatus.PENDING_REVIEW,
      },
      include: { plan: true },
    });
    if (!payment) {
      throw new NotFoundException(
        'Pending manual payment not found for the given id',
      );
    }

    await this.prisma.paymentTransaction.update({
      where: { id: paymentId },
      data: {
        status: PaymentStatus.SUCCESS,
        approvedByAdminId: adminId,
        approvedAt: new Date(),
      },
    });

    await this.activateSubscriptionForPayment({
      userId: payment.userId,
      plan: payment.plan,
      paymentId: payment.id,
      description: `Manual payment approved for order ${payment.orderId}. Plan upgraded to ${payment.plan.name}`,
    });

    await this.logsService.create({
      userId: payment.userId,
      adminId,
      actionType: LogActionType.PAYMENT_MANUAL_APPROVED,
      entityType: 'PaymentTransaction',
      entityId: payment.id,
      description: `Manual payment for order ${payment.orderId} approved by admin`,
      details: { orderId: payment.orderId, planCode: payment.plan.code },
    });

    return this.prisma.paymentTransaction.findUnique({
      where: { id: paymentId },
      include: { plan: true },
    });
  }

  async rejectManualPayment(
    paymentId: string,
    adminId: string,
    reason?: string,
  ) {
    const payment = await this.prisma.paymentTransaction.findFirst({
      where: {
        id: paymentId,
        method: PaymentMethod.MANUAL_TRANSFER,
        status: PaymentStatus.PENDING_REVIEW,
      },
      include: { plan: true },
    });
    if (!payment) {
      throw new NotFoundException(
        'Pending manual payment not found for the given id',
      );
    }

    const updated = await this.prisma.paymentTransaction.update({
      where: { id: paymentId },
      data: {
        status: PaymentStatus.FAILED,
        approvedByAdminId: adminId,
        rejectionReason: reason ?? null,
      },
    });

    await this.logsService.create({
      userId: payment.userId,
      adminId,
      actionType: LogActionType.PAYMENT_MANUAL_REJECTED,
      entityType: 'PaymentTransaction',
      entityId: payment.id,
      description: `Manual payment for order ${payment.orderId} rejected by admin`,
      details: { orderId: payment.orderId, reason },
    });

    await this.userNotificationsService.create({
      userId: payment.userId,
      type: NotificationType.PAYMENT_FAILED,
      title: 'Payment rejected',
      body: `Your manual payment for ${payment.plan.name} was rejected.${reason ? ` Reason: ${reason}` : ''}`,
      data: {
        orderId: payment.orderId,
        paymentId: payment.id,
        rejectionReason: reason ?? null,
      },
    });

    return updated;
  }

  async listPayments(params: {
    page?: number;
    limit?: number;
    status?: PaymentStatus;
    method?: PaymentMethod;
    planId?: string;
  }) {
    const page = params.page && params.page > 0 ? params.page : 1;
    const limit = params.limit && params.limit > 0 ? params.limit : 20;
    const skip = (page - 1) * limit;

    const where: {
      status?: PaymentStatus;
      method?: PaymentMethod;
      planId?: string;
    } = {};
    if (params.status) where.status = params.status;
    if (params.method) where.method = params.method;
    if (params.planId) where.planId = params.planId;

    const [data, total] = await Promise.all([
      this.prisma.paymentTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          plan: { select: { name: true, code: true } },
          user: { select: { id: true, username: true, email: true } },
        },
      }),
      this.prisma.paymentTransaction.count({ where }),
    ]);

    const dataWithResolvedProof = await Promise.all(
      data.map(async (payment) => {
        if (!payment.proofImageUrl) return payment;
        try {
          const proofImageUrl = await this.minioService.getFileUrl(
            payment.proofImageUrl,
          );
          return { ...payment, proofImageUrl };
        } catch {
          return payment;
        }
      }),
    );

    return {
      data: dataWithResolvedProof,
      meta: { total, page, limit, lastPage: Math.ceil(total / limit) },
    };
  }

  private async logCheckoutToSheets(data: {
    userId: string;
    email: string;
    fullName: string;
    planCode: string;
    planName: string;
    amount: number;
    orderId: string;
  }) {
    const webhookUrl = this.configService.get<string>(
      'GOOGLE_SHEETS_WEBHOOK_URL',
    );
    if (!webhookUrl) return;

    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  }

  @Cron('0 1 * * *')
  async expirePendingPayments() {
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    this.logger.log(
      `[ExpirePendingPayments] Marking PENDING payments older than ${oneDayAgo.toISOString()} as FAILED.`,
    );

    const stale = await this.prisma.paymentTransaction.findMany({
      where: {
        status: PaymentStatus.PENDING,
        createdAt: { lt: oneDayAgo },
      },
      select: { id: true, userId: true, orderId: true },
    });

    if (stale.length === 0) {
      this.logger.log(
        '[ExpirePendingPayments] No stale pending payments found.',
      );
      return;
    }

    const ids = stale.map((p) => p.id);

    await this.prisma.paymentTransaction.updateMany({
      where: { id: { in: ids } },
      data: { status: PaymentStatus.FAILED },
    });

    await this.prisma.log.createMany({
      data: stale.map((p) => ({
        userId: p.userId,
        actionType: LogActionType.PAYMENT_FAILED,
        entityType: 'PaymentTransaction',
        entityId: p.id,
        description: `Payment ${p.orderId} auto-failed: still PENDING after 24 hours.`,
        details: { orderId: p.orderId },
      })),
    });

    this.logger.log(
      `[ExpirePendingPayments] Marked ${ids.length} payment(s) as FAILED: ${ids.join(', ')}`,
    );
  }

  @Cron('* * * * *', { waitForCompletion: true })
  async expireSubscriptions() {
    const now = new Date();
    const candidates = await this.prisma.userSubscription.findMany({
      where: {
        OR: [
          { status: SubscriptionStatus.ACTIVE, endDate: { lte: now } },
          {
            status: SubscriptionStatus.SCHEDULED,
            user: {
              subscriptions: { none: { status: SubscriptionStatus.ACTIVE } },
            },
          },
        ],
      },
      select: { userId: true },
      distinct: ['userId'],
    });

    for (const { userId } of candidates) {
      const shouldGrantPromo = await this.prisma.$transaction(async (tx) => {
        await this.lockSubscriptionOwner(tx, userId);
        const active = await tx.userSubscription.findFirst({
          where: { userId, status: SubscriptionStatus.ACTIVE },
          include: { scheduledPlan: true },
          orderBy: { createdAt: 'desc' },
        });
        if (active && (!active.endDate || active.endDate > now)) return false;

        const queued = await tx.userSubscription.findFirst({
          where: { userId, status: SubscriptionStatus.SCHEDULED },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });
        if (!active && !queued) return false;

        if (active) {
          await tx.userSubscription.update({
            where: { id: active.id },
            data: { status: SubscriptionStatus.EXPIRED },
          });
        }

        if (queued) {
          const duration = queued.endDate
            ? queued.endDate.getTime() - queued.startDate.getTime()
            : null;
          await tx.userSubscription.update({
            where: { id: queued.id },
            data: {
              status: SubscriptionStatus.ACTIVE,
              startDate: now,
              endDate:
                duration === null ? null : new Date(now.getTime() + duration),
              scheduledPlanId: active?.scheduledPlanId ?? null,
            },
          });
        } else if (
          active?.scheduledPlan &&
          active.scheduledPlan.code !== 'FREE'
        ) {
          const days = this.getDurationDays(
            active.scheduledPlan.durationMonths,
          );
          await tx.userSubscription.create({
            data: {
              userId,
              subscriptionPlanId: active.scheduledPlan.id,
              status: SubscriptionStatus.ACTIVE,
              startDate: now,
              endDate: days
                ? new Date(now.getTime() + days * 24 * 60 * 60 * 1000)
                : null,
            },
          });
        }

        if (active) {
          await tx.log.create({
            data: {
              userId,
              actionType: LogActionType.SUBSCRIPTION_WEBHOOK,
              entityType: 'UserSubscription',
              entityId: active.id,
              description:
                'Subscription expired automatically via scheduled job.',
              details: {
                scheduledPlanCode: active.scheduledPlan?.code ?? null,
              },
            },
          });
        }
        return (
          !queued &&
          (!active?.scheduledPlan || active.scheduledPlan.code === 'FREE')
        );
      });

      if (shouldGrantPromo) {
        await this.premiumPromoService.grantToUser(userId).catch((err) => {
          this.logger.error(
            `Premium promo grant failed for ${userId}: ${String(err)}`,
          );
        });
      }
    }
  }
}
