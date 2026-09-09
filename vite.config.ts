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

// Dev-server-only middleware that proxies calls needing partnerSecret.
// partnerId/partnerSecret live in .env (server-side only, no VITE_ prefix)
// so they're never bundled into client code or sent to the browser.
function aprilAuthProxy(env: Record<string, string>): Plugin {
  return {
    name: "april-auth-proxy",
    configureServer(server) {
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
                applicationName: "FILING",
                taxYear: 2025,
                createUserIfMissing: true,
                isTermsAccepted: true,
                openAt: "/filing/fix",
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
