// Placeholder bank/tier details — no real banking or plan-selection
// backend exists yet. Randomly generated once (at signup, or on first
// use for a pre-existing profile) and then persisted in UserSettings,
// so they stay stable across sessions instead of being re-derived.

export interface GeneratedAccountDetails {
  tier: "Tier 1" | "Tier 2";
  balance: number;
  accountNumber: string;
  routingNumber: string;
}

function randomDigits(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += Math.floor(Math.random() * 10);
  return out;
}

export function generateAccountDetails(): GeneratedAccountDetails {
  return {
    tier: Math.random() < 0.5 ? "Tier 1" : "Tier 2",
    balance: Math.floor(Math.random() * 50000000) / 100,
    accountNumber: randomDigits(10),
    routingNumber: randomDigits(9),
  };
}
