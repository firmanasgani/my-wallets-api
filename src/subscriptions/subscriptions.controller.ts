import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Request,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { SubscriptionsService } from './subscriptions.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';

@Controller('subscriptions')
export class SubscriptionsController {
  constructor(private readonly subscriptionsService: SubscriptionsService) {}

  @Get('plans')
  async getPlans() {
    return this.subscriptionsService.getPlans();
  }

  @Get('plans/:code')
  async getPlan(@Param('code') code: string) {
    return this.subscriptionsService.getPlanByCode(code);
  }

  // Which checkout provider is active plus, for Payfest, the channels the
  // client should let the user pick from. provider "midtrans" (Payfest
  // switched off in Settings > Integrations) means: skip the picker and
  // open the Snap popup with the token returned by checkout.
  @Get('payment-methods')
  async getPaymentMethods() {
    return this.subscriptionsService.getAvailablePaymentMethods();
  }

  @UseGuards(JwtAuthGuard)
  @Post('checkout')
  async checkout(
    // paymentMethodCode is required only while Payfest is enabled — the
    // service enforces that, since the controller can't know the toggle.
    @Body() body: { planCode: string; paymentMethodCode?: string },
    @Request() req,
  ) {
    return this.subscriptionsService.createCheckoutToken(
      req.user.id,
      body.planCode,
      body.paymentMethodCode,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('payment-history')
  async getPaymentHistory(@Request() req) {
    return this.subscriptionsService.getPaymentHistory(req.user.id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('resume-payment')
  async resumePayment(@Body() body: { orderId: string }, @Request() req) {
    return this.subscriptionsService.resumePayment(req.user.id, body.orderId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('downgrade')
  async downgrade(@Body() body: { planCode: string }, @Request() req) {
    return this.subscriptionsService.scheduleDowngrade(
      req.user.id,
      body.planCode,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post('downgrade/cancel')
  async cancelDowngrade(@Request() req) {
    return this.subscriptionsService.cancelScheduledDowngrade(req.user.id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('manual-payment')
  @UseInterceptors(FileInterceptor('file'))
  async submitManualPayment(
    @Body() body: { planCode: string },
    @UploadedFile() file: Express.Multer.File,
    @Request() req,
  ) {
    if (!file) {
      throw new BadRequestException('Proof of transfer file is required');
    }
    return this.subscriptionsService.submitManualPayment(
      req.user.id,
      body.planCode,
      file,
    );
  }

  @Post('midtrans-webhook')
  async midtransWebhook(@Body() body: any) {
    return this.subscriptionsService.handleMidtransWebhook(body);
  }
}
