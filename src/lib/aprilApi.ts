// Client for april's sandbox API.
//
// Both the partner authorize call and the user authorize/auth-code call
// need partnerId/partnerSecret, which must never reach the browser —
// those exchanges are proxied server-side via the /api/authorize and
// /api/user-auth-code dev-server routes (see vite.config.ts). Every
// other endpoint can be called directly from the client using the
// tokens those exchanges return.

const APRIL_API_BASE = "https://public-sandbox.getapril.com/";

interface ApiStatus {
  code: string;
  message: string;
  httpCode: number;
}

interface AuthorizeResponse {
  status: ApiStatus;
  partnerAccessToken: string;
}

interface UserAuthCodeResponse {
  status: ApiStatus;
  userAccessToken: string;
  userAuthCode: string;
}

let partnerAccessToken: string | null = null;
let userAccessToken: string | null = null;
let userAuthCode: string | null = null;

export function getPartnerAccessToken(): string | null {
  return partnerAccessToken;
}

export function getUserAccessToken(): string | null {
  return userAccessToken;
}

export function getUserAuthCode(): string | null {
  return userAuthCode;
}


// Call once on app start. Exchanges the partner credentials (held
// server-side) for a partner access token used to bootstrap the app.
export async function authorizePartner(): Promise<AuthorizeResponse> {
  const res = await fetch("/api/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });

  if (!res.ok) {
    throw new Error(`Partner authorization failed: ${res.status}`);
  }

  const data: AuthorizeResponse = await res.json();
  if (data.status?.code !== "OK" || !data.partnerAccessToken) {
    throw new Error(`Partner authorization failed: ${data.status?.message}`);
  }

  partnerAccessToken = data.partnerAccessToken;
  return data;
}

// Call once the user has logged in. Exchanges their email for a user
// access token + a userAuthCode used to open the april filing flow.
export async function authorizeUser(
  email: string
): Promise<UserAuthCodeResponse> {
  const res = await fetch("/api/user-auth-code", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userId: email }),
  });

  if (!res.ok) {
    throw new Error(`User authorization failed: ${res.status}`);
  }

  const data: UserAuthCodeResponse = await res.json();
  if (data.status?.code !== "OK" || !data.userAuthCode) {
    throw new Error(`User authorization failed: ${data.status?.message}`);
  }

  userAccessToken = data.userAccessToken;
  userAuthCode = data.userAuthCode;
  return data;
}

// Subset of april's documentType enum surfaced in the upload UI for now.
export const DOCUMENT_TYPES = [
  "WageAndTaxStatement",
  "InterestIncome",
  "Other",
] as const;

export type DocumentType = (typeof DOCUMENT_TYPES)[number];

interface UploadDocumentResponse {
  status: ApiStatus;
  documentId: string;
}

// Uploads a document to april. Requires the user access token from
// authorizeUser() — the partner token is rejected with "Invalid user token".
export async function uploadDocument(
  file: File,
  documentType: DocumentType
): Promise<UploadDocumentResponse> {
  if (!userAccessToken) {
    throw new Error("Not authorized — call authorizeUser() first");
  }

  const formData = new FormData();
  formData.append("documentContent", file);
  formData.append("documentType", documentType);

  // Routed through the dev-server proxy (see vite.config.ts) — april's
  // sandbox API doesn't send CORS headers, so this call is blocked if
  // made directly from the browser.
  const res = await fetch("/api/documents/upload", {
    method: "POST",
    headers: {
      // No Content-Type here — the browser sets multipart/form-data
      // with the correct boundary when the body is a FormData.
      Authorization: `Bearer ${userAccessToken}`,
    },
    body: formData,
  });

  const data: UploadDocumentResponse = await res.json();
  if (!res.ok || !data.documentId) {
    throw new Error(`Document upload failed: ${data.status?.message ?? res.status}`);
  }

  return data;
}

interface SetUserPricingResponse {
  status: ApiStatus;
}

// Sets the filing price for the current user. Requires the user access
// token from authorizeUser(). Unlike documents/upload, this endpoint
// sends CORS headers, so it's called directly from the browser.
export async function setUserPricing(
  price: number
): Promise<SetUserPricingResponse> {
  if (!userAccessToken) {
    throw new Error("Not authorized — call authorizeUser() first");
  }

  const res = await fetch(`${APRIL_API_BASE}v2/user/pricing`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${userAccessToken}`,
    },
    body: JSON.stringify({ price }),
  });

  const data: SetUserPricingResponse = await res.json();
  if (!res.ok || data.status?.code !== "OK") {
    throw new Error(`Setting user pricing failed: ${data.status?.message ?? res.status}`);
  }

  return data;
}

export interface GlobalUserData {
  userData: {
    primary: {
      basicInfo: {
        firstName: string;
        middleName: string;
        lastName: string;
        birthDate: string;
        socialSecurityNumber: string;
        homeAddress: {
          country: string;
          state: string;
          city: string;
          addressLine1: string;
          addressLine2: string;
          zipCode: string;
        };
        phoneNumber: string;
      };
    };
    filing: {
      refundDepositMethod: "PARTNER_DIRECT_ACCOUNT";
      refundBankAccount: {
        accountNumber: string;
        routingNumber: string;
        accountType: "CHECKING" | "SAVINGS";
        isBusinessAccount: boolean;
        isDebitEligible: boolean;
      };
    };
  };
}

interface InvokeGlobalResponse {
  status: ApiStatus;
}

// Pre-fills the user's filing data in april. Requires the user access
// token from authorizeUser().
export async function invokeGlobalUserData(
  userData: GlobalUserData
): Promise<InvokeGlobalResponse> {
  if (!userAccessToken) {
    throw new Error("Not authorized — call authorizeUser() first");
  }

  const res = await fetch(`${APRIL_API_BASE}v2/incoming/invoke/GLOBAL`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${userAccessToken}`,
    },
    body: JSON.stringify(userData),
  });

  const data: InvokeGlobalResponse = await res.json();
  if (!res.ok || data.status?.code !== "OK") {
    throw new Error(`Global user data invoke failed: ${data.status?.message ?? res.status}`);
  }

  return data;
}

// Template for every other april endpoint: attaches a bearer token and
// calls the sandbox API directly. Defaults to the partner token; pass
// getUserAccessToken() for user-scoped endpoints.
export async function aprilRequest<T>(
  path: string,
  options: RequestInit = {},
  token: string | null = partnerAccessToken
): Promise<T> {
  if (!token) {
    throw new Error("Not authorized — call authorizePartner() first");
  }

  const res = await fetch(`${APRIL_API_BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...options.headers,
    },
  });

  if (!res.ok) {
    throw new Error(`april API request failed: ${res.status} ${path}`);
  }

  return res.json() as Promise<T>;
}
