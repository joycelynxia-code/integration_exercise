// Shared field-format validators for auth flows (login/signup). This
// app has no real backend to check against, so these only confirm the
// input is shaped like a real value (valid email syntax, a real NANP
// phone number, a real-looking SSN) — not that it actually exists.

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(value: string): boolean {
  return EMAIL_PATTERN.test(value.trim());
}

export function normalizePhoneDigits(value: string): string {
  return value.replace(/\D/g, "");
}

// NANP-valid 10-digit US phone number: area code and exchange code
// can't start with 0 or 1.
const PHONE_PATTERN = /^[2-9]\d{2}[2-9]\d{6}$/;

export function isValidPhone(value: string): boolean {
  return PHONE_PATTERN.test(normalizePhoneDigits(value));
}

// SSN with valid area/group/serial ranges (area not 000/666/900-999,
// group not 00, serial not 0000). Dashes optional.
const SSN_PATTERN = /^(?!000|666|9\d{2})\d{3}-?(?!00)\d{2}-?(?!0000)\d{4}$/;

export function isValidSsn(value: string): boolean {
  return SSN_PATTERN.test(value.trim());
}

// Digits only, no dashes — this is what gets stored and sent to april
// as socialSecurityNumber (App.tsx, SettingsTab.tsx), which expects a
// plain 9-digit string.
export function normalizeSsn(value: string): string {
  return value.replace(/\D/g, "");
}
