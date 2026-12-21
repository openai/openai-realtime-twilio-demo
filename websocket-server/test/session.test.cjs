const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const ws = require("ws");

class Socket extends EventEmitter {
  static OPEN = 1;
  sent = [];
  readyState = Socket.OPEN;
  constructor(url, { headers } = {}) {
    super();
    if (url) {
      this.readyState = 0;
      this.url = url;
      this.headers = headers;
      Socket.model = this;
    }
  }
  receive(event) {
    this.emit("message", Buffer.from(JSON.stringify(event)));
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
}

ws.WebSocket = Socket;
const { handleCallConnection, handleFrontendConnection } = require("../src/sessionManager");
const handleRealtimeEvent = require("../../webapp/lib/handle-realtime-event").default;

// 20 ms of mu-law silence at 8 kHz.
const payload = Buffer.alloc(160, 0xff).toString("base64");
const media = (timestamp) => ({ event: "media", media: { payload, timestamp } });
const config = { instructions: "Help the caller.", voice: "coral", tools: [] };
const delta = {
  type: "response.output_audio.delta",
  item_id: "reply",
  content_index: 0,
  event_id: "chunk1",
  delta: payload,
};

function connect(t) {
  const frontend = new Socket();
  const phone = new Socket();
  handleFrontendConnection(frontend);
  frontend.receive({ type: "session.update", session: config });
  handleCallConnection(phone, "fixture");
  phone.receive({ event: "start", start: { streamSid: "call" } });
  const model = Socket.model;
  phone.receive(media("0"));
  model.readyState = Socket.OPEN;
  model.emit("open");
  t.after(() => {
    phone.close();
    frontend.close();
  });
  return { phone, model, frontend };
}

test("waits for PCMU configuration and forwards both directions", (t) => {
  const { phone, model, frontend } = connect(t);
  assert.equal(model.url, "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1");
  assert.deepEqual(model.headers, { Authorization: "Bearer fixture" });
  assert.deepEqual(model.sent, [{
    type: "session.update",
    session: {
      type: "realtime",
      output_modalities: ["audio"],
      instructions: config.instructions,
      tools: [],
      audio: {
        input: {
          format: { type: "audio/pcmu" },
          turn_detection: { type: "server_vad", interrupt_response: true },
          transcription: { model: "gpt-transcribe" },
        },
        output: { format: { type: "audio/pcmu" }, voice: "coral" },
      },
    },
  }]);
  model.receive({ type: "session.updated" });
  assert.deepEqual(model.sent[1], { type: "input_audio_buffer.append", audio: payload });
  model.receive(delta);
  assert.deepEqual(phone.sent, [
    { event: "media", streamSid: "call", media: { payload } },
    { event: "mark", streamSid: "call", mark: { name: "chunk1" } },
  ]);
  assert.ok(!frontend.sent.some((event) => event.type === delta.type));
  frontend.receive({ type: "session.update", session: { ...config, voice: "ash" } });
  assert.equal(model.sent.at(-1).session.audio.output.voice, undefined);
  phone.receive({ event: "stop" });
  assert.equal(model.readyState, 3);
  assert.equal(frontend.readyState, Socket.OPEN);
});

test("clears and truncates unplayed audio exactly once on interruption", (t) => {
  const { model, phone } = connect(t);
  model.receive({ type: "session.updated" });
  model.receive(delta);
  model.receive({ ...delta, event_id: "chunk2" });
  phone.receive({ event: "mark", mark: { name: "chunk1" } });
  phone.receive(media("20"));
  model.receive({ type: "input_audio_buffer.speech_started" });
  assert.deepEqual(phone.sent.at(-1), { event: "clear", streamSid: "call" });
  assert.deepEqual(model.sent.at(-1), {
    type: "conversation.item.truncate",
    item_id: "reply",
    content_index: 0,
    audio_end_ms: 20,
  });
  model.receive({ ...delta, event_id: "late" });
  model.receive({ type: "input_audio_buffer.speech_started" });
  assert.equal(phone.sent.length, 5);
  assert.equal(model.sent.length, 4);
});

test("completed playback is retained when the caller speaks again", (t) => {
  const { model, phone } = connect(t);
  model.receive({ type: "session.updated" });
  model.receive(delta);
  phone.receive({ event: "mark", mark: { name: "chunk1" } });
  model.receive({ type: "input_audio_buffer.speech_started" });
  assert.equal(phone.sent.length, 2);
  assert.equal(model.sent.length, 2);
});

test("caller and assistant transcript events update the correct UI rows", () => {
  let items = [];
  const receive = (ev) => handleRealtimeEvent(ev, (fn) => { items = fn(items); });
  receive({ type: "input_audio_buffer.speech_started", item_id: "caller" });
  receive({ type: "response.output_audio_transcript.delta", item_id: "reply", delta: "Hi" });
  assert.equal(items[1].content[0].text, "Hi");
  receive({ type: "conversation.item.input_audio_transcription.completed", item_id: "caller", transcript: "Hello" });
  receive({ type: "response.output_audio_transcript.done", item_id: "reply", transcript: "Hi!" });
  assert.deepEqual(items.map((item) => [item.role, item.content[0].text, item.status]), [
    ["user", "Hello", "completed"],
    ["assistant", "Hi!", "completed"],
  ]);
});

test("returns a tool result once after a completed response", async (t) => {
  const { model } = connect(t);
  model.receive({ type: "session.updated" });
  const item = {
    type: "function_call",
    name: "get_weather_from_coords",
    arguments: '{"latitude":1,"longitude":2}',
    status: "completed",
    call_id: "call_1",
  };
  const request = t.mock.method(global, "fetch", async () =>
    Response.json({ current: { temperature_2m: 18 } })
  );
  model.receive({ type: "response.output_item.done", item });
  model.receive({ type: "response.done", response: { status: "cancelled", output: [item] } });
  assert.equal(request.mock.callCount(), 0);
  model.receive({ type: "response.done", response: { status: "completed", output: [item] } });
  await new Promise(setImmediate);
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(model.sent.slice(-2), [
    {
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "call_1", output: '{"temp":18}' },
    },
    { type: "response.create" },
  ]);
});

test("a rejected initial audio configuration closes the call", (t) => {
  const { phone, model, frontend } = connect(t);
  const error = { type: "error", error: { message: "fixture" } };
  model.receive(error);
  assert.deepEqual(frontend.sent.at(-1), error);
  assert.equal(phone.readyState, 3);
  assert.equal(model.readyState, 3);
  assert.equal(model.sent.length, 1);
});

test("manual and backend tools continue once, after all results arrive", async (t) => {
  const { model, frontend } = connect(t);
  model.receive({ type: "session.updated" });
  const manual = {
    type: "function_call", status: "completed", call_id: "manual",
    name: "ping_no_args", arguments: "{}",
  };
  const backend = {
    ...manual, name: "get_weather_from_coords", call_id: "backend",
    arguments: '{"latitude":1,"longitude":2}',
  };
  t.mock.method(global, "fetch", async () => Response.json({ current: { temperature_2m: 18 } }));
  model.receive({ type: "response.done", response: { status: "completed", output: [manual, backend] } });
  const answer = (call_id) => frontend.receive({
    type: "conversation.item.create",
    item: { type: "function_call_output", call_id, output: "true" },
  });
  answer("backend");
  answer("manual");
  answer("manual");
  frontend.receive({ type: "response.create" });
  assert.equal(model.sent.at(-1).item.call_id, "manual");
  await new Promise(setImmediate);
  assert.deepEqual(model.sent.slice(2).map((e) => e.item?.call_id || e.type),
    ["manual", "backend", "response.create"]);
});

test("interrupted tools cannot trigger a response during the next turn", async (t) => {
  const { model, phone } = connect(t);
  model.receive({ type: "session.updated" });
  phone.receive({ event: "media" });
  phone.receive({ event: "media", media: { timestamp: "bad", payload } });
  const item = {
    type: "function_call", status: "completed", call_id: "weather",
    name: "get_weather_from_coords", arguments: '{"latitude":1,"longitude":2}',
  };
  t.mock.method(global, "fetch", async () => Response.json({ current: { temperature_2m: 18 } }));
  model.receive({ type: "response.done", response: { status: "completed", output: [item] } });
  model.receive({ type: "input_audio_buffer.speech_started" });
  await new Promise(setImmediate);
  assert.equal(model.sent.length, 2);
});

test("the panel ignores cancelled responses and retires unanswered tools on interruption", () => {
  let items = [];
  const receive = (ev) => handleRealtimeEvent(ev, (fn) => { items = fn(items); });
  const output = [{
    id: "item", type: "function_call", status: "completed", call_id: "ping",
    name: "ping_no_args", arguments: "{}",
  }];
  receive({ type: "response.done", response: { status: "cancelled", output } });
  assert.equal(items.length, 0);
  receive({ type: "response.done", response: { status: "completed", output } });
  assert.equal(items[0].status, "running");
  receive({ type: "input_audio_buffer.speech_started", item_id: "caller" });
  assert.equal(items[0].status, "cancelled");
  receive({ type: "conversation.item.input_audio_transcription.failed", item_id: "caller" });
  assert.equal(items[1].content[0].text, "Transcript unavailable");
});
