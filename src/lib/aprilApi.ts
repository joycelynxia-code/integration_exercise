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
  console.log("[aprilApi] POST /api/authorize");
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
  console.log(`[aprilApi] POST /api/user-auth-code for userId=${email}`);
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
  console.log(
    `[aprilApi] authorized userId=${email} -> userAuthCode=${data.userAuthCode}`
  );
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
  console.log("[aprilApi] POST /api/documents/upload");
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

  console.log(`[aprilApi] POST ${APRIL_API_BASE}v2/user/pricing`);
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
  // A data-in write must always be followed by a fresh readiness read —
  // otherwise callers could act on stale progress/open-items data from
  // before the write landed. Bundling it here means every data-in call
  // gets this for free instead of relying on each caller to remember.
  readiness: AnalyzeReturnReadinessResponse;
}

// Pre-fills the user's filing data in april. Requires the user access
// token from authorizeUser().
export async function invokeGlobalUserData(
  userData: GlobalUserData
): Promise<InvokeGlobalResponse> {
  if (!userAccessToken) {
    throw new Error("Not authorized — call authorizeUser() first");
  }

  console.log(`[aprilApi] POST ${APRIL_API_BASE}v2/incoming/invoke/GLOBAL`);
  const res = await fetch(`${APRIL_API_BASE}v2/incoming/invoke/GLOBAL`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${userAccessToken}`,
    },
    body: JSON.stringify({
      ...userData,
      syncStrategy: "INSERT_OR_UPDATE",
      isVerified: true,
      waitForTaxCalculations: true,
    }),
  });

  const data: { status: ApiStatus } = await res.json();
  if (!res.ok || data.status?.code !== "OK") {
    throw new Error(`Global user data invoke failed: ${data.status?.message ?? res.status}`);
  }

  const readiness = await analyzeReturnReadiness();
  return { status: data.status, readiness };
}

export interface ReadinessOpenRequirement {
  dataKey: string;
  dataCollectionText: string;
  optionLabel: string | null;
  dataCollectionOptions: unknown[];
  metadata: {
    tooltip: string | null;
    requiredText: string | null;
  };
}

export interface ReadinessOpenIssue {
  dataKey: string;
  observedValue: string | null;
  errorMessage: string;
  // Present on issues tied to a fixed-choice field (e.g. re-picking a
  // state after an invalid value) — same shape as a requirement's
  // dataCollectionOptions. Optional since not every issue is tied to a
  // fixed set of choices (e.g. a free-text SSN correction).
  dataCollectionOptions?: unknown[];
}

export interface ReadinessSection {
  name: string;
  category: string;
  progress: number;
  isAllRequirementsInSectionComplete: boolean;
  openRequirements: ReadinessOpenRequirement[];
  openIssues: ReadinessOpenIssue[];
}

export interface ReadinessChecklistItem {
  name: string;
  relevantDocumentTypes: string[];
  requirementIndicatorDataKeys: string[];
}

export interface AnalyzeReturnReadinessResponse {
  responseMetadata: {
    requestId: string;
    userId: string;
    partnerUserId: string;
    taxYear: number;
    responseTimestamp: string;
  };
  returnReadiness: {
    progressReport: { sections: ReadinessSection[] };
    taxChecklist: ReadinessChecklistItem[];
  };
  status: { code: string; httpCode?: number; message?: string };
}

// Fetches the user's current return-readiness state: per-section progress,
// open requirements (unanswered questions) and open issues (invalid
// previously-submitted values). Requires the user access token from
// authorizeUser().
export async function analyzeReturnReadiness(): Promise<AnalyzeReturnReadinessResponse> {
  if (!userAccessToken) {
    throw new Error("Not authorized — call authorizeUser() first");
  }

  console.log(`[aprilApi] GET ${APRIL_API_BASE}v2/analyzeReturnReadiness`);
  const res = await fetch(`${APRIL_API_BASE}v2/analyzeReturnReadiness`, {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${userAccessToken}`,
    },
  });


  const data: AnalyzeReturnReadinessResponse = await res.json();
  if (!res.ok || data.status?.code !== "OK") {
    throw new Error(
      `Analyzing return readiness failed: ${data.status?.message ?? res.status}`
    );
  }
  console.log(data)
  console.log(
    "[aprilApi] section names + progress:",
    data.returnReadiness.progressReport.sections.map((s) => ({
      name: s.name,
      progress: s.progress,
      openRequirements: s.openRequirements.length,
      openIssues: s.openIssues.length,
    }))
  );

  return data;
}

function setNestedValue(
  target: Record<string, unknown>,
  path: string,
  value: unknown
): void {
  const keys = path.split(".");
  let cursor = target;
  keys.forEach((key, i) => {
    if (i === keys.length - 1) {
      cursor[key] = value;
      return;
    }
    cursor[key] = (cursor[key] as Record<string, unknown>) ?? {};
    cursor = cursor[key] as Record<string, unknown>;
  });
}

// Submits one or more questionnaire answers at once. Each key is the
// dot-path from a readiness requirement/issue (e.g.
// "primary.basicInfo.occupation"); every entry is nested into the same
// userData object and sent in a single data-in write through the same
// endpoint invokeGlobalUserData() uses, rather than the full fixed
// GlobalUserData shape. Used for both a single answer and a multi-select
// group (e.g. "How did you earn money?"), where every option — checked
// or not — needs an explicit true/false written in one request.
export async function submitReadinessAnswers(
  answers: Record<string, string | number | boolean>
): Promise<InvokeGlobalResponse> {
  if (!userAccessToken) {
    throw new Error("Not authorized — call authorizeUser() first");
  }
  const entries = Object.entries(answers);
  if (entries.length === 0) {
    throw new Error("submitReadinessAnswers requires at least one answer");
  }

  const userData: Record<string, unknown> = {};
  for (const [dataKey, value] of entries) {
    if (!dataKey) {
      throw new Error("submitReadinessAnswers requires non-empty dataKeys");
    }
    setNestedValue(userData, dataKey, value);
  }

  console.log(`[aprilApi] POST ${APRIL_API_BASE}v2/incoming/invoke/GLOBAL`);
  console.log("[aprilApi] data-in payload (answers → nested userData):", answers, userData);
  const res = await fetch(`${APRIL_API_BASE}v2/incoming/invoke/GLOBAL`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${userAccessToken}`,
    },
    body: JSON.stringify({
      userData,
      syncStrategy: "INSERT_OR_UPDATE",
      isVerified: true,
      waitForTaxCalculations: true,
      // purpose: "FILING",
    }),
  });

  const data: { status: ApiStatus } = await res.json();
  if (!res.ok || data.status?.code !== "OK") {
    throw new Error(
      `Submitting answer failed: ${data.status?.message ?? res.status}`
    );
  }

  const readiness = await analyzeReturnReadiness();
  console.log(
    "[aprilApi] readiness after this write (Spouse section):",
    readiness.returnReadiness.progressReport.sections.find(
      (s) => s.name === "Spouse"
    )
  );
  return { status: data.status, readiness };
}

// Submits a single questionnaire answer — see submitReadinessAnswers().
export async function submitReadinessAnswer(
  dataKey: string,
  value: string | number | boolean
): Promise<InvokeGlobalResponse> {
  return submitReadinessAnswers({ [dataKey]: value });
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

  console.log(`[aprilApi] ${options.method ?? "GET"} ${APRIL_API_BASE}${path}`);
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
