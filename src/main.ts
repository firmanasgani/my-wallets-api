import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';

async function bootstrap() {
  // rawBody: true additionally exposes req.rawBody — needed to verify
  // Payfest's webhook signature (HMAC over the exact bytes sent), which a
  // re-serialized JSON body would not match. Every other route's normal
  // parsed `body` is unaffected.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });

  // Resolve the real client IP behind Cloudflare Tunnel so per-IP rate
  // limits (ThrottlerGuard) and audit logs don't lump every visitor under
  // cloudflared's address. Cloudflare appends the visitor IP to
  // X-Forwarded-For; we trust only hops from this host or a private network
  // (cloudflared on the host or in Docker), so internet clients can't spoof
  // it. Override with TRUST_PROXY (hop count / subnet list) or 'false'.
  const trustProxy =
    process.env.TRUST_PROXY ?? 'loopback, linklocal, uniquelocal';
  if (trustProxy !== 'false') {
    app.set(
      'trust proxy',
      /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy,
    );
  }

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  app.enableCors({
    origin: true,
    credentials: true,
  });
  await app.listen(process.env.PORT ?? 3000);
  Logger.log(`🚀 Application is running on: ${await app.getUrl()}`);
}
void bootstrap();
