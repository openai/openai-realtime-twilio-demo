const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { WebSocket } = require("ws");
const twilio = require("twilio");
const { createGateway } = require("../src/server");
const { createPanel } = require("../src/panel");

const origin = "https://example.invalid";
const token = "fixture-only";
const local = "http://localhost:3000";

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return "127.0.0.1:" + server.address().port;
}

async function handshake(address, path, headers) {
  const ws = new WebSocket("ws://" + address + path, { headers });
  await once(ws, "open");
  ws.close();
  await once(ws, "close");
}

test("the tunnel only serves signed TwiML and signed call upgrades, never /logs or /tools", async (t) => {
  const addr = await listen(t, createGateway(origin, token, "fixture"));
  const signature = (path, params = {}) =>
    twilio.getExpectedTwilioSignature(token, origin + path, params);
  const post = (sig, caller = "fixture") =>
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
  const { localPanelRequest } = require("../../webapp/lib/local-panel-request");
  const allowed = (method, headers) => localPanelRequest(new Request(local, { method, headers }));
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
  const { webhookReady, voiceMethod } = require("../../webapp/lib/twilio-webhook");
  const url = origin + "/twiml";
  assert.equal(voiceMethod, "POST");
  assert.ok(webhookReady(url, url, "POST"));
  assert.ok(!webhookReady(url, url, "GET"));
  assert.ok(!webhookReady(url, url, ""));
  assert.ok(!webhookReady(url, url + "/", "POST"));
  assert.ok(!webhookReady("", "", "POST"));
});
