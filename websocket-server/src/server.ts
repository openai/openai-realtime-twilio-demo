import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import dotenv from "dotenv";
import http from "node:http";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import cors from "cors";
import twilio from "twilio";
import { handleCallConnection, type Connection } from "./sessionManager.ts";
import { createPanel } from "./panel.ts";

export function openRealtime(
  apiKey: string,
  Socket: new (url: string, options: WebSocket.ClientOptions) => Connection = WebSocket
) {
  return new Socket("wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
}

export function createGateway(
  publicUrl: string,
  token: string,
  apiKey: string,
  connectRealtime = openRealtime
) {
  const url = new URL(publicUrl);
  if (url.protocol !== "https:" || url.href !== url.origin + "/" || !token || !apiKey) {
    throw new Error("Set PUBLIC_URL to an HTTPS origin, TWILIO_AUTH_TOKEN and OPENAI_API_KEY");
  }
  const app = express();
  const server = http.createServer(app);
  const twiml = readFileSync(new URL("./twiml.xml", import.meta.url), "utf8").replace(
    "{{WS_URL}}",
    `wss://${url.host}/call`
  );

  app.get("/public-url", cors(), (_req, res) => {
    res.json({ publicUrl: url.origin });
  });
  // Twilio sends plain forms. Parsing happens before signature verification
  // on the public tunnel, even when Express runs in development mode.
  const parseForm = express.urlencoded({ extended: false, inflate: false });
  const handleFormError: express.ErrorRequestHandler = (err, _req, res, next) => {
    if (err.status >= 400 && err.status < 500) return void res.sendStatus(err.status);
    next(err);
  };
  const serveTwiml: express.RequestHandler = (req, res) => {
    const signature = req.get("x-twilio-signature");
    if (
      req.originalUrl !== "/twiml" ||
      !req.is("application/x-www-form-urlencoded") ||
      !signature ||
      !twilio.validateRequest(token, signature, url.origin + "/twiml", req.body)
    ) {
      return void res.sendStatus(403);
    }
    res.type("text/xml").send(twiml);
  };
  app.post("/twiml", parseForm, handleFormError, serveTwiml);

  const streams = new WebSocketServer({
    server,
    path: "/call",
    maxPayload: 64 * 1024,
    verifyClient({ req }: { req: http.IncomingMessage }) {
      const signature = req.headers["x-twilio-signature"];
      if (req.url !== "/call" || typeof signature !== "string") return false;
      // Validate the configured public URL, never the tunnel's Host header.
      return [url.origin, `wss://${url.host}`].some((origin) =>
        twilio.validateRequest(token, signature, origin + "/call", {})
      );
    },
  });
  streams.on("connection", (ws) => handleCallConnection(ws, () => connectRealtime(apiKey)));
  return server;
}

// Node 22.13–22.17 lack import.meta.main. Node resolves symlinks in the
// module filename but preserves the launch path in argv.
const isMain = import.meta.main ?? (
  process.argv[1] && existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === import.meta.filename
);
if (isMain) {
  dotenv.config();
  const {
    PORT = "8081",
    PUBLIC_URL = "",
    TWILIO_AUTH_TOKEN = "",
    OPENAI_API_KEY = "",
  } = process.env;
  const server = createGateway(PUBLIC_URL, TWILIO_AUTH_TOKEN, OPENAI_API_KEY);
  createPanel().listen(8082, "127.0.0.1");
  server.listen(Number(PORT), "127.0.0.1", () => {
    console.log(`Twilio gateway on ${PORT}, local panel on 8082`);
  });
}
