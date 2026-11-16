-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "LogActionType" ADD VALUE 'SUBSCRIPTION_PROMO_GRANTED';
ALTER TYPE "LogActionType" ADD VALUE 'DEMO_DATA_CLEANUP';

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "premiumPromoGrantedAt" TIMESTAMP(3),
ADD COLUMN     "resetPasswordOtpFailedAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "resetPasswordOtpRequestCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "resetPasswordOtpSentAt" TIMESTAMP(3),
ADD COLUMN     "resetPasswordOtpWindowStart" TIMESTAMP(3);


-- "Premium gratis 3 bulan pertama" promo plan.
-- isActive = false: hidden from the plan list and rejected at checkout;
-- it is only ever granted by PremiumPromoService.
INSERT INTO "SubscriptionPlan" ("id", "name", "code", "description", "price", "discountPrice", "durationMonths", "isActive", "createdAt", "updatedAt")
VALUES (
  'plan_premium_promo_3m',
  'Premium (Promo Gratis 3 Bulan)',
  'PREMIUM_PROMO_3M',
  'Promo: semua fitur Premium gratis selama 3 bulan pertama untuk pengguna paket Gratis.',
  0,
  NULL,
  3,
  false,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("code") DO NOTHING;
