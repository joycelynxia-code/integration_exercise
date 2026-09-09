// Local, browser-side personal info storage — placeholder until there's
// a real backend to persist profile edits to. Keyed by user email in
// localStorage.

import { generateAccountDetails } from "./accountDetails";

export interface UserSettings {
  firstName: string;
  middleName?: string;
  lastName: string;
  birthday: string;
  phone: string;
  ssn: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  state: string;
  zip: string;
  tier: "Tier 1" | "Tier 2";
  balance: number;
  accountNumber: string;
  routingNumber: string;
}

export const EMPTY_SETTINGS: UserSettings = {
  firstName: "",
  middleName: "",
  lastName: "",
  birthday: "",
  phone: "",
  ssn: "",
  addressLine1: "",
  addressLine2: "",
  city: "",
  state: "",
  zip: "",
  tier: "Tier 1",
  balance: 0,
  accountNumber: "",
  routingNumber: "",
};

function storageKey(email: string): string {
  return `april_settings_${email}`;
}

export function getStoredSettings(email: string): UserSettings {
  try {
    const raw = localStorage.getItem(storageKey(email));
    if (!raw) return EMPTY_SETTINGS;
    const stored: UserSettings = { ...EMPTY_SETTINGS, ...JSON.parse(raw) };
    // Placeholder bank details are generated once, on first read of a
    // real (already-signed-up) profile that doesn't have them yet —
    // covers both a fresh signup's first save and any pre-existing
    // profile from before this field existed, with no separate
    // migration step. Never invents an account for an email with no
    // stored profile at all (the `!raw` check above).
    if (!stored.accountNumber || !stored.routingNumber) {
      const withAccount = { ...stored, ...generateAccountDetails() };
      saveStoredSettings(email, withAccount);
      return withAccount;
    }
    return stored;
  } catch {
    return EMPTY_SETTINGS;
  }
}

export function saveStoredSettings(
  email: string,
  settings: UserSettings
): void {
  localStorage.setItem(storageKey(email), JSON.stringify(settings));
}
