import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Company, InvoiceStatus, LogActionType, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { MinioService } from '../../../common/minio/minio.service';
import { LogsService } from '../../../logs/logs.service';
import {
  PreviewInvoiceTemplateDto,
  UpdateInvoiceTemplateDto,
} from '../dto/update-invoice-template.dto';
import {
  DEFAULT_INVOICE_TEMPLATE,
  InvoiceTemplateSettings,
  pickTemplateSettings,
} from './invoice-template.defaults';
import {
  buildInvoiceEmailHtml,
  InvoiceEmailData,
  toInvoiceEmailData,
} from '../invoice-email.template';

export interface CompanyLogo {
  buffer: Buffer;
  contentType: string;
  filename: string;
}

/** Image types that email clients render reliably. */
const EMAIL_SAFE_IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
];

@Injectable()
export class InvoiceTemplateService {
  private readonly logger = new Logger(InvoiceTemplateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly minioService: MinioService,
    private readonly logsService: LogsService,
  ) {}

  /** Saved template, or defaults when the company never customised it. */
  async getSettings(companyId: string): Promise<InvoiceTemplateSettings> {
    const row = await this.prisma.invoiceTemplate.findUnique({
      where: { companyId },
    });
    return pickTemplateSettings(row);
  }

  async get(companyId: string) {
    const row = await this.prisma.invoiceTemplate.findUnique({
      where: { companyId },
    });
    return {
      ...pickTemplateSettings(row),
      isCustomized: !!row,
      updatedAt: row?.updatedAt ?? null,
    };
  }

  async upsert(
    userId: string,
    company: Company,
    dto: UpdateInvoiceTemplateDto,
  ) {
    const data = this.normalize(dto);
    await this.prisma.invoiceTemplate.upsert({
      where: { companyId: company.id },
      create: { ...DEFAULT_INVOICE_TEMPLATE, ...data, companyId: company.id },
      update: data,
    });

    await this.logsService.create({
      userId,
      actionType: LogActionType.BUSINESS_INVOICE_TEMPLATE_UPDATE,
      entityType: 'InvoiceTemplate',
      entityId: company.id,
      description: `Invoice template updated for company "${company.name}".`,
      details: { ...data },
    });

    return this.get(company.id);
  }

  async reset(userId: string, company: Company) {
    await this.prisma.invoiceTemplate.deleteMany({
      where: { companyId: company.id },
    });
    await this.logsService.create({
      userId,
      actionType: LogActionType.BUSINESS_INVOICE_TEMPLATE_UPDATE,
      entityType: 'InvoiceTemplate',
      entityId: company.id,
      description: `Invoice template reset to default for company "${company.name}".`,
      details: null,
    });
    return this.get(company.id);
  }

  /**
   * Render email HTML for the editor preview using *unsaved* settings.
   * The logo is inlined as a data URI (cid: only works inside real emails).
   */
  async preview(company: Company, dto: PreviewInvoiceTemplateDto) {
    const { invoiceId, ...settingsDto } = dto;
    const saved = await this.getSettings(company.id);
    const template = { ...saved, ...this.normalize(settingsDto) };

    let data: InvoiceEmailData;
    if (invoiceId) {
      const invoice = await this.prisma.invoice.findFirst({
        where: { id: invoiceId, companyId: company.id },
        include: {
          company: true,
          items: true,
          paymentBankAccount: true,
          taxConfig: true,
        },
      });
      if (!invoice) throw new NotFoundException('Invoice not found.');
      data = toInvoiceEmailData(invoice);
    } else {
      data = this.sampleData(company);
    }

    const logo = await this.getCompanyLogo(company);
    const logoSrc = logo
      ? `data:${logo.contentType};base64,${logo.buffer.toString('base64')}`
      : null;
    return { html: buildInvoiceEmailHtml(data, { template, logoSrc }) };
  }

  /**
   * Load the company logo from storage. Returns null (never throws) so a
   * storage hiccup does not block sending the invoice itself.
   */
  async getCompanyLogo(
    company: Pick<Company, 'id' | 'logoUrl'>,
  ): Promise<CompanyLogo | null> {
    if (!company.logoUrl) return null;
    try {
      const { buffer, contentType } = await this.minioService.getFileBuffer(
        company.logoUrl,
      );
      const type = contentType.toLowerCase();
      if (!EMAIL_SAFE_IMAGE_TYPES.includes(type)) {
        this.logger.warn(
          `Company ${company.id} logo has unsupported type "${type}", skipping.`,
        );
        return null;
      }
      const ext = company.logoUrl.split('.').pop() || 'png';
      return { buffer, contentType: type, filename: `logo.${ext}` };
    } catch (err) {
      this.logger.warn(`Could not load logo for company ${company.id}: ${err}`);
      return null;
    }
  }

  // ───────────────────────────────────────────────────

  /** Strip undefined, uppercase hex colours, trim texts (empty → null). */
  private normalize(
    dto: UpdateInvoiceTemplateDto,
  ): Partial<InvoiceTemplateSettings> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(dto)) {
      if (v === undefined) continue;
      if (typeof v === 'string' && k.endsWith('Color'))
        out[k] = v.toUpperCase();
      else if (k === 'termsText' || k === 'footerText')
        out[k] = typeof v === 'string' && v.trim() ? v.trim() : null;
      else if (k === 'title') out[k] = String(v).trim();
      else out[k] = v;
    }
    return out as Partial<InvoiceTemplateSettings>;
  }

  private sampleData(company: Company): InvoiceEmailData {
    const D = (n: number) => new Prisma.Decimal(n);
    const now = new Date();
    const due = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
    const rate = Number(company.taxRate);
    const taxOn = company.taxEnabled;
    const items = [
      {
        description: 'Jasa desain logo & identitas visual',
        quantity: D(1),
        unitPrice: D(3500000),
        discountAmount: D(250000),
        taxable: true,
      },
      {
        description: 'Konsultasi strategi brand (jam)',
        quantity: D(4),
        unitPrice: D(450000),
        discountAmount: D(0),
        taxable: true,
      },
      {
        description: 'Cetak kartu nama (box)',
        quantity: D(2),
        unitPrice: D(175000),
        discountAmount: D(0),
        taxable: false,
      },
    ].map((i) => {
      const net = i.quantity.mul(i.unitPrice).sub(i.discountAmount);
      const taxRate = i.taxable && taxOn ? D(rate) : D(0);
      const taxAmount = net.mul(taxRate).div(100);
      return { ...i, taxRate, taxAmount, total: net.add(taxAmount) };
    });
    const subtotal = items.reduce(
      (a, i) => a.add(i.quantity.mul(i.unitPrice).sub(i.discountAmount)),
      D(0),
    );
    const taxAmount = items.reduce((a, i) => a.add(i.taxAmount), D(0));

    return {
      companyName: company.name,
      companyAddress: company.address,
      companyPhone: company.phone,
      companyEmail: company.email,
      companyNpwp: company.npwp,
      invoiceNumber: `INV-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-0001`,
      status: InvoiceStatus.SENT,
      issueDate: now,
      dueDate: due,
      clientName: 'PT Contoh Pelanggan',
      clientEmail: 'finance@contoh.co.id',
      clientAddress: 'Jl. Sudirman No. 1, Jakarta',
      subtotal,
      taxAmount,
      totalAmount: subtotal.add(taxAmount),
      amountPaid: D(0),
      notes: 'Terima kasih atas kepercayaan Anda.',
      cancelReason: null,
      items,
      bankName: 'Bank Contoh',
      bankAccountNumber: '1234567890',
      bankAccountHolder: company.name,
      companyTaxEnabled: taxOn,
      companyTaxRate: rate.toString(),
      withholdingTaxAmount: D(0),
      taxConfigName: null,
      taxConfigType: null,
      taxConfigRate: null,
    };
  }
}
