/**
 * Demo account(s) shown to prospects. Override with a comma-separated
 * `DEMO_ACCOUNT_EMAILS` env var; defaults to the public demo login.
 */
export function demoAccountEmails(): string[] {
  const raw = process.env.DEMO_ACCOUNT_EMAILS ?? 'demo@moneytory.id';
  return raw
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function isDemoEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return demoAccountEmails().includes(email.trim().toLowerCase());
}
