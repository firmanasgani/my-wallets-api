import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { LogsModule } from '../../logs/logs.module';
import { NotificationsModule } from '../../notifications/notifications.module';
import { PremiumPromoService } from './premium-promo.service';

@Module({
  imports: [PrismaModule, LogsModule, NotificationsModule],
  providers: [PremiumPromoService],
  exports: [PremiumPromoService],
})
export class PromoModule {}
