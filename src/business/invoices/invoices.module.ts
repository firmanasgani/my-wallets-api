import { Module } from '@nestjs/common';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';
import { InvoiceOverdueCron } from './invoice-overdue.cron';
import { InvoiceTemplateController } from './template/invoice-template.controller';
import { InvoiceTemplateService } from './template/invoice-template.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { LogsModule } from '../../logs/logs.module';
import { MinioModule } from '../../common/minio/minio.module';

@Module({
  imports: [PrismaModule, LogsModule, MinioModule],
  controllers: [InvoicesController, InvoiceTemplateController],
  providers: [InvoicesService, InvoiceOverdueCron, InvoiceTemplateService],
  exports: [InvoicesService, InvoiceTemplateService],
})
export class InvoicesModule {}
