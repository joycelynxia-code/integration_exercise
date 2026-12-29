// Standalone webhook-only server, safe to expose through a public tunnel:
// unlike the Vite dev server it serves none of the partnerSecret-backed
// proxy routes. Run with: node scripts/webhook-server.mjs  (PORT defaults to 3001)
import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 3001);
const USER_DELETION_EVENT = "user.management.deletion";
const deletedUserIds = new Set();

// april's exact envelope isn't pinned down yet — read the event name and
// user id from common field names, top-level or under data/payload.
function pick(obj, keys) {
  const scopes = [obj, obj?.data, obj?.payload].filter(
    (s) => s && typeof s === "object"
  );
  for (const scope of scopes) {
    for (const key of keys) {
      if (typeof scope[key] === "string" && scope[key]) return scope[key];
    }
  }
  return undefined;
}

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

createServer((req, res) => {
  const url = new URL(req.url ?? "", "http://localhost");
  const ts = new Date().toISOString();
  console.log(`${ts} ${req.method} ${url.pathname}`);

  if (url.pathname === "/api/webhooks/deleted-users" && req.method === "GET") {
    const userId = url.searchParams.get("userId");
    return send(
      res,
      200,
      userId
        ? { userId, deleted: deletedUserIds.has(userId) }
        : { deletedUserIds: [...deletedUserIds] }
    );
  }

  if (url.pathname !== "/api/webhooks/april") return send(res, 404, { error: "Not found" });
  if (req.method !== "POST") return send(res, 405, { error: "Method Not Allowed" });

  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    // Log headers + raw body so we can see april's real format
    // (including any signature header) on the first live event.
    console.log(`${ts} [webhook] headers`, JSON.stringify(req.headers));
    console.log(`${ts} [webhook] body`, raw);

    let event;
    try {
      event = raw ? JSON.parse(raw) : {};
    } catch {
      return send(res, 400, { error: "Invalid JSON body" });
    }

    const eventType = pick(event, ["eventType", "event", "type", "name"]);
    console.log(`${ts} [webhook] received ${eventType ?? "<unknown event>"}`);

    if (eventType === USER_DELETION_EVENT) {
      const userId = pick(event, ["partnerUserId", "userId", "user_id", "id"]);
      if (userId) {
        deletedUserIds.add(userId);
        console.log(`${ts} [webhook] user deleted in april: ${userId}`);
      } else {
        console.warn(`${ts} [webhook] ${USER_DELETION_EVENT} with no user id`);
      }
    }

    send(res, 200, { received: true });
  });
}).listen(PORT, () => {
  console.log(`webhook server listening on http://localhost:${PORT}/api/webhooks/april`);
});
