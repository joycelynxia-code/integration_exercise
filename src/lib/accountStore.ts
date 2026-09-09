// Whether an april account has been created for this user. Set once,
// at the moment they agree to the tax questionnaire's data-sharing
// consent — that's the same moment authorizeUser() and the first
// data-in write (name/address/etc) happen. Persisted per user so a
// returning user isn't asked to re-consent (and re-create the account)
// on every visit.

function accountKey(email: string): string {
  return `april_account_created_${email}`;
}

export function hasCreatedAprilAccount(email: string): boolean {
  try {
    return localStorage.getItem(accountKey(email)) === "true";
  } catch {
    return false;
  }
}

export function recordAprilAccountCreated(email: string): void {
  localStorage.setItem(accountKey(email), "true");
}

// Whether april has flagged this user as permanently ineligible to
// file (e.g. under 18) — a hard disqualification, not something a
// retry or a different answer can fix. Persisted per user (with the
// exact message april gave) so a returning ineligible user is turned
// away immediately, without ever calling april's API again.
function ineligibleKey(email: string): string {
  return `april_ineligible_${email}`;
}

export function getIneligibilityMessage(email: string): string | null {
  try {
    return localStorage.getItem(ineligibleKey(email));
  } catch {
    return null;
  }
}

export function recordIneligibility(email: string, message: string): void {
  localStorage.setItem(ineligibleKey(email), message);
}
