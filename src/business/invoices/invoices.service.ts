import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { MinioService } from '../../common/minio/minio.service';
import { Company, InvoiceStatus, LogActionType, Prisma, TaxType } from '@prisma/client';
import { LogsService } from '../../logs/logs.service';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { UpdateInvoiceDto } from './dto/update-invoice.dto';
import { PayInvoiceDto } from './dto/pay-invoice.dto';
import { randomUUID } from 'crypto';
import { Resend } from 'resend';
import {
  buildInvoiceEmailHtml,
  INVOICE_LOGO_CID,
  toInvoiceEmailData,
} from './invoice-email.template';
import { InvoiceTemplateService } from './template/invoice-template.service';
import { isDemoEmail } from '../../common/demo-account';
import { CancelInvoiceDto } from './dto/update-invoice-template.dto';

const EMAIL_COOLDOWN_MS = 10 * 60 * 1000; // 10 menit

/** Unpaid statuses that may be cancelled (voided) or deleted. */
const CANCELLABLE_STATUSES: InvoiceStatus[] = [
  InvoiceStatus.DRAFT,
  InvoiceStatus.SENT,
  InvoiceStatus.OVERDUE,
];
const DELETABLE_STATUSES: InvoiceStatus[] = [...CANCELLABLE_STATUSES, InvoiceStatus.CANCELLED];

const INVOICE_EMAIL_INCLUDE = {
  company: true,
  items: true,
  paymentBankAccount: true,
  taxConfig: true,
} satisfies Prisma.InvoiceInclude;

type InvoiceForEmail = Prisma.InvoiceGetPayload<{ include: typeof INVOICE_EMAIL_INCLUDE }>;

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);
  private readonly emailCooldown = new Map<string, Date>();

  constructor(
    private prisma: PrismaService,
    private logsService: LogsService,
    private minioService: MinioService,
    private templateService: InvoiceTemplateService,
  ) {}

  private isDemoEmail(email: string | null | undefined) {
    return isDemoEmail(email);
  }

  /**
   * Render the invoice with the company's template and send it via Resend.
   * The company logo is attached inline (CID) — the most widely supported way
   * to show images in email (Gmail blocks data: URIs, presigned URLs expire).
   */
  private async deliverInvoiceEmail(invoice: InvoiceForEmail, to: string) {
    const [template, logo] = await Promise.all([
      this.templateService.getSettings(invoice.companyId),
      this.templateService.getCompanyLogo(invoice.company),
    ]);
    const inlineLogo = logo && template.showLogo ? logo : null;

    const html = buildInvoiceEmailHtml(toInvoiceEmailData(invoice), {
      template,
      logoSrc: inlineLogo ? `cid:${INVOICE_LOGO_CID}` : null,
    });

    const resend = new Resend(process.env.RESEND_API_KEY);
    const from = (process.env.SMTP_FROM || 'Moneytory <noreply@moneytory.com>').replace(/^["']|["']$/g, '');
    const title = template.title?.trim() || 'Invoice';
    const subject =
      invoice.status === InvoiceStatus.CANCELLED
        ? `[Dibatalkan] ${title} ${invoice.invoiceNumber} dari ${invoice.company.name}`
        : `${title} ${invoice.invoiceNumber} dari ${invoice.company.name}`;

    const { error } = await resend.emails.send({
      from,
      to,
      subject,
      html,
      ...(inlineLogo
        ? {
            attachments: [
              {
                filename: inlineLogo.filename,
                content: inlineLogo.buffer,
                contentType: inlineLogo.contentType,
                contentId: INVOICE_LOGO_CID,
              },
            ],
          }
        : {}),
    });
    // The Resend SDK reports API failures via `error` instead of throwing.
    if (error) throw new Error(`${error.name}: ${error.message}`);
  }

  // ───────────────────────────────────────────────────
  // Helpers
  // ───────────────────────────────────────────────────

  private async generateInvoiceNumber(companyId: string): Promise<string> {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const prefix = `INV-${yyyy}-${mm}-`;

    const last = await this.prisma.invoice.findFirst({
      where: { companyId, invoiceNumber: { startsWith: prefix } },
      orderBy: { invoiceNumber: 'desc' },
      select: { invoiceNumber: true },
    });

    let seq = 1;
    if (last) {
      const parts = last.invoiceNumber.split('-');
      seq = parseInt(parts[parts.length - 1], 10) + 1;
    }

    return `${prefix}${String(seq).padStart(4, '0')}`;
  }

  private computeItems(
    rawItems: Array<{
      description: string;
      quantity: number;
      unitPrice: number;
      taxable?: boolean;
      discountAmount?: number;
    }>,
    taxEnabled: boolean,
    taxRate: Prisma.Decimal,
  ) {
    return rawItems.map((item) => {
      const qty = new Prisma.Decimal(item.quantity);
      const price = new Prisma.Decimal(item.unitPrice);
      const discount = new Prisma.Decimal(item.discountAmount ?? 0);
      const lineSubtotal = qty.mul(price);
      const lineAfterDiscount = lineSubtotal.sub(discount);
      const shouldTax = item.taxable && taxEnabled;
      const itemTaxRate = shouldTax ? taxRate : new Prisma.Decimal(0);
      const taxAmount = shouldTax
        ? lineAfterDiscount.mul(taxRate).div(100)
        : new Prisma.Decimal(0);
      const total = lineAfterDiscount.add(taxAmount);

      return {
        description: item.description,
        quantity: qty,
        unitPrice: price,
        discountAmount: discount,
        taxable: item.taxable ?? false,
        taxRate: itemTaxRate,
        taxAmount,
        total,
      };
    });
  }

  private computeTotals(computedItems: ReturnType<typeof this.computeItems>) {
    const subtotal = computedItems.reduce(
      (acc, i) => acc.add(i.quantity.mul(i.unitPrice).sub(i.discountAmount)),
      new Prisma.Decimal(0),
    );
    const taxAmount = computedItems.reduce(
      (acc, i) => acc.add(i.taxAmount),
      new Prisma.Decimal(0),
    );
    return { subtotal, taxAmount, totalAmount: subtotal.add(taxAmount) };
  }

  // ───────────────────────────────────────────────────
  // CRUD
  // ───────────────────────────────────────────────────

  async findAll(
    company: Company,
    status?: InvoiceStatus,
    search?: string,
    startDate?: string,
    endDate?: string,
    contactId?: string,
    page = 1,
    limit = 20,
  ) {
    const skip = (page - 1) * limit;
    const where: Prisma.InvoiceWhereInput = {
      companyId: company.id,
      ...(status ? { status } : {}),
      ...(contactId ? { contactId } : {}),
      ...(startDate || endDate
        ? {
            issueDate: {
              ...(startDate ? { gte: new Date(startDate) } : {}),
              ...(endDate ? { lte: new Date(endDate) } : {}),
            },
          }
        : {}),
      ...(search
        ? {
            OR: [
              { invoiceNumber: { contains: search, mode: 'insensitive' } },
              { clientName: { contains: search, mode: 'insensitive' } },
              { clientEmail: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        include: { items: true, contact: { select: { id: true, name: true, type: true } } },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.invoice.count({ where }),
    ]);

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async findById(companyId: string, id: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, companyId },
      include: {
        items: true,
        contact: true,
        attachments: true,
        paymentBankAccount: true,
        taxConfig: true,
        company: { select: { taxEnabled: true, taxRate: true } },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    return invoice;
  }

  async create(userId: string, company: Company, dto: CreateInvoiceDto) {
    let clientName = dto.clientName ?? '';
    let clientEmail = dto.clientEmail ?? null;
    let clientAddress = dto.clientAddress ?? null;

    if (dto.contactId) {
      const contact = await this.prisma.contact.findFirst({
        where: { id: dto.contactId, companyId: company.id },
      });
      if (!contact) throw new NotFoundException('Contact not found in this company.');
      clientName = contact.name;
      clientEmail = contact.email ?? null;
      clientAddress = contact.address ?? null;
    }

    if (!clientName) {
      throw new BadRequestException('clientName is required when contactId is not provided.');
    }

    if (dto.paymentBankAccountId) {
      const bankAccount = await this.prisma.companyBankAccount.findFirst({
        where: { id: dto.paymentBankAccountId, companyId: company.id },
      });
      if (!bankAccount) throw new NotFoundException('Bank account not found in this company.');
    }

    // PPN selalu dari company default, diterapkan per item
    const ppnRate = new Prisma.Decimal(company.taxRate.toString());
    const computedItems = this.computeItems(dto.items, company.taxEnabled, ppnRate);
    const { subtotal, taxAmount, totalAmount: subtotalPlusPpn } = this.computeTotals(computedItems);

    // Withholding tax (PPh, dll) dari taxConfig — diterapkan pada subtotal
    let withholdingTaxAmount = new Prisma.Decimal(0);
    let taxConfigId: string | null = null;

    if (dto.taxConfigId) {
      const taxConfig = await this.prisma.taxConfig.findFirst({
        where: { id: dto.taxConfigId, companyId: company.id },
      });
      if (!taxConfig) throw new NotFoundException('Tax config not found in this company.');
      if (!taxConfig.isActive) throw new BadRequestException('Tax config is inactive.');
      withholdingTaxAmount = subtotal.mul(taxConfig.rate).div(100);
      taxConfigId = taxConfig.id;
    }

    const totalAmount = subtotalPlusPpn.add(withholdingTaxAmount);
    const invoiceNumber = await this.generateInvoiceNumber(company.id);

    const invoice = await this.prisma.invoice.create({
      data: {
        companyId: company.id,
        contactId: dto.contactId ?? null,
        invoiceNumber,
        clientName,
        clientEmail,
        clientAddress,
        issueDate: new Date(dto.issueDate),
        dueDate: new Date(dto.dueDate),
        status: InvoiceStatus.DRAFT,
        subtotal,
        taxAmount,
        withholdingTaxAmount,
        totalAmount,
        notes: dto.notes ?? null,
        paymentBankAccountId: dto.paymentBankAccountId ?? null,
        taxConfigId,
        createdByUserId: userId,
        items: {
          create: computedItems.map((i) => ({
            description: i.description,
            quantity: i.quantity,
            unitPrice: i.unitPrice,
            discountAmount: i.discountAmount,
            taxable: i.taxable,
            taxRate: i.taxRate,
            taxAmount: i.taxAmount,
            total: i.total,
          })),
        },
      },
      include: { items: true },
    });

    await this.logsService.create({
      userId,
      actionType: LogActionType.BUSINESS_INVOICE_CREATE,
      entityType: 'Invoice',
      entityId: invoice.id,
      description: `Invoice ${invoiceNumber} created (DRAFT) for company "${company.name}".`,
      details: null,
    });

    return invoice;
  }

  async update(_userId: string, companyId: string, id: string, dto: UpdateInvoiceDto) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, companyId },
      include: { company: true, taxConfig: true },
    });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    if (invoice.status !== InvoiceStatus.DRAFT) {
      throw new BadRequestException('Only DRAFT invoices can be edited.');
    }

    let clientName: string | undefined = dto.clientName;
    let clientEmail: string | null | undefined = dto.clientEmail;
    let clientAddress: string | null | undefined = dto.clientAddress;

    if (dto.contactId) {
      const contact = await this.prisma.contact.findFirst({
        where: { id: dto.contactId, companyId },
      });
      if (!contact) throw new NotFoundException('Contact not found in this company.');
      clientName = contact.name;
      clientEmail = contact.email ?? null;
      clientAddress = contact.address ?? null;
    }

    if (dto.paymentBankAccountId) {
      const bankAccount = await this.prisma.companyBankAccount.findFirst({
        where: { id: dto.paymentBankAccountId, companyId },
      });
      if (!bankAccount) throw new NotFoundException('Bank account not found in this company.');
    }

    const company = invoice.company;
    const ppnRate = new Prisma.Decimal(company.taxRate.toString());

    // Resolve taxConfig baru jika dikirim
    let resolvedTaxConfig: { id: string; rate: Prisma.Decimal } | null = null;
    if (dto.taxConfigId !== undefined && dto.taxConfigId !== null) {
      const taxConfig = await this.prisma.taxConfig.findFirst({
        where: { id: dto.taxConfigId, companyId },
      });
      if (!taxConfig) throw new NotFoundException('Tax config not found in this company.');
      if (!taxConfig.isActive) throw new BadRequestException('Tax config is inactive.');
      resolvedTaxConfig = { id: taxConfig.id, rate: new Prisma.Decimal(taxConfig.rate.toString()) };
    }

    let subtotal: Prisma.Decimal | undefined;
    let taxAmount: Prisma.Decimal | undefined;
    let withholdingTaxAmount: Prisma.Decimal | undefined;
    let totalAmount: Prisma.Decimal | undefined;
    let itemUpdates: Prisma.InvoiceUpdateInput['items'] | undefined;

    if (dto.items) {
      const computedItems = this.computeItems(
        dto.items.map((i) => ({
          description: i.description ?? '',
          quantity: i.quantity ?? 1,
          unitPrice: i.unitPrice ?? 0,
          taxable: i.taxable,
          discountAmount: i.discountAmount,
        })),
        company.taxEnabled,
        ppnRate,
      );

      const totals = this.computeTotals(computedItems);
      subtotal = totals.subtotal;
      taxAmount = totals.taxAmount;

      // Hitung withholding tax dari taxConfig yang aktif
      const activeTaxConfig = resolvedTaxConfig ?? (
        dto.taxConfigId === null ? null : (invoice.taxConfig ? { id: invoice.taxConfig.id, rate: new Prisma.Decimal(invoice.taxConfig.rate.toString()) } : null)
      );
      withholdingTaxAmount = activeTaxConfig
        ? subtotal.mul(activeTaxConfig.rate).div(100)
        : new Prisma.Decimal(0);

      totalAmount = totals.totalAmount.add(withholdingTaxAmount);

      itemUpdates = {
        deleteMany: {},
        create: computedItems.map((i) => ({
          description: i.description,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          discountAmount: i.discountAmount,
          taxable: i.taxable,
          taxRate: i.taxRate,
          taxAmount: i.taxAmount,
          total: i.total,
        })),
      };
    }

    const updated = await this.prisma.invoice.update({
      where: { id },
      data: {
        contactId: dto.contactId !== undefined ? (dto.contactId ?? null) : undefined,
        clientName,
        clientEmail,
        clientAddress,
        issueDate: dto.issueDate ? new Date(dto.issueDate) : undefined,
        dueDate: dto.dueDate ? new Date(dto.dueDate) : undefined,
        notes: dto.notes !== undefined ? (dto.notes ?? null) : undefined,
        paymentBankAccountId: dto.paymentBankAccountId !== undefined ? (dto.paymentBankAccountId ?? null) : undefined,
        taxConfigId: dto.taxConfigId !== undefined ? (dto.taxConfigId ?? null) : undefined,
        subtotal,
        taxAmount,
        withholdingTaxAmount,
        totalAmount,
        items: itemUpdates,
      },
      include: { items: true },
    });

    return updated;
  }

  async send(userId: string, companyId: string, id: string) {
    const userData = await this.prisma.user.findFirst({ where: { id: userId }, select: { id: true, email: true } });
    const isDemoAccount = this.isDemoEmail(userData?.email);

    const invoice = await this.prisma.invoice.findFirst({
      where: { id, companyId },
      include: INVOICE_EMAIL_INCLUDE,
    });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    if (invoice.status !== InvoiceStatus.DRAFT) {
      throw new BadRequestException('Only DRAFT invoices can be sent.');
    }

    const now = new Date();
    const updated = await this.prisma.invoice.update({
      where: { id },
      data: { status: InvoiceStatus.SENT, sentAt: now },
    });

    // Kirim email ke clientEmail jika ada dan bukan akun demo.
    // Kegagalan email tidak membatalkan status SENT, tapi dilaporkan ke UI.
    let emailSent = false;
    let emailError: string | null = null;
    if (invoice.clientEmail && !isDemoAccount) {
      try {
        await this.deliverInvoiceEmail({ ...invoice, status: InvoiceStatus.SENT }, invoice.clientEmail);
        this.emailCooldown.set(id, now);
        emailSent = true;
      } catch (err) {
        emailError = 'Invoice ditandai terkirim, namun email gagal dikirim. Coba kirim ulang email.';
        this.logger.warn(`Failed to send invoice email for ${invoice.invoiceNumber}: ${err}`);
      }
    }

    await this.logsService.create({
      userId,
      actionType: LogActionType.BUSINESS_INVOICE_SENT,
      entityType: 'Invoice',
      entityId: id,
      description: `Invoice ${invoice.invoiceNumber} marked as SENT.`,
      details: { emailSent },
    });

    if (isDemoAccount) {
      return {
        ...updated,
        emailSent,
        demoEmailSkipped: true,
        demoNote: 'Invoice berhasil diperbarui ke status SENT, namun email tidak dikirim karena ini adalah akun demo.',
      };
    }

    return { ...updated, emailSent, emailError };
  }

  async sendEmail(userId: string, companyId: string, id: string) {
    const userData = await this.prisma.user.findFirst({ where: { id: userId }, select: { email: true } });
    const isDemoAccount = this.isDemoEmail(userData?.email);

    const invoice = await this.prisma.invoice.findFirst({
      where: { id, companyId },
      include: INVOICE_EMAIL_INCLUDE,
    });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    if (invoice.status === InvoiceStatus.PAID) {
      throw new BadRequestException('Cannot resend email for a fully paid invoice.');
    }
    if (invoice.status === InvoiceStatus.CANCELLED) {
      throw new BadRequestException('Cannot send email for a cancelled invoice.');
    }
    if (!invoice.clientEmail) {
      throw new BadRequestException('Invoice does not have a client email address.');
    }

    const now = new Date();
    if (invoice.status !== InvoiceStatus.DRAFT) {
      const lastSent = this.emailCooldown.get(id);
      if (lastSent && now.getTime() - lastSent.getTime() < EMAIL_COOLDOWN_MS) {
        const remainingMin = Math.ceil(
          (EMAIL_COOLDOWN_MS - (now.getTime() - lastSent.getTime())) / 1000 / 60,
        );
        throw new BadRequestException(
          `Email untuk invoice ini baru saja dikirim. Silakan tunggu ${remainingMin} menit lagi.`,
        );
      }
    }

    if (isDemoAccount) {
      return {
        demoEmailSkipped: true,
        demoNote: 'Email tidak dikirim karena ini adalah akun demo.',
      };
    }

    try {
      await this.deliverInvoiceEmail(invoice, invoice.clientEmail);
    } catch (err) {
      this.logger.warn(`Failed to resend invoice email for ${invoice.invoiceNumber}: ${err}`);
      throw new BadRequestException('Email invoice gagal dikirim. Silakan coba lagi beberapa saat.');
    }

    this.emailCooldown.set(id, now);

    await this.logsService.create({
      userId,
      actionType: LogActionType.BUSINESS_INVOICE_SENT,
      entityType: 'Invoice',
      entityId: id,
      description: `Invoice ${invoice.invoiceNumber} email resent to ${invoice.clientEmail}.`,
      details: { status: invoice.status },
    });

    return { message: `Email invoice ${invoice.invoiceNumber} berhasil dikirim ke ${invoice.clientEmail}.` };
  }

  async pay(userId: string, companyId: string, id: string, dto: PayInvoiceDto) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, companyId },
      include: { company: true, taxConfig: true },
    });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    if (invoice.status !== InvoiceStatus.SENT && invoice.status !== InvoiceStatus.OVERDUE) {
      throw new BadRequestException('Only SENT or OVERDUE invoices can be paid.');
    }

    const paymentCoa = await this.prisma.chartOfAccount.findFirst({
      where: { id: dto.paymentCoaId, companyId },
    });
    if (!paymentCoa) throw new NotFoundException('Payment COA not found in this company.');

    const revenueCoa = await this.prisma.chartOfAccount.findFirst({
      where: { companyId, code: '4-001' },
    });
    if (!revenueCoa) {
      throw new NotFoundException('Revenue COA (4-001) not found. Please ensure default COA is set up.');
    }

    // Hitung sisa yang belum dibayar
    const totalAmount = new Prisma.Decimal(invoice.totalAmount.toString());
    const alreadyPaid = new Prisma.Decimal(invoice.amountPaid.toString());
    const remaining = totalAmount.sub(alreadyPaid);

    // Jumlah yang dibayar sekarang: jika dto.amount ada, gunakan itu; jika tidak, bayar penuh sisa
    const payNow = dto.amount
      ? new Prisma.Decimal(dto.amount)
      : remaining;

    if (payNow.lte(0)) {
      throw new BadRequestException('Payment amount must be greater than 0.');
    }
    if (payNow.gt(remaining)) {
      throw new BadRequestException(
        `Payment amount (${payNow}) exceeds remaining balance (${remaining}).`,
      );
    }

    const newAmountPaid = alreadyPaid.add(payNow);
    const isFullyPaid = newAmountPaid.gte(totalAmount);
    const paymentDate = new Date(dto.paymentDate);
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.invoice.update({
        where: { id },
        data: {
          amountPaid: newAmountPaid,
          paymentCoaId: dto.paymentCoaId,
          paymentDate,
          paymentMethod: dto.paymentMethod ?? null,
          paymentReference: dto.paymentReference ?? null,
          ...(isFullyPaid ? { status: InvoiceStatus.PAID, paidAt: now } : {}),
        },
      });

      // Jurnal pembayaran invoice:
      // Pelunasan penuh: D Bank=total | C Revenue=subtotal | C Hutang PPN=taxAmount | C Hutang PPh=withholdingTax
      // Pembayaran sebagian: D Bank=payNow | C Revenue=payNow (tanpa pemisahan pajak)
      type JournalLine = {
        coaId: string;
        type: 'DEBIT' | 'CREDIT';
        amount: Prisma.Decimal;
        description: string;
        contactId: string | null;
      };

      const journalLines: JournalLine[] = [
        {
          coaId: dto.paymentCoaId,
          type: 'DEBIT',
          amount: payNow,
          description: `Penerimaan dari invoice ${invoice.invoiceNumber}`,
          contactId: invoice.contactId ?? null,
        },
      ];

      if (isFullyPaid) {
        const ppnDecimal = new Prisma.Decimal(invoice.taxAmount.toString());
        const withholdingDecimal = new Prisma.Decimal(
          (invoice as any).withholdingTaxAmount?.toString() ?? '0',
        );

        // Hitung porsi pendapatan bersih = total - PPN - PPh
        const revenueAmount = payNow.sub(ppnDecimal).sub(withholdingDecimal);

        journalLines.push({
          coaId: revenueCoa.id,
          type: 'CREDIT',
          amount: revenueAmount,
          description: `Pendapatan dari invoice ${invoice.invoiceNumber}`,
          contactId: invoice.contactId ?? null,
        });

        // Credit Hutang PPN jika ada
        if (ppnDecimal.gt(0)) {
          const ppnCoa = await tx.chartOfAccount.findFirst({ where: { companyId, code: '2-002' } });
          if (ppnCoa) {
            journalLines.push({
              coaId: ppnCoa.id,
              type: 'CREDIT',
              amount: ppnDecimal,
              description: `Utang PPN invoice ${invoice.invoiceNumber}`,
              contactId: null,
            });
          }
        }

        // Credit Hutang PPh / withholding tax lainnya jika ada
        if (withholdingDecimal.gt(0) && invoice.taxConfig) {
          const taxTypeToCoa: Partial<Record<TaxType, string>> = {
            [TaxType.PPH_21]: '2-003',
            [TaxType.PPH_22]: '2-004',
            [TaxType.PPH_23]: '2-005',
            [TaxType.PPH_4_2]: '2-006',
            [TaxType.PPH_15]: '2-007',
          };
          const withholdingCoaCode = taxTypeToCoa[invoice.taxConfig.type];
          if (withholdingCoaCode) {
            const withholdingCoa = await tx.chartOfAccount.findFirst({
              where: { companyId, code: withholdingCoaCode },
            });
            if (withholdingCoa) {
              journalLines.push({
                coaId: withholdingCoa.id,
                type: 'CREDIT',
                amount: withholdingDecimal,
                description: `Utang ${invoice.taxConfig.name} invoice ${invoice.invoiceNumber}`,
                contactId: null,
              });
            }
          }
        }
      } else {
        // Pembayaran sebagian: credit revenue sebesar payNow (tanpa pemisahan pajak)
        journalLines.push({
          coaId: revenueCoa.id,
          type: 'CREDIT',
          amount: payNow,
          description: `Pendapatan dari invoice ${invoice.invoiceNumber}`,
          contactId: invoice.contactId ?? null,
        });
      }

      await tx.journalEntry.create({
        data: {
          companyId,
          invoiceId: id,
          isSystemGenerated: true,
          description: `Payment for invoice ${invoice.invoiceNumber}${isFullyPaid ? ' (LUNAS)' : ` (partial, sisa ${remaining.sub(payNow)})`}`,
          transactionDate: paymentDate,
          createdByUserId: userId,
          lines: { create: journalLines },
        },
      });
    });

    await this.logsService.create({
      userId,
      actionType: isFullyPaid ? LogActionType.BUSINESS_INVOICE_PAID : LogActionType.BUSINESS_INVOICE_SENT,
      entityType: 'Invoice',
      entityId: id,
      description: isFullyPaid
        ? `Invoice ${invoice.invoiceNumber} marked as PAID.`
        : `Invoice ${invoice.invoiceNumber} received partial payment of ${payNow}.`,
      details: { paymentCoaId: dto.paymentCoaId, paymentDate: dto.paymentDate, amount: payNow.toString() },
    });

    return isFullyPaid
      ? { message: `Invoice ${invoice.invoiceNumber} marked as PAID.` }
      : {
          message: `Partial payment of ${payNow} recorded. Remaining balance: ${remaining.sub(payNow)}.`,
          amountPaid: newAmountPaid.toString(),
          remaining: remaining.sub(payNow).toString(),
        };
  }

  /**
   * Make sure an invoice has no money attached to it. Partially-paid invoices
   * keep status SENT/OVERDUE but already have payment journals, so removing or
   * voiding them would leave the ledger inconsistent.
   */
  private async assertNoPayments(invoice: { id: string; invoiceNumber: string; amountPaid: Prisma.Decimal }, action: string) {
    if (new Prisma.Decimal(invoice.amountPaid).gt(0)) {
      throw new BadRequestException(
        `Invoice ${invoice.invoiceNumber} sudah menerima pembayaran sebagian, sehingga tidak dapat ${action}.`,
      );
    }
    const journalCount = await this.prisma.journalEntry.count({ where: { invoiceId: invoice.id } });
    if (journalCount > 0) {
      throw new BadRequestException(
        `Invoice ${invoice.invoiceNumber} sudah memiliki jurnal pembayaran, sehingga tidak dapat ${action}.`,
      );
    }
  }

  async cancel(userId: string, companyId: string, id: string, dto: CancelInvoiceDto) {
    const invoice = await this.prisma.invoice.findFirst({ where: { id, companyId } });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    if (invoice.status === InvoiceStatus.CANCELLED) {
      throw new BadRequestException('Invoice sudah dibatalkan.');
    }
    if (!CANCELLABLE_STATUSES.includes(invoice.status)) {
      throw new BadRequestException('Invoice yang sudah lunas tidak dapat dibatalkan.');
    }
    await this.assertNoPayments(invoice, 'dibatalkan');

    const reason = dto.reason?.trim() || null;
    // Guarded update: if a payment lands between the check and the write,
    // the conditions no longer match and nothing is changed.
    const { count } = await this.prisma.invoice.updateMany({
      where: { id, companyId, status: { in: CANCELLABLE_STATUSES }, amountPaid: 0 },
      data: { status: InvoiceStatus.CANCELLED, cancelledAt: new Date(), cancelReason: reason },
    });
    if (count === 0) {
      throw new ConflictException('Status invoice berubah. Muat ulang halaman lalu coba lagi.');
    }

    await this.logsService.create({
      userId,
      actionType: LogActionType.BUSINESS_INVOICE_CANCELLED,
      entityType: 'Invoice',
      entityId: id,
      description: `Invoice ${invoice.invoiceNumber} cancelled (was ${invoice.status}).`,
      details: { previousStatus: invoice.status, reason },
    });

    return this.findById(companyId, id);
  }

  async delete(userId: string, companyId: string, id: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, companyId },
      include: { attachments: true },
    });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    if (!DELETABLE_STATUSES.includes(invoice.status)) {
      throw new BadRequestException('Invoice yang sudah lunas tidak dapat dihapus.');
    }
    await this.assertNoPayments(invoice, 'dihapus');

    const { count } = await this.prisma.invoice.deleteMany({
      where: { id, companyId, status: { in: DELETABLE_STATUSES }, amountPaid: 0 },
    });
    if (count === 0) {
      throw new ConflictException('Status invoice berubah. Muat ulang halaman lalu coba lagi.');
    }

    // Hapus attachment dari MinIO setelah baris DB terhapus
    for (const att of invoice.attachments) {
      await this.minioService.deleteFile(att.fileUrl).catch(() => null);
    }

    await this.logsService.create({
      userId,
      actionType: LogActionType.BUSINESS_INVOICE_DELETED,
      entityType: 'Invoice',
      entityId: id,
      description: `Invoice ${invoice.invoiceNumber} deleted (status ${invoice.status}).`,
      details: { previousStatus: invoice.status },
    });

    return { message: `Invoice ${invoice.invoiceNumber} deleted.` };
  }

  async duplicate(userId: string, company: Company, id: string) {
    const source = await this.prisma.invoice.findFirst({
      where: { id, companyId: company.id },
      include: { items: true, taxConfig: true },
    });
    if (!source) throw new NotFoundException('Invoice not found.');

    const invoiceNumber = await this.generateInvoiceNumber(company.id);
    const now = new Date();

    const duplicate = await this.prisma.invoice.create({
      data: {
        companyId: company.id,
        contactId: source.contactId,
        invoiceNumber,
        clientName: source.clientName,
        clientEmail: source.clientEmail,
        clientAddress: source.clientAddress,
        issueDate: now,
        dueDate: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000), // +30 hari
        status: InvoiceStatus.DRAFT,
        subtotal: source.subtotal,
        taxAmount: source.taxAmount,
        withholdingTaxAmount: source.withholdingTaxAmount,
        totalAmount: source.totalAmount,
        notes: source.notes,
        paymentBankAccountId: source.paymentBankAccountId,
        taxConfigId: source.taxConfigId ?? null,
        createdByUserId: userId,
        items: {
          create: source.items.map((i) => ({
            description: i.description,
            quantity: i.quantity,
            unitPrice: i.unitPrice,
            discountAmount: i.discountAmount,
            taxable: i.taxable,
            taxRate: i.taxRate,
            taxAmount: i.taxAmount,
            total: i.total,
          })),
        },
      },
      include: { items: true },
    });

    await this.logsService.create({
      userId,
      actionType: LogActionType.BUSINESS_INVOICE_CREATE,
      entityType: 'Invoice',
      entityId: duplicate.id,
      description: `Invoice ${duplicate.invoiceNumber} duplicated from ${source.invoiceNumber}.`,
      details: { sourceInvoiceId: source.id },
    });

    return duplicate;
  }

  // ───────────────────────────────────────────────────
  // Attachments
  // ───────────────────────────────────────────────────

  async uploadAttachment(
    userId: string,
    companyId: string,
    id: string,
    file: Express.Multer.File,
  ) {
    const invoice = await this.prisma.invoice.findFirst({ where: { id, companyId } });
    if (!invoice) throw new NotFoundException('Invoice not found.');

    const allowedMimeTypes = [
      'image/jpeg', 'image/png', 'image/jpg', 'image/webp',
      'application/pdf',
    ];
    if (!allowedMimeTypes.includes(file.mimetype)) {
      throw new BadRequestException(
        'Invalid file type. Only JPEG, PNG, WebP, and PDF are allowed.',
      );
    }
    if (file.size > 10 * 1024 * 1024) {
      throw new BadRequestException('File size must not exceed 10MB.');
    }

    const ext = file.originalname.split('.').pop();
    const filePath = `invoice-attachments/${companyId}/${id}/${Date.now()}-${randomUUID()}.${ext}`;
    await this.minioService.uploadFile(file, filePath);

    const attachment = await this.prisma.invoiceAttachment.create({
      data: {
        invoiceId: id,
        fileName: file.originalname,
        fileUrl: filePath,
        fileSize: file.size,
        mimeType: file.mimetype,
        uploadedByUserId: userId,
      },
    });

    return attachment;
  }

  async getAttachments(companyId: string, id: string) {
    const invoice = await this.prisma.invoice.findFirst({ where: { id, companyId } });
    if (!invoice) throw new NotFoundException('Invoice not found.');
    return this.prisma.invoiceAttachment.findMany({ where: { invoiceId: id } });
  }

  async deleteAttachment(
    companyId: string,
    invoiceId: string,
    attachmentId: string,
  ) {
    const invoice = await this.prisma.invoice.findFirst({ where: { id: invoiceId, companyId } });
    if (!invoice) throw new NotFoundException('Invoice not found.');

    const attachment = await this.prisma.invoiceAttachment.findFirst({
      where: { id: attachmentId, invoiceId },
    });
    if (!attachment) throw new NotFoundException('Attachment not found.');

    await this.minioService.deleteFile(attachment.fileUrl).catch(() => null);
    await this.prisma.invoiceAttachment.delete({ where: { id: attachmentId } });

    return { message: 'Attachment deleted.' };
  }
}
