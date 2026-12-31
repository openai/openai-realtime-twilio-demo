import http from "node:http";
import { WebSocketServer } from "ws";
import { handleFrontendConnection } from "./sessionManager.ts";
import functions from "./functionHandlers.ts";

// Only forward the Twilio port through the tunnel. The control socket and
// tool definitions are accessible only from the local web app.
export function createPanel(onConnection = handleFrontendConnection) {
  const origins = new Set(["http://localhost:3000", "http://127.0.0.1:3000"]);
  const allowed = (req: http.IncomingMessage) =>
    origins.has(req.headers.origin ?? "") &&
    req.headers.host === `127.0.0.1:${req.socket.localPort}`;
  const panel = http.createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/tools" || !allowed(req)) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, {
      "Access-Control-Allow-Origin": req.headers.origin,
      "Content-Type": "application/json",
    });
    res.end(JSON.stringify(functions.map((fn) => fn.schema)));
  });
  const logs = new WebSocketServer({
    server: panel,
    path: "/logs",
    maxPayload: 64 * 1024,
    verifyClient: ({ req }: { req: http.IncomingMessage }) => allowed(req),
  });
  logs.on("connection", onConnection);
  return panel;
}
