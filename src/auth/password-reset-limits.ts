/**
 * Forgot-password abuse limits (per account, persisted on the User row so
 * they survive restarts and apply across instances).
 *
 * Per-IP limits are applied separately with @Throttle on the controller.
 */
export const OTP_COOLDOWN_MS = 60 * 1000; // 1 email per minute
export const OTP_WINDOW_MS = 60 * 60 * 1000; // rolling budget window
export const OTP_MAX_PER_WINDOW = 5; // max OTP emails per hour
export const OTP_MAX_FAILED_ATTEMPTS = 5; // wrong codes before OTP is burned

export interface OtpRequestState {
  resetPasswordOtpSentAt: Date | null;
  resetPasswordOtpWindowStart: Date | null;
  resetPasswordOtpRequestCount: number;
}

export type OtpRequestDecision =
  | {
      allowed: true;
      next: { windowStart: Date; requestCount: number };
    }
  | {
      allowed: false;
      reason: 'COOLDOWN' | 'HOURLY_LIMIT';
      retryAfterSeconds: number;
    };

export function evaluateOtpRequest(
  state: OtpRequestState,
  now: Date,
): OtpRequestDecision {
  const t = now.getTime();

  const sentAt = state.resetPasswordOtpSentAt?.getTime();
  if (sentAt !== undefined && t - sentAt < OTP_COOLDOWN_MS) {
    return {
      allowed: false,
      reason: 'COOLDOWN',
      retryAfterSeconds: Math.ceil((OTP_COOLDOWN_MS - (t - sentAt)) / 1000),
    };
  }

  const windowStart = state.resetPasswordOtpWindowStart?.getTime();
  const windowActive =
    windowStart !== undefined && t - windowStart < OTP_WINDOW_MS;

  if (
    windowActive &&
    state.resetPasswordOtpRequestCount >= OTP_MAX_PER_WINDOW
  ) {
    return {
      allowed: false,
      reason: 'HOURLY_LIMIT',
      retryAfterSeconds: Math.ceil((OTP_WINDOW_MS - (t - windowStart)) / 1000),
    };
  }

  return {
    allowed: true,
    next: windowActive
      ? {
          windowStart: new Date(windowStart),
          requestCount: state.resetPasswordOtpRequestCount + 1,
        }
      : { windowStart: now, requestCount: 1 },
  };
}

export function otpLimitMessage(
  reason: 'COOLDOWN' | 'HOURLY_LIMIT',
  retryAfterSeconds: number,
): string {
  if (reason === 'COOLDOWN') {
    return `Harap tunggu ${retryAfterSeconds} detik sebelum meminta OTP baru.`;
  }
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return `Terlalu banyak permintaan reset kata sandi. Coba lagi dalam ${minutes} menit.`;
}
