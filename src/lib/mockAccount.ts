// Placeholder account data — no real banking backend exists yet.
// Derived deterministically from the email so the same user always
// sees the same numbers. Swap for a real account API when available.

export interface Account {
  tier: "Tier 1" | "Tier 2";
  balance: number;
  routingNumber: string;
  accountNumber: string;
  ssn: string;
}

function hashString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return hash;
}



function formatSsn(hash: number): string {
  // Keep components within valid SSN ranges (area != 000/666/900-999,
  // group != 00, serial != 0000) so it at least looks plausible.
  const area = 1 + (hash % 665);
  const group = 1 + ((hash >> 8) % 99);
  const serial = 1 + ((hash >> 16) % 9999);

  return `${String(area).padStart(3, "0")}-${String(group).padStart(
    2,
    "0"
  )}-${String(serial).padStart(4, "0")}`;
}

export function getMockAccount(email: string): Account {
  const hash = hashString(email.toLowerCase());
  const ssnHash = hashString(`ssn:${email.toLowerCase()}`);

  return {
    tier: "Tier 2",
    balance: (hash % 500000) / 100,
    routingNumber: "021000021",
    accountNumber: String(1000000000 + (hash % 900000000)),
    ssn: formatSsn(ssnHash),
  };
}
