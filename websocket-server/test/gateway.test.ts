import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once, on } from "node:events";
import { createServer, type Server, type OutgoingHttpHeaders } from "node:http";
import { brotliCompressSync } from "node:zlib";
import { WebSocket, WebSocketServer } from "ws";
import twilio from "twilio";
import { createGateway } from "../src/server.ts";
import { createPanel } from "../src/panel.ts";
import type { ModelCommand, PhoneCommand } from "../src/types.ts";
import { localPanelRequest } from "../../webapp/lib/local-panel-request.ts";
import { webhookReady, voiceMethod } from "../../webapp/lib/twilio-webhook.ts";
import type { PanelEvent } from "../../webapp/lib/handle-realtime-event.ts";

const origin = "https://example.invalid";
const token = "fixture-only";
const local = "http://localhost:3000";
const signature = (path: string, params: Record<string, string> = {}) =>
  twilio.getExpectedTwilioSignature(token, origin + path, params);

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "127.0.0.1:" + address.port;
}

async function handshake(address: string, path: string, headers: OutgoingHttpHeaders) {
  const ws = new WebSocket("ws://" + address + path, { headers });
  await once(ws, "open");
  ws.close();
  await once(ws, "close");
}

test("the tunnel only serves signed TwiML and signed call upgrades, never /logs or /tools", async (t) => {
  const addr = await listen(t, createGateway(origin, token, "fixture"));
  const post = (sig: string, caller = "fixture") =>
    fetch("http://" + addr + "/twiml", {
      method: "POST",
      body: new URLSearchParams({ From: caller }),
      headers: { "x-twilio-signature": sig },
    });
  const valid = signature("/twiml", { From: "fixture" });
  assert.equal((await post("invalid")).status, 403);
  assert.equal((await post(valid, "tampered")).status, 403);
  assert.match(await (await post(valid)).text(), /wss:\/\/example\.invalid\/call/);
  assert.equal((await fetch("http://" + addr + "/tools")).status, 404);
  await assert.rejects(handshake(addr, "/call", {}), /401/);
  await assert.rejects(handshake(addr, "/call", { "x-twilio-signature": valid }), /401/);
  const headers = { "x-twilio-signature": signature("/call") };
  await assert.rejects(handshake(addr, "/logs", headers), /400/);
  await assert.rejects(handshake(addr, "/call?changed=1", headers), /401/);
  await handshake(addr, "/call", headers);
});

test("the gateway rejects compressed and oversized forms without exposing parser errors", async (t) => {
  const addr = await listen(t, createGateway(origin, token, "fixture"));
  const post = (body: string | Buffer<ArrayBuffer>, encoding = "identity") =>
    fetch(`http://${addr}/twiml`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "content-encoding": encoding,
        "x-twilio-signature": signature("/twiml", { From: "fixture" }),
      },
      body,
    });

  const form = "From=fixture";
  const compressed = await post(brotliCompressSync(form), "br");
  assert.equal(compressed.status, 415);
  assert.equal(await compressed.text(), "Unsupported Media Type");
  const oversized = await post("From=" + "x".repeat(102400));
  assert.equal(oversized.status, 413);
  assert.equal(await oversized.text(), "Payload Too Large");
  assert.equal((await post(form)).status, 200);
});

// Buffer messages from the moment a socket connects, including back-to-back
// media and mark frames that can arrive in a single TCP read.
function peer<Message>(t: TestContext, socket: WebSocket) {
  t.after(() => socket.terminate());
  const messages = on(socket, "message", { close: ["close"] });
  return {
    send: (event: object) => socket.send(JSON.stringify(event)),
    async read(): Promise<Message> {
      const { value } = await messages.next();
      assert.ok(value, "Socket closed before the expected message");
      return JSON.parse(value[0].toString());
    },
  };
}

test("a signed call carries audio through the gateway and tears down both sockets", {
  timeout: 10000,
}, async (t) => {
  const server = createServer();
  const realtime = new WebSocketServer({ server });
  const address = await listen(t, server);
  const gateway = createGateway(origin, token, "fixture", () => new WebSocket("ws://" + address));
  const gatewayAddr = await listen(t, gateway);
  const panelAddr = await listen(t, createPanel());
  const panel = peer<PanelEvent>(t, new WebSocket(`ws://${panelAddr}/logs`, { origin: local }));
  assert.equal((await panel.read()).type, "bridge.ready");
  panel.send({ type: "session.update", session: { voice: "sage" } });
  assert.equal((await panel.read()).type, "bridge.saved");

  const params = { CallSid: "CA123" };
  const res = await fetch(`http://${gatewayAddr}/twiml`, {
    method: "POST",
    headers: { "x-twilio-signature": signature("/twiml", params) },
    body: new URLSearchParams(params),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/xml/);
  const streamUrl = (await res.text()).match(/<Stream\s+url="([^"]+)"/)?.[1];
  assert.equal(streamUrl, "wss://example.invalid/call");
  const path = new URL(streamUrl).pathname;
  const socket = new WebSocket(`ws://${gatewayAddr}${path}`, {
    headers: { "x-twilio-signature": signature(path) },
  });
  const phone = peer<PhoneCommand>(t, socket);
  await once(socket, "open");
  const connected = once(realtime, "connection");
  const streamSid = "MZ123";
  const mediaFormat = { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 };
  phone.send({ event: "start", start: { streamSid, mediaFormat } });
  const audio = Buffer.alloc(160, 0xff).toString("base64");
  phone.send({ event: "media", streamSid, media: { timestamp: "0", payload: audio } });

  const [modelSocket] = await connected;
  const model = peer<ModelCommand>(t, modelSocket);
  model.send({ type: "session.created" });
  assert.equal((await panel.read()).type, "session.created");
  const update = await model.read();
  assert.equal(update.type, "session.update");
  assert.equal(update.session.audio.output.voice, "sage");
  assert.equal(update.session.audio.input.format.type, "audio/pcmu");
  model.send({ type: "session.updated", session: update.session });
  assert.deepEqual(await model.read(), { type: "input_audio_buffer.append", audio });

  const payload = Buffer.alloc(320, 0x42).toString("base64");
  model.send({
    type: "response.output_audio.delta", response_id: "r1",
    item_id: "reply", content_index: 0, delta: payload,
  });
  assert.deepEqual(await phone.read(), { event: "media", streamSid, media: { payload } });
  const mark = await phone.read();
  assert.equal(mark.event, "mark");
  assert.equal(mark.streamSid, streamSid);
  assert.ok(mark.mark.name);
  phone.send(mark);
  const transcript = {
    type: "response.output_audio_transcript.done", response_id: "r1",
    item_id: "reply", transcript: "Welcome!",
  };
  model.send(transcript);
  // The panel gets the transcript, never the raw audio.
  assert.deepEqual(await panel.read(), transcript);
  model.send({ type: "response.done", response: { id: "r1", status: "completed", output: [] } });
  assert.equal((await panel.read()).type, "response.done");

  const closed = Promise.all([once(socket, "close"), once(modelSocket, "close")]);
  phone.send({ event: "stop", streamSid });
  assert.deepEqual(await panel.read(), { type: "bridge.ended" });
  await closed;
});

test("the panel rejects unknown origins, tunnel hosts and direct call upgrades", async (t) => {
  const addr = await listen(t, createPanel());
  for (const headers of [{}, { origin }, { origin: local, host: "example.invalid" }]) {
    await assert.rejects(handshake(addr, "/logs", headers), /401/);
  }
  await assert.rejects(handshake(addr, "/call", { origin: local }), /400/);
  await handshake(addr, "/logs", { origin: local });
  const tools = "http://" + addr + "/tools";
  assert.equal((await fetch(tools, { headers: { origin } })).status, 403);
  assert.equal((await fetch(tools, { headers: { origin: local } })).status, 200);
});

test("phone number management requires a local host and same-origin JSON writes", () => {
  const allowed = (method: string, headers: Record<string, string>) =>
    localPanelRequest(new Request(local, { method, headers }));
  const host = "localhost:3000";
  const headers = { host, origin: local, "content-type": "application/json" };
  assert.ok(allowed("GET", { host }));
  assert.ok(allowed("POST", headers));
  assert.ok(!allowed("GET", { host: "example.invalid" }));
  assert.ok(!allowed("POST", { ...headers, origin }));
  assert.ok(!allowed("POST", { ...headers, "content-type": "text/plain" }));
  assert.ok(!allowed("POST", { host, "content-type": "application/json" }));
});

test("the checklist requires the exact TwiML URL and POST, even for existing numbers", () => {
  const url = origin + "/twiml";
  assert.equal(voiceMethod, "POST");
  assert.ok(webhookReady(url, url, "POST"));
  assert.ok(!webhookReady(url, url, "GET"));
  assert.ok(!webhookReady(url, url, ""));
  assert.ok(!webhookReady(url, url + "/", "POST"));
  assert.ok(!webhookReady("", "", "POST"));
});
