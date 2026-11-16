import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { LogsModule } from '../logs/logs.module';
import { MinioModule } from '../common/minio/minio.module';
import { DemoDataCleanupService } from './demo-data-cleanup.service';

@Module({
  imports: [PrismaModule, LogsModule, MinioModule],
  providers: [DemoDataCleanupService],
  exports: [DemoDataCleanupService],
})
export class DemoModule {}
