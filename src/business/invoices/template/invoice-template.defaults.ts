import {
  InvoiceFontFamily,
  InvoiceLogoPosition,
  InvoiceLogoSize,
  InvoiceTemplate,
  InvoiceTemplateLayout,
} from '@prisma/client';

/** Template settings without DB bookkeeping columns. */
export type InvoiceTemplateSettings = Omit<
  InvoiceTemplate,
  'id' | 'companyId' | 'createdAt' | 'updatedAt'
>;

/**
 * Defaults mirror the Prisma column defaults and reproduce the original
 * (pre-customisation) indigo invoice look, so existing companies see no
 * change until they edit their template.
 */
export const DEFAULT_INVOICE_TEMPLATE: InvoiceTemplateSettings = {
  layout: InvoiceTemplateLayout.CLASSIC,
  primaryColor: '#4F46E5',
  accentColor: '#EEF2FF',
  backgroundColor: '#FFFFFF',
  textColor: '#1E293B',
  fontFamily: InvoiceFontFamily.SANS,
  showLogo: true,
  logoPosition: InvoiceLogoPosition.LEFT,
  logoSize: InvoiceLogoSize.MEDIUM,
  title: 'INVOICE',
  showCompanyAddress: true,
  showCompanyContact: true,
  showNpwp: false,
  showStatusBadge: true,
  showItemDiscount: true,
  showItemTax: true,
  showBankAccount: true,
  showNotes: true,
  termsText: null,
  footerText: null,
};

export function pickTemplateSettings(
  t: InvoiceTemplate | null | undefined,
): InvoiceTemplateSettings {
  if (!t) return { ...DEFAULT_INVOICE_TEMPLATE };
  const settings = { ...t } as Partial<InvoiceTemplate>;
  delete settings.id;
  delete settings.companyId;
  delete settings.createdAt;
  delete settings.updatedAt;
  return settings as InvoiceTemplateSettings;
}
