import type { IncomingMessage } from "node:http";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const APRIL_API_BASE = "https://public-sandbox.getapril.com";

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// partnerUserIds april has told us (via the user.management.deletion
// webhook) were deleted. In-memory only — user data in this app lives in
// each browser's localStorage, so the server can't purge it directly;
// the client can check GET /api/webhooks/deleted-users?userId=... and
// clear its own stores. Resets when the dev server restarts.
const deletedUserIds = new Set<string>();

const USER_DELETION_EVENT = "user.management.deletion";

// april's exact webhook envelope isn't pinned down here, so read the
// event name and user id from the common field names, top-level or
// nested under data/payload.
function pick(obj: Record<string, unknown>, keys: string[]): string | undefined {
  const scopes = [obj, obj.data, obj.payload].filter(
    (s): s is Record<string, unknown> => !!s && typeof s === "object"
  );
  for (const scope of scopes) {
    for (const key of keys) {
      const v = scope[key];
      if (typeof v === "string" && v) return v;
    }
  }
  return undefined;
}

// Dev-server-only middleware that proxies calls needing partnerSecret.
// partnerId/partnerSecret live in .env (server-side only, no VITE_ prefix)
// so they're never bundled into client code or sent to the browser.
function aprilAuthProxy(env: Record<string, string>): Plugin {
  return {
    name: "april-auth-proxy",
    configureServer(server) {
      // Webhook receiver for april events. Registered before the
      // generic routes; connect matches by path prefix, so the more
      // specific /deleted-users route goes first.
      server.middlewares.use("/api/webhooks/deleted-users", (req, res) => {
        const url = new URL(req.url ?? "", "http://localhost");
        const userId = url.searchParams.get("userId");
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify(
            userId
              ? { userId, deleted: deletedUserIds.has(userId) }
              : { deletedUserIds: [...deletedUserIds] }
          )
        );
      });

      server.middlewares.use("/api/webhooks/april", async (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end("Method Not Allowed");
          return;
        }

        let event: Record<string, unknown>;
        try {
          event = await readJsonBody(req);
        } catch {
          res.statusCode = 400;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: "Invalid JSON body" }));
          return;
        }

        const eventType = pick(event, ["eventType", "event", "type", "name"]);
        console.log(`[webhook] received ${eventType ?? "<unknown event>"}`, JSON.stringify(event));

        if (eventType === USER_DELETION_EVENT) {
          const userId = pick(event, ["partnerUserId", "userId", "user_id", "id"]);
          if (!userId) {
            console.warn("[webhook] user.management.deletion with no user id — ignoring");
          } else {
            deletedUserIds.add(userId);
            console.log(`[webhook] user deleted in april: ${userId}`);
          }
        }

        // Acknowledge every well-formed event (including ones we don't
        // handle) so april doesn't keep retrying.
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ received: true }));
      });

      server.middlewares.use("/api/authorize", async (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end("Method Not Allowed");
          return;
        }

        try {
          const upstream = await fetch(
            `${APRIL_API_BASE}/v2/authentication/partner/authorize`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                partnerId: env.partnerId,
                partnerSecret: env.partnerSecret,
              }),
            }
          );

          const body = await upstream.text();
          res.statusCode = upstream.status;
          res.setHeader("Content-Type", "application/json");
          res.end(body);
        } catch (err) {
          res.statusCode = 502;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: "Failed to reach april authorization endpoint",
              detail: err instanceof Error ? err.message : String(err),
            })
          );
        }
      });

      server.middlewares.use("/api/user-auth-code", async (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end("Method Not Allowed");
          return;
        }

        try {
          const { userId } = await readJsonBody(req);

          const upstream = await fetch(
            `${APRIL_API_BASE}/v2/authentication/user/authorizeAndGenerateUserAuthCode`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                partnerId: env.partnerId,
                partnerSecret: env.partnerSecret,
                userId,
                applicationName: "PAYCHECK_ESTIMATION",
                taxYear: 2026,
                createUserIfMissing: true,
                isTermsAccepted: true,
                // openAt: "/filing/fix",
                // isKycConfirmed: true,
              }),
            }
          );

          const body = await upstream.text();
          res.statusCode = upstream.status;
          res.setHeader("Content-Type", "application/json");
          res.end(body);
        } catch (err) {
          res.statusCode = 502;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: "Failed to reach april user auth-code endpoint",
              detail: err instanceof Error ? err.message : String(err),
            })
          );
        }
      });
      // april's sandbox API doesn't send CORS headers, so document
      // uploads (multipart, with the user's bearer token) get blocked
      // by the browser's preflight check when called directly from the
      // client. Proxy the raw request through the dev server instead —
      // no secret involved here, this is purely a CORS workaround.
      server.middlewares.use("/api/documents/upload", async (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end("Method Not Allowed");
          return;
        }

        try {
          const body = await readRawBody(req);

          const upstream = await fetch(`${APRIL_API_BASE}/v2/documents/upload`, {
            method: "POST",
            headers: {
              "Content-Type": req.headers["content-type"] ?? "",
              Authorization: req.headers["authorization"] ?? "",
            },
            body,
          });

          const responseBody = await upstream.text();
          res.statusCode = upstream.status;
          res.setHeader("Content-Type", "application/json");
          res.end(responseBody);
        } catch (err) {
          res.statusCode = 502;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: "Failed to reach april document upload endpoint",
              detail: err instanceof Error ? err.message : String(err),
            })
          );
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");

  return {
    plugins: [react(), aprilAuthProxy(env)],
    // april's filing page sends a frame-ancestors CSP that only allow-lists
    // specific origins, including http://localhost:3000 — pin the dev
    // server there (and fail loudly, rather than silently switching ports)
    // so the iframe embed isn't blocked.
    server: {
      port: 3000,
      strictPort: true,
    },
  };
});
