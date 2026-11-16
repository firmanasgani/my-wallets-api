import { HttpException, HttpStatus } from '@nestjs/common';
import {
  evaluateOtpRequest,
  OTP_MAX_FAILED_ATTEMPTS,
  OTP_MAX_PER_WINDOW,
} from './password-reset-limits';
import { AuthService } from './auth.service';

const T0 = new Date('2026-11-16T10:00:00Z');
const plus = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60 * 1000;

describe('evaluateOtpRequest', () => {
  const fresh = {
    resetPasswordOtpSentAt: null,
    resetPasswordOtpWindowStart: null,
    resetPasswordOtpRequestCount: 0,
  };

  it('allows the first request and opens a window', () => {
    const d = evaluateOtpRequest(fresh, T0);
    expect(d).toEqual({
      allowed: true,
      next: { windowStart: T0, requestCount: 1 },
    });
  });

  it('enforces a 60s cooldown between emails', () => {
    const d = evaluateOtpRequest(
      {
        resetPasswordOtpSentAt: T0,
        resetPasswordOtpWindowStart: T0,
        resetPasswordOtpRequestCount: 1,
      },
      plus(20 * 1000),
    );
    expect(d).toEqual({
      allowed: false,
      reason: 'COOLDOWN',
      retryAfterSeconds: 40,
    });
  });

  it(`caps at ${OTP_MAX_PER_WINDOW} emails per hour, then resets`, () => {
    const state = {
      resetPasswordOtpSentAt: plus(10 * MIN),
      resetPasswordOtpWindowStart: T0,
      resetPasswordOtpRequestCount: OTP_MAX_PER_WINDOW,
    };
    const blocked = evaluateOtpRequest(state, plus(30 * MIN));
    expect(blocked).toMatchObject({
      allowed: false,
      reason: 'HOURLY_LIMIT',
      retryAfterSeconds: 30 * 60,
    });

    const afterWindow = evaluateOtpRequest(state, plus(61 * MIN));
    expect(afterWindow).toEqual({
      allowed: true,
      next: { windowStart: plus(61 * MIN), requestCount: 1 },
    });
  });

  it('counts requests within the window', () => {
    const d = evaluateOtpRequest(
      {
        resetPasswordOtpSentAt: plus(2 * MIN),
        resetPasswordOtpWindowStart: T0,
        resetPasswordOtpRequestCount: 2,
      },
      plus(5 * MIN),
    );
    expect(d).toEqual({
      allowed: true,
      next: { windowStart: T0, requestCount: 3 },
    });
  });
});

describe('AuthService forgot-password limits', () => {
  function makeService(user: Record<string, unknown> | null) {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(user),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const service = new AuthService(
      {} as never,
      {} as never,
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, prisma };
  }

  const baseUser = {
    id: 'u1',
    email: 'a@b.c',
    resetPasswordOtpSentAt: new Date(),
    resetPasswordOtpWindowStart: new Date(),
    resetPasswordOtpRequestCount: 1,
    resetPasswordOtpFailedAttempts: 0,
  };

  it('returns HTTP 429 during the cooldown without sending email', async () => {
    const { service, prisma } = makeService(baseUser);
    const err = await service
      .forgotPassword({ email: 'a@b.c' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(
      HttpStatus.TOO_MANY_REQUESTS,
    );
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('rejects the demo account', async () => {
    const { service } = makeService({
      ...baseUser,
      email: 'demo@moneytory.id',
    });
    await expect(
      service.forgotPassword({ email: 'demo@moneytory.id' }),
    ).rejects.toThrow(/demo/i);
  });

  it('burns the OTP after too many wrong guesses', async () => {
    const { service, prisma } = makeService({
      ...baseUser,
      resetPasswordOtp: '123456',
      resetPasswordOtpExpires: new Date(Date.now() + 60_000),
      resetPasswordOtpFailedAttempts: OTP_MAX_FAILED_ATTEMPTS - 1,
    });
    await expect(
      service.verifyOtp({ email: 'a@b.c', otp: '000000' }),
    ).rejects.toThrow(/minta OTP baru/);
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: {
        resetPasswordOtp: null,
        resetPasswordOtpExpires: null,
        resetPasswordOtpFailedAttempts: 0,
      },
    });
  });

  it('counts a wrong guess below the limit', async () => {
    const { service, prisma } = makeService({
      ...baseUser,
      resetPasswordOtp: '123456',
      resetPasswordOtpExpires: new Date(Date.now() + 60_000),
      resetPasswordOtpFailedAttempts: 1,
    });
    await expect(
      service.verifyOtp({ email: 'a@b.c', otp: '000000' }),
    ).rejects.toThrow('Invalid OTP');
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { resetPasswordOtpFailedAttempts: 2 },
    });
  });
});
