import {
  InvoiceFontFamily,
  InvoiceLogoPosition,
  InvoiceLogoSize,
  InvoiceStatus,
  InvoiceTemplateLayout,
  Prisma,
} from '@prisma/client';
import {
  DEFAULT_INVOICE_TEMPLATE,
  InvoiceTemplateSettings,
} from './template/invoice-template.defaults';

export interface InvoiceEmailItem {
  description: string;
  quantity: Prisma.Decimal;
  unitPrice: Prisma.Decimal;
  discountAmount: Prisma.Decimal;
  taxRate: Prisma.Decimal;
  taxAmount: Prisma.Decimal;
  total: Prisma.Decimal;
}

export interface InvoiceEmailData {
  // Company
  companyName: string;
  companyAddress: string | null;
  companyPhone: string | null;
  companyEmail: string | null;
  companyNpwp?: string | null;

  // Invoice
  invoiceNumber: string;
  status: InvoiceStatus;
  issueDate: Date;
  dueDate: Date;
  clientName: string;
  clientEmail: string | null;
  clientAddress: string | null;
  subtotal: Prisma.Decimal;
  taxAmount: Prisma.Decimal;
  totalAmount: Prisma.Decimal;
  amountPaid: Prisma.Decimal;
  notes: string | null;
  cancelReason?: string | null;

  // Items
  items: InvoiceEmailItem[];

  // Bank account (optional)
  bankName: string | null;
  bankAccountNumber: string | null;
  bankAccountHolder: string | null;

  // PPN dari company default
  companyTaxEnabled: boolean;
  companyTaxRate: string;

  // Withholding tax dari taxConfig (PPh, dll) — opsional
  withholdingTaxAmount: Prisma.Decimal;
  taxConfigName: string | null;
  taxConfigType: string | null;
  taxConfigRate: string | null;
}

export interface InvoiceRenderOptions {
  template?: InvoiceTemplateSettings;
  /**
   * Image source for the company logo:
   *  - `cid:company-logo` when sending email (inline attachment), or
   *  - a `data:` URI for in-app previews.
   * null/undefined = no logo.
   */
  logoSrc?: string | null;
}

/** Content-ID used for the inline logo attachment in invoice emails. */
export const INVOICE_LOGO_CID = 'company-logo';

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function escapeHtml(value: string | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escape and keep line breaks. */
function multiline(value: string | null | undefined): string {
  return escapeHtml(value).replace(/\r?\n/g, '<br />');
}

function formatRupiah(value: Prisma.Decimal | number): string {
  return `Rp ${Number(value).toLocaleString('id-ID')}`;
}

function formatDate(date: Date): string {
  return date.toLocaleDateString('id-ID', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

function formatDateTime(date: Date): string {
  return date.toLocaleString('id-ID', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const STATUS_LABEL: Record<InvoiceStatus, string> = {
  DRAFT: 'DRAFT',
  SENT: 'TERKIRIM',
  PAID: 'LUNAS',
  OVERDUE: 'TERLAMBAT',
  CANCELLED: 'DIBATALKAN',
};

const STATUS_COLOR: Record<InvoiceStatus, string> = {
  DRAFT: '#64748B',
  SENT: '#2563EB',
  PAID: '#059669',
  OVERDUE: '#DC2626',
  CANCELLED: '#6B7280',
};

// ── Colour maths (kept in sync with frontend utils/invoiceTemplate.ts) ──

function hexToRgb(hex: string): [number, number, number] {
  const h = /^#?([0-9a-f]{6})$/i.exec(hex)?.[1] ?? '000000';
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [
    number,
    number,
    number,
  ];
}

function rgbToHex([r, g, b]: [number, number, number]): string {
  return (
    '#' +
    [r, g, b]
      .map((v) => Math.round(v).toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

/** Linear blend: t=0 → a, t=1 → b. */
export function mixColor(a: string, b: string, t: number): string {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  return rgbToHex(
    [0, 1, 2].map((i) => ca[i] + (cb[i] - ca[i]) * t) as [
      number,
      number,
      number,
    ],
  );
}

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Pick white or near-black text, whichever reads better on `bg`. */
export function readableOn(bg: string): string {
  return luminance(bg) > 0.45 ? '#0F172A' : '#FFFFFF';
}

const FONT_STACK: Record<InvoiceFontFamily, string> = {
  SANS: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif",
  SERIF: "Georgia,'Times New Roman',Times,serif",
  MONO: "'Courier New',Courier,monospace",
};

const LOGO_HEIGHT_PX: Record<InvoiceLogoSize, number> = {
  SMALL: 36,
  MEDIUM: 52,
  LARGE: 72,
};

interface Palette {
  primary: string;
  onPrimary: string;
  accent: string;
  onAccent: string;
  bg: string;
  text: string;
  muted: string;
  border: string;
  font: string;
}

function buildPalette(t: InvoiceTemplateSettings): Palette {
  return {
    primary: t.primaryColor,
    onPrimary: readableOn(t.primaryColor),
    accent: t.accentColor,
    onAccent: readableOn(t.accentColor) === '#FFFFFF' ? '#FFFFFF' : t.textColor,
    bg: t.backgroundColor,
    text: t.textColor,
    muted: mixColor(t.textColor, t.backgroundColor, 0.4),
    border: mixColor(t.textColor, t.backgroundColor, 0.85),
    font: FONT_STACK[t.fontFamily] ?? FONT_STACK.SANS,
  };
}

// ─── Section builders ─────────────────────────────────────────────────────────

function buildLogo(
  src: string,
  alt: string,
  size: InvoiceLogoSize,
  center: boolean,
): string {
  const h = LOGO_HEIGHT_PX[size] ?? LOGO_HEIGHT_PX.MEDIUM;
  return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" height="${h}" style="display:block;height:${h}px;width:auto;max-width:${h * 3}px;border:0;outline:none;text-decoration:none;${center ? 'margin:0 auto 10px;' : 'margin:0 0 10px;'}" />`;
}

function buildBrandBlock(
  d: InvoiceEmailData,
  t: InvoiceTemplateSettings,
  logoSrc: string | null,
  align: 'left' | 'right' | 'center',
  nameColor: string,
  subColor: string,
): string {
  const lines: string[] = [];
  if (t.showCompanyAddress && d.companyAddress)
    lines.push(multiline(d.companyAddress));
  if (t.showCompanyContact) {
    const contact = [d.companyPhone, d.companyEmail]
      .filter(Boolean)
      .map(escapeHtml)
      .join(' &middot; ');
    if (contact) lines.push(contact);
  }
  if (t.showNpwp && d.companyNpwp)
    lines.push(`NPWP: ${escapeHtml(d.companyNpwp)}`);

  // For right-aligned brand blocks, wrap the logo in an aligned table so it
  // hugs the right edge in clients that ignore margin-left:auto.
  let logo = '';
  if (logoSrc && t.showLogo) {
    const img = buildLogo(
      logoSrc,
      d.companyName,
      t.logoSize,
      align === 'center',
    );
    logo =
      align === 'right'
        ? `<table role="presentation" border="0" cellpadding="0" cellspacing="0" align="right"><tr><td>${img}</td></tr></table><div style="clear:both;"></div>`
        : img;
  }

  return `
    ${logo}
    <p style="margin:0;font-size:18px;font-weight:700;color:${nameColor};line-height:1.25;text-align:${align};">${escapeHtml(d.companyName)}</p>
    ${lines.map((l) => `<p style="margin:3px 0 0;font-size:11px;color:${subColor};line-height:1.5;text-align:${align};">${l}</p>`).join('')}`;
}

function buildStatusBadge(
  status: InvoiceStatus,
  align: 'left' | 'right' | 'center',
): string {
  const tableAlign = align === 'center' ? 'center' : align;
  return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" align="${tableAlign}" style="margin-top:10px;">
      <tr>
        <td style="background-color:${STATUS_COLOR[status]};border-radius:100px;padding:3px 12px;">
          <span style="font-size:10px;font-weight:700;color:#FFFFFF;letter-spacing:1px;text-transform:uppercase;">${STATUS_LABEL[status]}</span>
        </td>
      </tr>
    </table>`;
}

function buildTitleBlock(
  d: InvoiceEmailData,
  t: InvoiceTemplateSettings,
  align: 'left' | 'right' | 'center',
  titleColor: string,
  subColor: string,
  titleSize: number,
  titleWeight: number,
): string {
  return `
    <p style="margin:0;font-size:${titleSize}px;font-weight:${titleWeight};color:${titleColor};letter-spacing:2px;line-height:1.1;text-align:${align};text-transform:uppercase;">${escapeHtml(t.title)}</p>
    <p style="margin:6px 0 0;font-size:13px;color:${subColor};letter-spacing:0.5px;text-align:${align};">${escapeHtml(d.invoiceNumber)}</p>
    ${t.showStatusBadge ? buildStatusBadge(d.status, align) : ''}`;
}

/**
 * Header arrangement driven by logoPosition:
 *  LEFT   → [brand | title]
 *  RIGHT  → [title | brand]
 *  CENTER → brand on top, title underneath, both centred
 */
function buildHeaderRow(
  d: InvoiceEmailData,
  t: InvoiceTemplateSettings,
  logoSrc: string | null,
  colors: { name: string; sub: string; title: string; titleSub: string },
  titleSize: number,
  titleWeight: number,
): string {
  if (t.logoPosition === InvoiceLogoPosition.CENTER) {
    return `
      <tr><td align="center" style="padding:0;">
        ${buildBrandBlock(d, t, logoSrc, 'center', colors.name, colors.sub)}
        <div style="height:16px;line-height:16px;">&nbsp;</div>
        ${buildTitleBlock(d, t, 'center', colors.title, colors.titleSub, titleSize, titleWeight)}
      </td></tr>`;
  }
  const brandRight = t.logoPosition === InvoiceLogoPosition.RIGHT;
  const brand = `<td class="header-cell" valign="top" width="55%" style="padding:0;${brandRight ? 'text-align:right;' : ''}">${buildBrandBlock(d, t, logoSrc, brandRight ? 'right' : 'left', colors.name, colors.sub)}</td>`;
  const title = `<td class="header-cell" valign="top" width="45%" style="padding:0;${brandRight ? '' : 'text-align:right;'}">${buildTitleBlock(d, t, brandRight ? 'left' : 'right', colors.title, colors.titleSub, titleSize, titleWeight)}</td>`;
  return `<tr>${brandRight ? title + brand : brand + title}</tr>`;
}

function buildMetaCells(
  d: InvoiceEmailData,
  p: Palette,
  labelColor: string,
  stacked = false,
): string {
  const cell = (label: string, value: string, extra = '') => `
    <td class="meta-cell" valign="top" style="padding:0 12px 0 0;${extra}">
      <p style="margin:0;font-size:10px;font-weight:700;color:${labelColor};text-transform:uppercase;letter-spacing:0.8px;">${label}</p>
      <p style="margin:4px 0 0;font-size:13px;font-weight:600;color:${p.text};white-space:nowrap;">${value}</p>
    </td>`;
  const issue = cell('Tanggal Terbit', formatDate(d.issueDate));
  const due = cell('Jatuh Tempo', formatDate(d.dueDate), stacked ? 'padding-top:12px;' : '');
  // Stacked: one date per row (used inside narrow two-column layouts).
  return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
      ${stacked ? `<tr>${issue}</tr><tr>${due}</tr>` : `<tr>${issue}${due}</tr>`}
    </table>`;
}

function buildClientBlock(
  d: InvoiceEmailData,
  p: Palette,
  labelColor: string,
): string {
  return `
    <p style="margin:0 0 6px;font-size:10px;font-weight:700;color:${labelColor};text-transform:uppercase;letter-spacing:0.8px;">Ditagihkan Kepada</p>
    <p style="margin:0;font-size:15px;font-weight:700;color:${p.text};">${escapeHtml(d.clientName)}</p>
    ${d.clientEmail ? `<p style="margin:3px 0 0;font-size:12px;color:${p.muted};">${escapeHtml(d.clientEmail)}</p>` : ''}
    ${d.clientAddress ? `<p style="margin:3px 0 0;font-size:12px;color:${p.muted};line-height:1.5;">${multiline(d.clientAddress)}</p>` : ''}`;
}

interface ItemTableStyle {
  headBg: string;
  headColor: string;
  headBorder: string;
  tableBorder: string;
}

function buildItemsTable(
  d: InvoiceEmailData,
  t: InvoiceTemplateSettings,
  p: Palette,
  s: ItemTableStyle,
): string {
  const showDiscount =
    t.showItemDiscount &&
    d.items.some((i) => new Prisma.Decimal(i.discountAmount).gt(0));
  const showTax =
    t.showItemTax && d.items.some((i) => new Prisma.Decimal(i.taxRate).gt(0));
  const th = (label: string, align: string, cls = '') =>
    `<th class="${cls}" style="padding:10px 12px;text-align:${align};font-size:11px;font-weight:700;color:${s.headColor};letter-spacing:0.5px;text-transform:uppercase;white-space:nowrap;background-color:${s.headBg};${s.headBorder}">${label}</th>`;
  const td = (content: string, align: string, extra = '', cls = '') =>
    `<td class="${cls}" style="padding:10px 12px;border-bottom:1px solid ${p.border};font-size:13px;color:${p.text};text-align:${align};${extra}">${content}</td>`;

  const rows = d.items
    .map((item) => {
      const disc = new Prisma.Decimal(item.discountAmount);
      const rate = new Prisma.Decimal(item.taxRate);
      return `<tr>
        ${td(escapeHtml(item.description), 'left')}
        ${td(String(Number(item.quantity)), 'right', 'white-space:nowrap;')}
        ${td(formatRupiah(item.unitPrice), 'right', 'white-space:nowrap;')}
        ${showDiscount ? td(disc.gt(0) ? `-${formatRupiah(disc)}` : '&ndash;', 'right', 'white-space:nowrap;color:#DC2626;', 'items-col-opt') : ''}
        ${showTax ? td(rate.gt(0) ? `${Number(rate)}%` : '&ndash;', 'center', 'white-space:nowrap;', 'items-col-opt') : ''}
        ${td(formatRupiah(item.total), 'right', 'white-space:nowrap;font-weight:600;')}
      </tr>`;
    })
    .join('');

  return `
    <table class="items-table" role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:separate;border-spacing:0;${s.tableBorder}">
      <thead><tr>
        ${th('Deskripsi', 'left')}
        ${th('Qty', 'right')}
        ${th('Harga Satuan', 'right')}
        ${showDiscount ? th('Diskon', 'right', 'items-col-opt') : ''}
        ${showTax ? th('PPN', 'center', 'items-col-opt') : ''}
        ${th('Total', 'right')}
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function buildTotals(
  d: InvoiceEmailData,
  p: Palette,
  totalStyle: { bg: string; color: string; border: string },
): string {
  const showPpn = d.companyTaxEnabled && new Prisma.Decimal(d.taxAmount).gt(0);
  const showWithholding =
    d.taxConfigName !== null &&
    new Prisma.Decimal(d.withholdingTaxAmount).gt(0);
  const withholdingLabel = d.taxConfigRate
    ? `${d.taxConfigName} (${d.taxConfigRate}%)`
    : (d.taxConfigName ?? '');
  const row = (
    label: string,
    value: string,
    color = p.muted,
    valueColor = p.text,
    weight = 400,
  ) => `
    <tr>
      <td style="padding:5px 0;font-size:13px;color:${color};font-weight:${weight};">${label}</td>
      <td style="padding:5px 0;font-size:13px;color:${valueColor};font-weight:${weight};text-align:right;white-space:nowrap;">${value}</td>
    </tr>`;

  const amountPaid = new Prisma.Decimal(d.amountPaid);
  const remaining = new Prisma.Decimal(d.totalAmount).sub(amountPaid);

  return `
    <table class="totals-table" role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
      ${row('Subtotal', formatRupiah(d.subtotal))}
      ${showPpn ? row(`PPN (${escapeHtml(d.companyTaxRate)}%)`, formatRupiah(d.taxAmount)) : ''}
      ${showWithholding ? row(escapeHtml(withholdingLabel), formatRupiah(d.withholdingTaxAmount)) : ''}
      <tr><td colspan="2" style="padding:6px 0 0;"></td></tr>
      <tr>
        <td colspan="2" style="padding:0;">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color:${totalStyle.bg};border-radius:8px;${totalStyle.border}">
            <tr>
              <td style="padding:11px 14px;font-size:15px;font-weight:700;color:${totalStyle.color};">Total</td>
              <td style="padding:11px 14px;font-size:15px;font-weight:700;color:${totalStyle.color};text-align:right;white-space:nowrap;">${formatRupiah(d.totalAmount)}</td>
            </tr>
          </table>
        </td>
      </tr>
      ${
        amountPaid.gt(0)
          ? row(
              'Sudah Dibayar',
              formatRupiah(amountPaid),
              '#B45309',
              '#B45309',
            ) +
            row(
              'Sisa Tagihan',
              formatRupiah(remaining.lt(0) ? 0 : remaining),
              '#DC2626',
              '#DC2626',
              700,
            )
          : ''
      }
    </table>`;
}

function buildBankSection(
  d: InvoiceEmailData,
  p: Palette,
  boxBg: string,
  labelColor: string,
): string {
  if (!d.bankName && !d.bankAccountNumber) return '';
  return `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color:${boxBg};border-radius:8px;border:1px solid ${p.border};">
      <tr>
        <td style="padding:14px 16px;">
          <p style="margin:0 0 8px;font-size:10px;font-weight:700;color:${labelColor};text-transform:uppercase;letter-spacing:0.8px;">Rekening Tujuan Transfer</p>
          <p style="margin:0;font-size:14px;font-weight:700;color:${p.text};">${escapeHtml(d.bankName)}</p>
          <p style="margin:4px 0 0;font-size:14px;font-weight:600;color:${p.text};letter-spacing:0.5px;font-family:'Courier New',Courier,monospace;">${escapeHtml(d.bankAccountNumber)}</p>
          <p style="margin:4px 0 0;font-size:11px;color:${p.muted};">a/n ${escapeHtml(d.bankAccountHolder)}</p>
        </td>
      </tr>
    </table>`;
}

function buildTextSection(
  label: string,
  text: string | null | undefined,
  p: Palette,
  labelColor: string,
): string {
  if (!text) return '';
  return `
    <div style="margin-top:14px;">
      <p style="margin:0 0 6px;font-size:10px;font-weight:700;color:${labelColor};text-transform:uppercase;letter-spacing:0.8px;">${label}</p>
      <p style="margin:0;font-size:12px;color:${p.muted};line-height:1.6;">${multiline(text)}</p>
    </div>`;
}

function buildCancelledBanner(d: InvoiceEmailData): string {
  if (d.status !== InvoiceStatus.CANCELLED) return '';
  return `
    <tr><td class="px" style="padding:20px 28px 0;">
      <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color:#FEF2F2;border:1px solid #FECACA;border-radius:8px;">
        <tr><td style="padding:12px 16px;">
          <p style="margin:0;font-size:13px;font-weight:700;color:#B91C1C;">Invoice ini telah dibatalkan dan tidak perlu dibayar.</p>
          ${d.cancelReason ? `<p style="margin:4px 0 0;font-size:12px;color:#7F1D1D;">Alasan: ${escapeHtml(d.cancelReason)}</p>` : ''}
        </td></tr>
      </table>
    </td></tr>`;
}

// ─── Main builder ─────────────────────────────────────────────────────────────

export function buildInvoiceEmailHtml(
  data: InvoiceEmailData,
  options: InvoiceRenderOptions = {},
): string {
  const t = { ...DEFAULT_INVOICE_TEMPLATE, ...(options.template ?? {}) };
  const logoSrc = t.showLogo ? (options.logoSrc ?? null) : null;
  const p = buildPalette(t);
  const printedAt = formatDateTime(new Date());

  let header: string;
  let meta: string;
  let itemStyle: ItemTableStyle;
  let totalStyle: { bg: string; color: string; border: string };
  let labelColor: string;
  let bankBg: string;

  switch (t.layout) {
    case InvoiceTemplateLayout.MODERN: {
      // Accent bar on top, white header, big coloured title, filled total box.
      labelColor = p.primary;
      bankBg = p.accent;
      header = `
        <tr><td style="height:6px;line-height:6px;font-size:0;background-color:${p.primary};">&nbsp;</td></tr>
        <tr><td class="px" style="padding:28px 28px 20px;">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
            ${buildHeaderRow(data, t, logoSrc, { name: p.text, sub: p.muted, title: p.primary, titleSub: p.muted }, 30, 800)}
          </table>
        </td></tr>`;
      meta = `
        <tr><td class="px" style="padding:0 28px;">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color:${p.accent};border-radius:10px;">
            <tr>
              <td class="two-col" valign="top" width="55%" style="padding:16px 18px;">${buildClientBlock(data, p, labelColor)}</td>
              <td class="two-col" valign="top" width="45%" style="padding:16px 18px;">${buildMetaCells(data, p, labelColor, true)}</td>
            </tr>
          </table>
        </td></tr>`;
      itemStyle = {
        headBg: p.bg,
        headColor: p.primary,
        headBorder: `border-bottom:2px solid ${p.primary};`,
        tableBorder: '',
      };
      totalStyle = { bg: p.primary, color: p.onPrimary, border: '' };
      break;
    }
    case InvoiceTemplateLayout.MINIMAL: {
      // No fills — typography and thin rules only.
      labelColor = p.muted;
      bankBg = p.bg;
      header = `
        <tr><td class="px" style="padding:32px 28px 20px;border-bottom:1px solid ${p.text};">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
            ${buildHeaderRow(data, t, logoSrc, { name: p.text, sub: p.muted, title: p.text, titleSub: p.primary }, 24, 300)}
          </table>
        </td></tr>`;
      meta = `
        <tr><td class="px" style="padding:20px 28px 0;">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
            <tr>
              <td class="two-col" valign="top" width="55%" style="padding:0 12px 0 0;">${buildClientBlock(data, p, labelColor)}</td>
              <td class="two-col" valign="top" width="45%" style="padding:0;">${buildMetaCells(data, p, labelColor, true)}</td>
            </tr>
          </table>
        </td></tr>`;
      itemStyle = {
        headBg: p.bg,
        headColor: p.text,
        headBorder: `border-bottom:1px solid ${p.text};`,
        tableBorder: '',
      };
      totalStyle = {
        bg: p.bg,
        color: p.primary,
        border: `border-top:2px solid ${p.primary};border-radius:0;`,
      };
      break;
    }
    case InvoiceTemplateLayout.CLASSIC:
    default: {
      // Solid coloured header band (original Moneytory look).
      labelColor = p.primary;
      bankBg = p.accent;
      const subOnPrimary = mixColor(p.onPrimary, p.primary, 0.25);
      header = `
        <tr><td class="px" style="background-color:${p.primary};padding:22px 28px;">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
            ${buildHeaderRow(data, t, logoSrc, { name: p.onPrimary, sub: subOnPrimary, title: p.onPrimary, titleSub: subOnPrimary }, 26, 800)}
          </table>
        </td></tr>`;
      meta = `
        <tr><td class="px" style="background-color:${p.accent};padding:14px 28px;border-bottom:1px solid ${p.border};">
          ${buildMetaCells(data, p, labelColor)}
        </td></tr>
        <tr><td class="px" style="padding:20px 28px 0;">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="border-radius:8px;border:1px solid ${p.border};">
            <tr><td style="padding:16px 18px;">${buildClientBlock(data, p, p.muted)}</td></tr>
          </table>
        </td></tr>`;
      itemStyle = {
        headBg: p.primary,
        headColor: p.onPrimary,
        headBorder: '',
        tableBorder: `border:1px solid ${p.border};border-radius:8px;overflow:hidden;`,
      };
      totalStyle = {
        bg: p.accent,
        color: p.onAccent === '#FFFFFF' ? '#FFFFFF' : p.primary,
        border: '',
      };
      break;
    }
  }

  const bankSection = t.showBankAccount
    ? buildBankSection(data, p, bankBg, labelColor)
    : '';
  const notesSection = t.showNotes
    ? buildTextSection('Catatan', data.notes, p, labelColor)
    : '';
  const termsSection = buildTextSection(
    'Syarat & Ketentuan',
    t.termsText,
    p,
    labelColor,
  );
  const footerText = t.footerText
    ? multiline(t.footerText)
    : `Invoice ini dibuat otomatis oleh <strong style="color:${p.primary};">Moneytory</strong>.`;

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="X-UA-Compatible" content="IE=edge" />
  <meta name="color-scheme" content="light only" />
  <title>${escapeHtml(t.title)} ${escapeHtml(data.invoiceNumber)}</title>
  <style type="text/css">
    body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
    img { -ms-interpolation-mode: bicubic; border: 0; height: auto; line-height: 100%; outline: none; text-decoration: none; }
    @media only screen and (max-width: 600px) {
      .email-container { width: 100% !important; border-radius: 0 !important; }
      .px { padding-left: 16px !important; padding-right: 16px !important; }
      .header-cell, .two-col, .bottom-col { display: block !important; width: 100% !important; text-align: left !important; padding-left: 0 !important; padding-right: 0 !important; }
      .header-cell + .header-cell, .two-col + .two-col, .bottom-col + .bottom-col { padding-top: 16px !important; }
      .items-table th, .items-table td { padding: 8px 6px !important; font-size: 11px !important; }
      .items-col-opt { display: none !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#F1F5F9;font-family:${p.font};">
<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color:#F1F5F9;">
  <tr>
    <td align="center" style="padding:32px 12px;">
      <table class="email-container" role="presentation" border="0" cellpadding="0" cellspacing="0" width="640" style="width:640px;max-width:640px;background-color:${p.bg};border-radius:12px;box-shadow:0 4px 24px rgba(15,23,42,0.08);overflow:hidden;font-family:${p.font};color:${p.text};">
        ${header}
        ${buildCancelledBanner(data)}
        ${meta}
        <tr><td class="px" style="padding:22px 28px 0;">${buildItemsTable(data, t, p, itemStyle)}</td></tr>
        <tr><td class="px" style="padding:18px 28px 0;">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0" width="100%">
            <tr>
              <td class="bottom-col" valign="top" width="52%" style="padding-right:18px;">
                ${bankSection}
                ${notesSection}
                ${termsSection}
              </td>
              <td class="bottom-col" valign="top" width="48%">
                ${buildTotals(data, p, totalStyle)}
              </td>
            </tr>
          </table>
        </td></tr>
        <tr><td class="px" style="padding:26px 28px 0;"><div style="height:1px;line-height:1px;font-size:0;background-color:${p.border};">&nbsp;</div></td></tr>
        <tr><td class="px" style="padding:16px 28px 24px;text-align:center;">
          <p style="margin:0;font-size:11px;color:${p.muted};line-height:1.6;">${footerText}<br />Dicetak pada ${printedAt}</p>
        </td></tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

/** Map an invoice (with relations) into renderer input. */
export function toInvoiceEmailData(invoice: {
  invoiceNumber: string;
  status: InvoiceStatus;
  issueDate: Date;
  dueDate: Date;
  clientName: string;
  clientEmail: string | null;
  clientAddress: string | null;
  subtotal: Prisma.Decimal;
  taxAmount: Prisma.Decimal;
  withholdingTaxAmount: Prisma.Decimal;
  totalAmount: Prisma.Decimal;
  amountPaid: Prisma.Decimal;
  notes: string | null;
  cancelReason?: string | null;
  items: InvoiceEmailItem[];
  company: {
    name: string;
    address: string | null;
    phone: string | null;
    email: string | null;
    npwp: string | null;
    taxEnabled: boolean;
    taxRate: Prisma.Decimal;
  };
  paymentBankAccount: {
    bankName: string;
    accountNumber: string;
    accountHolder: string;
  } | null;
  taxConfig: { name: string; type: string; rate: Prisma.Decimal } | null;
}): InvoiceEmailData {
  return {
    companyName: invoice.company.name,
    companyAddress: invoice.company.address,
    companyPhone: invoice.company.phone,
    companyEmail: invoice.company.email,
    companyNpwp: invoice.company.npwp,
    invoiceNumber: invoice.invoiceNumber,
    status: invoice.status,
    issueDate: invoice.issueDate,
    dueDate: invoice.dueDate,
    clientName: invoice.clientName,
    clientEmail: invoice.clientEmail,
    clientAddress: invoice.clientAddress,
    subtotal: invoice.subtotal,
    taxAmount: invoice.taxAmount,
    totalAmount: invoice.totalAmount,
    amountPaid: invoice.amountPaid,
    notes: invoice.notes,
    cancelReason: invoice.cancelReason ?? null,
    items: invoice.items,
    bankName: invoice.paymentBankAccount?.bankName ?? null,
    bankAccountNumber: invoice.paymentBankAccount?.accountNumber ?? null,
    bankAccountHolder: invoice.paymentBankAccount?.accountHolder ?? null,
    companyTaxEnabled: invoice.company.taxEnabled,
    companyTaxRate: Number(invoice.company.taxRate).toString(),
    withholdingTaxAmount: invoice.withholdingTaxAmount ?? new Prisma.Decimal(0),
    taxConfigName: invoice.taxConfig?.name ?? null,
    taxConfigType: invoice.taxConfig?.type ?? null,
    taxConfigRate: invoice.taxConfig
      ? Number(invoice.taxConfig.rate).toString()
      : null,
  };
}
