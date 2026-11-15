import { BadRequestException, ConflictException } from '@nestjs/common';
import { InvoiceStatus, Prisma } from '@prisma/client';
import { InvoicesService } from './invoices.service';
import { DEFAULT_INVOICE_TEMPLATE } from './template/invoice-template.defaults';

const sendMock = jest.fn();
jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({ emails: { send: sendMock } })),
}));

const D = (n: number) => new Prisma.Decimal(n);

function makeInvoice(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inv-1',
    companyId: 'co-1',
    invoiceNumber: 'INV-2026-11-0001',
    status: InvoiceStatus.SENT,
    amountPaid: D(0),
    attachments: [],
    ...overrides,
  };
}

function setup() {
  const prisma = {
    invoice: {
      findFirst: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn(),
    },
    journalEntry: { count: jest.fn().mockResolvedValue(0) },
    user: { findFirst: jest.fn().mockResolvedValue({ id: 'u1', email: 'owner@acme.id' }) },
  };
  const logs = { create: jest.fn() };
  const minio = { deleteFile: jest.fn().mockResolvedValue(undefined) };
  const templates = {
    getSettings: jest.fn().mockResolvedValue({ ...DEFAULT_INVOICE_TEMPLATE }),
    getCompanyLogo: jest.fn().mockResolvedValue(null),
  };
  const service = new InvoicesService(
    prisma as never,
    logs as never,
    minio as never,
    templates as never,
  );
  return { service, prisma, logs, minio, templates };
}

describe('InvoicesService — cancel', () => {
  it.each([InvoiceStatus.DRAFT, InvoiceStatus.SENT, InvoiceStatus.OVERDUE])(
    'cancels an unpaid %s invoice with a guarded update',
    async (status) => {
      const { service, prisma } = setup();
      prisma.invoice.findFirst.mockResolvedValue(makeInvoice({ status }));

      await service.cancel('u1', 'co-1', 'inv-1', { reason: '  Salah input  ' });

      expect(prisma.invoice.updateMany).toHaveBeenCalledWith({
        where: { id: 'inv-1', companyId: 'co-1', status: { in: [InvoiceStatus.DRAFT, InvoiceStatus.SENT, InvoiceStatus.OVERDUE] }, amountPaid: 0 },
        data: expect.objectContaining({ status: InvoiceStatus.CANCELLED, cancelReason: 'Salah input' }),
      });
    },
  );

  it('rejects PAID and already-CANCELLED invoices', async () => {
    const { service, prisma } = setup();
    prisma.invoice.findFirst.mockResolvedValue(makeInvoice({ status: InvoiceStatus.PAID }));
    await expect(service.cancel('u1', 'co-1', 'inv-1', {})).rejects.toBeInstanceOf(BadRequestException);

    prisma.invoice.findFirst.mockResolvedValue(makeInvoice({ status: InvoiceStatus.CANCELLED }));
    await expect(service.cancel('u1', 'co-1', 'inv-1', {})).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled();
  });

  it('rejects partially-paid invoices (payment journals already exist)', async () => {
    const { service, prisma } = setup();
    prisma.invoice.findFirst.mockResolvedValue(makeInvoice({ amountPaid: D(50000) }));
    await expect(service.cancel('u1', 'co-1', 'inv-1', {})).rejects.toThrow(/pembayaran sebagian/);
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled();
  });

  it('rejects when journal entries are linked even if amountPaid is 0', async () => {
    const { service, prisma } = setup();
    prisma.invoice.findFirst.mockResolvedValue(makeInvoice());
    prisma.journalEntry.count.mockResolvedValue(1);
    await expect(service.cancel('u1', 'co-1', 'inv-1', {})).rejects.toBeInstanceOf(BadRequestException);
  });

  it('raises a conflict if the invoice changed concurrently (e.g. payment landed)', async () => {
    const { service, prisma } = setup();
    prisma.invoice.findFirst.mockResolvedValue(makeInvoice());
    prisma.invoice.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.cancel('u1', 'co-1', 'inv-1', {})).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('InvoicesService — delete', () => {
  it.each([InvoiceStatus.DRAFT, InvoiceStatus.SENT, InvoiceStatus.OVERDUE, InvoiceStatus.CANCELLED])(
    'deletes an unpaid %s invoice and its attachments',
    async (status) => {
      const { service, prisma, minio } = setup();
      prisma.invoice.findFirst.mockResolvedValue(makeInvoice({ status, attachments: [{ fileUrl: 'a/b.pdf' }] }));

      await service.delete('u1', 'co-1', 'inv-1');

      expect(prisma.invoice.deleteMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'inv-1', companyId: 'co-1', amountPaid: 0 }),
      });
      expect(minio.deleteFile).toHaveBeenCalledWith('a/b.pdf');
    },
  );

  it('refuses to delete PAID or partially-paid invoices', async () => {
    const { service, prisma } = setup();
    prisma.invoice.findFirst.mockResolvedValue(makeInvoice({ status: InvoiceStatus.PAID }));
    await expect(service.delete('u1', 'co-1', 'inv-1')).rejects.toBeInstanceOf(BadRequestException);

    prisma.invoice.findFirst.mockResolvedValue(makeInvoice({ amountPaid: D(1) }));
    await expect(service.delete('u1', 'co-1', 'inv-1')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.invoice.deleteMany).not.toHaveBeenCalled();
  });

  it('keeps attachments in storage when the guarded delete matched nothing', async () => {
    const { service, prisma, minio } = setup();
    prisma.invoice.findFirst.mockResolvedValue(makeInvoice({ attachments: [{ fileUrl: 'x' }] }));
    prisma.invoice.deleteMany.mockResolvedValue({ count: 0 });
    await expect(service.delete('u1', 'co-1', 'inv-1')).rejects.toBeInstanceOf(ConflictException);
    expect(minio.deleteFile).not.toHaveBeenCalled();
  });
});

describe('InvoicesService — email with logo', () => {
  const fullInvoice = () => ({
    ...makeInvoice({ status: InvoiceStatus.SENT }),
    clientName: 'PT Klien',
    clientEmail: 'client@example.com',
    clientAddress: null,
    issueDate: new Date(),
    dueDate: new Date(),
    subtotal: D(100),
    taxAmount: D(0),
    withholdingTaxAmount: D(0),
    totalAmount: D(100),
    notes: null,
    cancelReason: null,
    items: [],
    company: { id: 'co-1', name: 'ACME', address: null, phone: null, email: null, npwp: null, taxEnabled: false, taxRate: D(11), logoUrl: 'company-logos/x.png' },
    paymentBankAccount: null,
    taxConfig: null,
  });

  beforeEach(() => sendMock.mockReset().mockResolvedValue({ data: { id: 'e1' }, error: null }));

  it('embeds the logo as an inline CID attachment', async () => {
    const { service, prisma, templates } = setup();
    prisma.invoice.findFirst.mockResolvedValue(fullInvoice());
    templates.getCompanyLogo.mockResolvedValue({ buffer: Buffer.from('png'), contentType: 'image/png', filename: 'logo.png' });

    await service.sendEmail('u1', 'co-1', 'inv-1');

    const payload = sendMock.mock.calls[0][0];
    expect(payload.html).toContain('src="cid:company-logo"');
    expect(payload.attachments).toEqual([
      expect.objectContaining({ contentId: 'company-logo', contentType: 'image/png', filename: 'logo.png' }),
    ]);
  });

  it('sends without attachment when the template hides the logo', async () => {
    const { service, prisma, templates } = setup();
    prisma.invoice.findFirst.mockResolvedValue(fullInvoice());
    templates.getSettings.mockResolvedValue({ ...DEFAULT_INVOICE_TEMPLATE, showLogo: false });
    templates.getCompanyLogo.mockResolvedValue({ buffer: Buffer.from('png'), contentType: 'image/png', filename: 'logo.png' });

    await service.sendEmail('u1', 'co-1', 'inv-1');

    const payload = sendMock.mock.calls[0][0];
    expect(payload.html).not.toContain('cid:company-logo');
    expect(payload.attachments).toBeUndefined();
  });

  it('surfaces Resend API errors instead of reporting success', async () => {
    const { service, prisma } = setup();
    prisma.invoice.findFirst.mockResolvedValue(fullInvoice());
    sendMock.mockResolvedValue({ data: null, error: { name: 'validation_error', message: 'bad from' } });
    await expect(service.sendEmail('u1', 'co-1', 'inv-1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses to email a cancelled invoice', async () => {
    const { service, prisma } = setup();
    prisma.invoice.findFirst.mockResolvedValue({ ...fullInvoice(), status: InvoiceStatus.CANCELLED });
    await expect(service.sendEmail('u1', 'co-1', 'inv-1')).rejects.toBeInstanceOf(BadRequestException);
    expect(sendMock).not.toHaveBeenCalled();
  });
});
