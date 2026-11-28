ALTER TYPE "SubscriptionStatus" ADD VALUE 'SCHEDULED';
CREATE INDEX "UserSubscription_status_endDate_idx" ON "UserSubscription"("status", "endDate");
