-- Invoice cancellation (void) support
ALTER TYPE "InvoiceStatus" ADD VALUE 'CANCELLED';
ALTER TYPE "LogActionType" ADD VALUE 'BUSINESS_INVOICE_CANCELLED';
ALTER TYPE "LogActionType" ADD VALUE 'BUSINESS_INVOICE_TEMPLATE_UPDATE';

ALTER TABLE "Invoice" ADD COLUMN "cancelledAt" TIMESTAMP(3);
ALTER TABLE "Invoice" ADD COLUMN "cancelReason" TEXT;

-- Customisable invoice templates
CREATE TYPE "InvoiceTemplateLayout" AS ENUM ('CLASSIC', 'MODERN', 'MINIMAL');
CREATE TYPE "InvoiceFontFamily" AS ENUM ('SANS', 'SERIF', 'MONO');
CREATE TYPE "InvoiceLogoPosition" AS ENUM ('LEFT', 'CENTER', 'RIGHT');
CREATE TYPE "InvoiceLogoSize" AS ENUM ('SMALL', 'MEDIUM', 'LARGE');

CREATE TABLE "InvoiceTemplate" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "layout" "InvoiceTemplateLayout" NOT NULL DEFAULT 'CLASSIC',
    "primaryColor" TEXT NOT NULL DEFAULT '#4F46E5',
    "accentColor" TEXT NOT NULL DEFAULT '#EEF2FF',
    "backgroundColor" TEXT NOT NULL DEFAULT '#FFFFFF',
    "textColor" TEXT NOT NULL DEFAULT '#1E293B',
    "fontFamily" "InvoiceFontFamily" NOT NULL DEFAULT 'SANS',
    "showLogo" BOOLEAN NOT NULL DEFAULT true,
    "logoPosition" "InvoiceLogoPosition" NOT NULL DEFAULT 'LEFT',
    "logoSize" "InvoiceLogoSize" NOT NULL DEFAULT 'MEDIUM',
    "title" TEXT NOT NULL DEFAULT 'INVOICE',
    "showCompanyAddress" BOOLEAN NOT NULL DEFAULT true,
    "showCompanyContact" BOOLEAN NOT NULL DEFAULT true,
    "showNpwp" BOOLEAN NOT NULL DEFAULT false,
    "showStatusBadge" BOOLEAN NOT NULL DEFAULT true,
    "showItemDiscount" BOOLEAN NOT NULL DEFAULT true,
    "showItemTax" BOOLEAN NOT NULL DEFAULT true,
    "showBankAccount" BOOLEAN NOT NULL DEFAULT true,
    "showNotes" BOOLEAN NOT NULL DEFAULT true,
    "termsText" TEXT,
    "footerText" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InvoiceTemplate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "InvoiceTemplate_companyId_key" ON "InvoiceTemplate"("companyId");

ALTER TABLE "InvoiceTemplate" ADD CONSTRAINT "InvoiceTemplate_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
