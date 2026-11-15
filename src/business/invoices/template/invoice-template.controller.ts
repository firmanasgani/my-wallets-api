import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { Company, CompanyMemberRole, User } from '@prisma/client';
import { BusinessSubscriptionGuard } from '../../guards/business-subscription.guard';
import { CompanyMemberGuard } from '../../guards/company-member.guard';
import { CompanyRoleGuard } from '../../guards/company-role.guard';
import { RequireCompanyRole } from '../../decorators/require-company-role.decorator';
import { GetCompany } from '../../decorators/get-company.decorator';
import { GetUser } from '../../../common/decorators/get-user.decorator';
import { InvoiceTemplateService } from './invoice-template.service';
import {
  PreviewInvoiceTemplateDto,
  UpdateInvoiceTemplateDto,
} from '../dto/update-invoice-template.dto';

@Controller('business/invoice-template')
@UseGuards(BusinessSubscriptionGuard, CompanyMemberGuard, CompanyRoleGuard)
export class InvoiceTemplateController {
  constructor(private readonly service: InvoiceTemplateService) {}

  @Get()
  @RequireCompanyRole(CompanyMemberRole.VIEWER)
  get(@GetCompany() company: Company) {
    return this.service.get(company.id);
  }

  @Put()
  @RequireCompanyRole(CompanyMemberRole.ADMIN)
  update(
    @GetUser() user: User,
    @GetCompany() company: Company,
    @Body() dto: UpdateInvoiceTemplateDto,
  ) {
    return this.service.upsert(user.id, company, dto);
  }

  @Delete()
  @RequireCompanyRole(CompanyMemberRole.ADMIN)
  reset(@GetUser() user: User, @GetCompany() company: Company) {
    return this.service.reset(user.id, company);
  }

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyRole(CompanyMemberRole.VIEWER)
  preview(
    @GetCompany() company: Company,
    @Body() dto: PreviewInvoiceTemplateDto,
  ) {
    return this.service.preview(company, dto);
  }
}
