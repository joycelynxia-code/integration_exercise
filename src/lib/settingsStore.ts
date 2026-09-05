// Local, browser-side personal info storage — placeholder until there's
// a real backend to persist profile edits to. Keyed by user email in
// localStorage.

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
};

function storageKey(email: string): string {
  return `april_settings_${email}`;
}

export function getStoredSettings(email: string): UserSettings {
  try {
    const raw = localStorage.getItem(storageKey(email));
    return raw ? { ...EMPTY_SETTINGS, ...JSON.parse(raw) } : EMPTY_SETTINGS;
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
