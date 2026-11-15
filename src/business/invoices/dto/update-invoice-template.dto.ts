import {
  InvoiceFontFamily,
  InvoiceLogoPosition,
  InvoiceLogoSize,
  InvoiceTemplateLayout,
} from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';

const HEX = /^#[0-9a-fA-F]{6}$/;
const HEX_MSG = 'must be a 6-digit hex color, e.g. #4F46E5';

export class UpdateInvoiceTemplateDto {
  @IsOptional() @IsEnum(InvoiceTemplateLayout) layout?: InvoiceTemplateLayout;

  @IsOptional()
  @Matches(HEX, { message: `primaryColor ${HEX_MSG}` })
  primaryColor?: string;
  @IsOptional()
  @Matches(HEX, { message: `accentColor ${HEX_MSG}` })
  accentColor?: string;
  @IsOptional()
  @Matches(HEX, { message: `backgroundColor ${HEX_MSG}` })
  backgroundColor?: string;
  @IsOptional()
  @Matches(HEX, { message: `textColor ${HEX_MSG}` })
  textColor?: string;

  @IsOptional() @IsEnum(InvoiceFontFamily) fontFamily?: InvoiceFontFamily;

  @IsOptional() @IsBoolean() showLogo?: boolean;
  @IsOptional() @IsEnum(InvoiceLogoPosition) logoPosition?: InvoiceLogoPosition;
  @IsOptional() @IsEnum(InvoiceLogoSize) logoSize?: InvoiceLogoSize;

  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(30) title?: string;

  @IsOptional() @IsBoolean() showCompanyAddress?: boolean;
  @IsOptional() @IsBoolean() showCompanyContact?: boolean;
  @IsOptional() @IsBoolean() showNpwp?: boolean;
  @IsOptional() @IsBoolean() showStatusBadge?: boolean;
  @IsOptional() @IsBoolean() showItemDiscount?: boolean;
  @IsOptional() @IsBoolean() showItemTax?: boolean;
  @IsOptional() @IsBoolean() showBankAccount?: boolean;
  @IsOptional() @IsBoolean() showNotes?: boolean;

  // null clears the text
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(1000)
  termsText?: string | null;
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(300)
  footerText?: string | null;
}

/** Preview = unsaved settings + optionally a real invoice to render. */
export class PreviewInvoiceTemplateDto extends UpdateInvoiceTemplateDto {
  @IsOptional() @IsUUID() invoiceId?: string;
}

export class CancelInvoiceDto {
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}
