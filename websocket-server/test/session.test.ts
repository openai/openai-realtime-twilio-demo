import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import type { WebSocket } from "ws";
import { openRealtime } from "../src/server.ts";
import { handleCallConnection, handleFrontendConnection, type Connection } from "../src/sessionManager.ts";
import { Playback } from "../src/playback.ts";
import type { ModelCommand, PhoneCommand, RealtimeSession } from "../src/types.ts";
import type { Item } from "../../webapp/components/types.ts";
import handleRealtimeEvent, { type PanelEvent } from "../../webapp/lib/handle-realtime-event.ts";

class Socket<Frame = PanelEvent> extends EventEmitter implements Connection {
  static readonly OPEN = 1;
  sent: Frame[] = [];
  readyState: Connection["readyState"] = Socket.OPEN;

  receive(event: object) {
    this.emit("message", Buffer.from(JSON.stringify(event)));
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
}

function sent<T extends { type: string }, K extends T["type"]>(
  socket: Socket<T>, type: K, index = -1
) {
  const event = socket.sent.at(index);
  assert.ok(event);
  assert.equal(event.type, type);
  return event as Extract<T, { type: K }>;
}

class ModelSocket extends Socket<ModelCommand> {
  readonly url: string;
  readonly options: WebSocket.ClientOptions;

  constructor(url: string, options: WebSocket.ClientOptions) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = 0;
  }
}

function startCall(phone: Socket<PhoneCommand>) {
  let model: Connection | undefined;
  handleCallConnection(phone, () => (model = openRealtime("fixture", ModelSocket)));
  phone.receive(start);
  assert.ok(model instanceof ModelSocket);
  return model;
}

function transcript(events: PanelEvent[]) {
  let items: Item[] = [];
  for (const event of events) {
    handleRealtimeEvent(event, update => { items = update(items); });
  }
  return items;
}

// 20 ms of mu-law silence at 8 kHz.
const payload = Buffer.alloc(160, 0xff).toString("base64");
const media = (timestamp: unknown) => ({ event: "media", media: { payload, timestamp } });
const config = { instructions: "Help the caller.", voice: "coral", tools: [] };
const delta = {
  type: "response.output_audio.delta",
  item_id: "reply",
  content_index: 0,
  event_id: "chunk1",
  delta: payload,
};

const format = { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 };
const start = { event: "start", start: { streamSid: "call", mediaFormat: format } };
function accept(model: ModelSocket) {
  const update = model.sent.filter((e) => e.type === "session.update").at(-1);
  assert.ok(update);
  model.receive({ type: "session.updated", session: update.session });
}

function connect(t: TestContext) {
  const frontend = new Socket();
  const phone = new Socket<PhoneCommand>();
  handleFrontendConnection(frontend);
  frontend.receive({ type: "session.update", session: config });
  const model = startCall(phone);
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
  assert.deepEqual(model.options.headers, { Authorization: "Bearer fixture" });
  assert.deepEqual(model.sent, [
    {
      type: "session.update",
      event_id: "settings-1",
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
    },
  ]);
  accept(model);
  assert.deepEqual(model.sent[1], { type: "input_audio_buffer.append", audio: payload });
  model.receive(delta);
  assert.deepEqual(phone.sent, [
    { event: "media", streamSid: "call", media: { payload } },
    { event: "mark", streamSid: "call", mark: { name: "1" } },
  ]);
  assert.ok(!frontend.sent.some((event) => event.type === delta.type));
  frontend.receive({ type: "session.update", session: { ...config, voice: "ash" } });
  assert.equal(sent(model, "session.update").session.audio.output.voice, undefined);
  phone.receive({ event: "stop" });
  assert.equal(model.readyState, 3);
  assert.equal(frontend.readyState, Socket.OPEN);
});

test("clears and truncates unplayed audio exactly once on interruption", (t) => {
  const { model, phone } = connect(t);
  accept(model);
  model.receive(delta);
  model.receive({ ...delta, event_id: "chunk2" });
  phone.receive({ event: "mark", mark: { name: "1" } });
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
  accept(model);
  model.receive(delta);
  phone.receive({ event: "mark", mark: { name: "1" } });
  model.receive({ type: "input_audio_buffer.speech_started" });
  assert.equal(phone.sent.length, 2);
  assert.equal(model.sent.length, 2);
});

test("caller and assistant transcript events update the correct UI rows", () => {
  let items: Item[] = [];
  const receive = (event: PanelEvent) =>
    handleRealtimeEvent(event, update => { items = update(items); });
  receive({ type: "input_audio_buffer.speech_started", item_id: "caller" });
  receive({ type: "response.output_audio_transcript.delta", item_id: "reply", delta: "Hi" });
  assert.equal(items[1].content[0].text, "Hi");
  receive({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "caller",
    transcript: "Hello",
  });
  receive({ type: "response.output_audio_transcript.done", item_id: "reply", transcript: "Hi!" });
  assert.deepEqual(
    items.map((item) => [item.role, item.content[0].text, item.status]),
    [
      ["user", "Hello", "completed"],
      ["assistant", "Hi!", "completed"],
    ]
  );
});

test("returns a tool result once after a completed response", async (t) => {
  const { model } = connect(t);
  accept(model);
  const item = {
    type: "function_call" as const,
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
  await tick();
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(model.sent.slice(-2), [
    {
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "call_1", output: '{"temp":18}' },
    },
    { type: "response.create", response: { metadata: { bridge_turn: "0" } } },
  ]);
});

test("a rejected initial audio configuration closes the call", (t) => {
  const { phone, model, frontend } = connect(t);
  const error = { type: "error", error: { message: "fixture" } };
  model.receive(error);
  assert.deepEqual(frontend.sent.at(-2), error);
  assert.equal(phone.readyState, 3);
  assert.equal(model.readyState, 3);
  assert.equal(model.sent.length, 1);
});

test("manual and backend tools continue once, after all results arrive", async (t) => {
  const { model, frontend } = connect(t);
  accept(model);
  const manual = {
    type: "function_call" as const,
    status: "completed",
    call_id: "manual",
    name: "ping_no_args",
    arguments: "{}",
  };
  const backend = {
    ...manual,
    name: "get_weather_from_coords",
    call_id: "backend",
    arguments: '{"latitude":1,"longitude":2}',
  };
  t.mock.method(global, "fetch", async () => Response.json({ current: { temperature_2m: 18 } }));
  model.receive({
    type: "response.done",
    response: { status: "completed", output: [manual, backend] },
  });
  const answer = (call_id: string) =>
    frontend.receive({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id, output: "true" },
    });
  answer("backend");
  answer("manual");
  answer("manual");
  frontend.receive({ type: "response.create" });
  assert.equal(sent(model, "conversation.item.create").item.call_id, "manual");
  await tick();
  assert.deepEqual(
    model.sent.slice(2).map((e) => e.type === "conversation.item.create" ? e.item.call_id : e.type),
    ["manual", "backend", "response.create"]
  );
});

test("interrupted tools cannot trigger a response during the next turn", async (t) => {
  const { model, phone } = connect(t);
  accept(model);
  phone.receive({ event: "media" });
  phone.receive({ event: "media", media: { timestamp: "bad", payload } });
  const item = {
    type: "function_call" as const,
    status: "completed",
    call_id: "weather",
    name: "get_weather_from_coords",
    arguments: '{"latitude":1,"longitude":2}',
  };
  t.mock.method(global, "fetch", async () => Response.json({ current: { temperature_2m: 18 } }));
  model.receive({ type: "response.done", response: { status: "completed", output: [item] } });
  model.receive({ type: "input_audio_buffer.speech_started" });
  await tick();
  assert.equal(model.sent.length, 2);
});

test("the panel ignores cancelled responses and retires unanswered tools on interruption", () => {
  let items: Item[] = [];
  const receive = (event: PanelEvent) =>
    handleRealtimeEvent(event, update => { items = update(items); });
  const output = [
    {
      id: "item",
      type: "function_call" as const,
      status: "completed",
      call_id: "ping",
      name: "ping_no_args",
      arguments: "{}",
    },
  ];
  receive({ type: "response.done", response: { status: "cancelled", output } });
  assert.equal(items.length, 0);
  receive({ type: "response.done", response: { status: "completed", output } });
  assert.equal(items[0].status, "running");
  receive({ type: "input_audio_buffer.speech_started", item_id: "caller" });
  assert.equal(items[0].status, "cancelled");
  receive({ type: "conversation.item.input_audio_transcription.failed", item_id: "caller" });
  assert.equal(items[1].content[0].text, "Transcript unavailable");
});

const speech = { type: "input_audio_buffer.speech_started", item_id: "next" } as const;
const mark = (name: string) => ({ event: "mark", mark: { name } });
const done = (id: string, output: object[]) => ({
  type: "response.done",
  response: { id, status: "completed", output },
});
const manual = {
  id: "tool",
  name: "ping_no_args",
  type: "function_call" as const,
  status: "completed",
  call_id: "ping",
  arguments: "{}",
};
const weather = {
  ...manual,
  id: "backend",
  call_id: "weather",
  name: "get_weather_from_coords",
  arguments: '{"latitude":1,"longitude":2}',
};
const answer = {
  type: "conversation.item.create",
  item: { type: "function_call_output", call_id: "ping", output: "ok" },
};

test("saved config survives a logs reconnect before hangup and stale callbacks", (t) => {
  const { phone, frontend, model } = connect(t);
  accept(model);
  const tools = [{ type: "function", name: "ping_no_args" }];
  const custom = { ...config, tools, instructions: "Check a reservation." };
  frontend.receive({ type: "session.update", session: custom });
  accept(model);
  frontend.close();
  const logs = new Socket();
  handleFrontendConnection(logs);
  assert.deepEqual(sent(logs, "bridge.ready", 0).config, custom);
  phone.receive({ event: "stop" });
  const second = new Socket<PhoneCommand>();
  const next = startCall(second);
  phone.close();
  model.close();
  model.receive(delta);
  frontend.receive({ type: "session.update", session: config });
  next.readyState = 1;
  next.emit("open");
  const { audio, instructions, tools: schemas } = sent(next, "session.update", 0).session;
  assert.deepEqual(
    [audio.output.voice, instructions, schemas],
    ["coral", custom.instructions, tools]
  );
  assert.equal(second.sent.length, 0);
  second.close();
  logs.close();
});

test("queues edits behind setup and acknowledges only accepted settings", (t) => {
  const { frontend, model } = connect(t);
  const edited = { ...config, instructions: "Updated" };
  frontend.receive({ type: "session.update", session: edited });
  assert.equal(model.sent.length, 1);
  accept(model);
  assert.equal(sent(model, "session.update").session.instructions, edited.instructions);
  assert.deepEqual(sent(frontend, "bridge.saved").config, config);
  accept(model);
  assert.deepEqual(sent(frontend, "bridge.saved").config, edited);
  model.receive(delta);
  frontend.receive({ type: "session.update", session: { ...edited, voice: "ash" } });
  assert.equal(sent(model, "session.update").session.audio.output.voice, undefined);
  accept(model);
  assert.equal(sent(frontend, "bridge.saved").config.voice, "ash");
});

test("barge-in truncates the preamble and unheard reply separately, regardless of inbound clock", (t) => {
  const { phone, model } = connect(t);
  accept(model);
  model.receive({ ...delta, item_id: "preamble", response_id: "a" });
  model.receive({
    ...delta,
    item_id: "preamble",
    response_id: "a",
    delta: Buffer.alloc(7840, 255).toString("base64"),
  });
  model.receive(done("a", [manual]));
  phone.receive(mark("1"));
  model.receive({ ...delta, item_id: "answer", response_id: "b" });
  phone.receive(media("9000"));
  model.receive(speech);
  assert.deepEqual(
    model.sent
      .filter((e) => e.type === "conversation.item.truncate")
      .map((e) => [e.item_id, e.content_index, e.audio_end_ms]),
    [
      ["preamble", 0, 20],
      ["answer", 0, 0],
    ]
  );
  const before = phone.sent.length;
  model.receive(speech);
  model.receive({ ...delta, item_id: "preamble" });
  model.receive({ ...delta, item_id: "answer", response_id: "b" });
  model.receive({ ...delta, item_id: "other", response_id: "b" });
  assert.equal(phone.sent.length, before);
  assert.equal(phone.sent.filter((e) => e.event === "clear").length, 1);
  model.receive({ ...delta, item_id: "fresh", response_id: "c" });
  for (const e of phone.sent.slice(0, before)) if (e.event === "mark") phone.receive(e);
  model.receive(speech);
  assert.equal(sent(model, "conversation.item.truncate").item_id, "fresh");
  assert.equal(sent(model, "conversation.item.truncate").audio_end_ms, 0);
});

test("acknowledged audio survives a stalled media clock and duplicate or unknown marks", (t) => {
  const { phone, model } = connect(t);
  accept(model);
  for (let i = 0; i < 3; i++) model.receive(delta);
  for (const name of ["2", "2", "unknown", "1"]) phone.receive(mark(name));
  model.receive(speech);
  assert.equal(sent(model, "conversation.item.truncate").audio_end_ms, 40);
});

test("synthetic one-second 8 kHz PCMU sweep is byte exact across setup and irregular output chunks", (t) => {
  const { phone, model, frontend } = connect(t);
  const pcmu = Buffer.from(
    Array.from({ length: 8000 }, (_, i) => {
      const sample =
        i < 800 || i >= 7200
          ? 0
          : Math.round(15000 * Math.sin((2 * Math.PI * (350 + i / 40) * i) / 8000));
      const n = Math.min(Math.abs(sample), 32635) + 132;
      const e = Math.floor(Math.log2(n)) - 7;
      return (sample < 0 ? 127 : 255) ^ ((e << 4) | ((n >> (e + 3)) & 15));
    })
  );
  for (let offset = 160; offset < pcmu.length; offset += 160) {
    if (offset === 13 * 160) {
      assert.equal(model.sent.length, 1);
      accept(model);
    }
    phone.receive({
      event: "media",
      media: {
        timestamp: offset / 8,
        payload: pcmu.subarray(offset, offset + 160).toString("base64"),
      },
    });
  }
  assert.deepEqual(
    Buffer.concat(model.sent.slice(1).map((e) => {
      assert.equal(e.type, "input_audio_buffer.append");
      return Buffer.from(e.audio, "base64");
    })),
    pcmu
  );
  for (let i = 0; i < pcmu.length; i += 713) {
    model.receive({ ...delta, delta: pcmu.subarray(i, i + 713).toString("base64") });
  }
  const output = phone.sent
    .filter((e) => e.event === "media")
    .map((e) => Buffer.from(e.media.payload, "base64"));
  assert.deepEqual(Buffer.concat(output), pcmu);
  assert.ok(output.every((b) => b.length <= 320));
  assert.equal(
    new Set(phone.sent.filter((e) => e.event === "mark").map((e) => e.mark.name)).size,
    output.length
  );
  assert.ok(!frontend.sent.some((e) => e.type === delta.type));
});

function timedCall(t: TestContext) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const call = connect(t); // One 20 ms frame at timestamp zero, before session.updated.
  function receive(at: number, timestamp: number | string, bytes: Buffer) {
    now = at;
    call.phone.receive({
      event: "media",
      media: { timestamp, payload: bytes.toString("base64") },
    });
  }
  function audio() {
    return call.model.sent
      .filter((event) => event.type === "input_audio_buffer.append")
      .map((event) => Buffer.from(event.audio, "base64"));
  }
  return { ...call, receive, audio };
}

test("PCMU preserves a caller pause across setup and uses the actual frame length", (t) => {
  const { model, receive, audio } = timedCall(t);
  const first = Buffer.alloc(240, 0x23); // 30 ms
  const next = Buffer.alloc(80, 0x45);
  receive(20, "20", first);
  receive(650, "650", next);
  assert.deepEqual(audio(), []);
  accept(model);
  receive(660, 660, first);
  assert.deepEqual(Buffer.concat(audio()), Buffer.concat([
    Buffer.alloc(160, 0xff), first, Buffer.alloc(600 * 8, 0xff), next, first,
  ]));
});

test("PCMU pads only time missing on both clocks, with a one-second ceiling", (t) => {
  const { model, receive, audio } = timedCall(t);
  accept(model);
  const frame = Buffer.alloc(160, 0x42);
  receive(520, 20, frame);      // Network delay, contiguous samples.
  receive(540, 1040, frame);    // Timestamp jump, no delay.
  receive(579, 1079, frame);    // 19 ms gap, below one frame.
  receive(619, 1119, frame);    // 20 ms missing on both clocks.
  receive(739, 1439, frame);    // Only 100 of 300 ms missing at receipt.
  receive(1259, 1659, frame);   // Only 200 of 500 ms missing in the stream.
  receive(8279, 8679, frame);   // Never fill a multi-second gap in full.
  receive(8299, 8699, frame);   // No extra silence on the next frame.
  assert.deepEqual(audio().slice(1), [0, 0, 0, 20, 100, 200, 1000, 0].map(ms =>
    Buffer.concat([Buffer.alloc(ms * 8, 0xff), frame])
  ));
});

test("PCMU keeps overlapping frames intact and recovers from a bad media clock", (t) => {
  const { model, receive, audio } = timedCall(t);
  accept(model);
  const frame = Buffer.alloc(160, 0x24);
  receive(200, 10, frame);
  receive(400, 10, frame);
  receive(600, 0, frame);
  receive(800, 400, frame);
  receive(1000, Number.MAX_VALUE, frame);
  receive(1200, 600, frame);
  receive(1400, 800, frame);
  assert.deepEqual(audio().slice(1, 7), Array(6).fill(frame));
  assert.deepEqual(audio()[7], Buffer.concat([Buffer.alloc(180 * 8, 0xff), frame]));
});

test("PCMU gap padding counts toward the five-second setup limit", (t) => {
  const { model, receive, phone, frontend, audio } = timedCall(t);
  receive(1020, 1020, Buffer.alloc(3980 * 8, 0x42));
  assert.equal(phone.readyState, Socket.OPEN);
  receive(1021, 5000, Buffer.alloc(1));
  assert.notEqual(phone.readyState, Socket.OPEN);
  assert.notEqual(model.readyState, Socket.OPEN);
  assert.equal(sent(frontend, "bridge.ended").error, "Audio setup buffer full");
  assert.deepEqual(audio(), []);
});

for (const fault of [
  "input",
  "output",
  "transcriber",
  "text-only",
  "no-modalities",
  "no-interrupt",
  "vad",
  "missing",
  "overflow",
  "malformed",
  "timeout",
]) {
  test("fails closed on bad setup or audio: " + fault, (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { model, phone, frontend } = connect(t);
    const session: Partial<RealtimeSession> = structuredClone(sent(model, "session.update", 0).session);
    assert.ok(session.audio);
    switch (fault) {
      case "input":
      case "output":
        session.audio[fault].format.type = "audio/pcm";
        break;
      case "no-modalities":
        delete session.output_modalities;
        break;
      case "no-interrupt":
        delete session.audio.input.turn_detection.interrupt_response;
        break;
      case "text-only":
        session.output_modalities = ["text"];
        break;
      case "transcriber":
        session.audio.input.transcription = null;
        break;
      case "vad":
        session.audio.input.turn_detection.interrupt_response = false;
        break;
      case "missing":
        delete session.audio;
        break;
      case "overflow":
        phone.receive({
          event: "media",
          media: { timestamp: 20, payload: Buffer.alloc(39840).toString("base64") },
        });
        assert.equal(model.readyState, 1);
        phone.receive(media(5000));
        break;
      case "malformed":
        phone.receive({ event: "media", media: { timestamp: 20, payload: "!!!" } });
        break;
      case "timeout":
        t.mock.timers.tick(5001);
        break;
    }
    model.receive({ type: "session.updated", session });
    assert.equal(model.sent.length, 1);
    assert.equal(phone.readyState, 3);
    assert.equal(model.readyState, 3);
    assert.ok(sent(frontend, "bridge.ended").error);
  });
}

test("rejects bad Twilio format before opening a model and stop closes a connecting peer", () => {
  const bad = new Socket<PhoneCommand>();
  handleCallConnection(bad, () => assert.fail("must reject stereo"));
  bad.receive({
    event: "start",
    start: { ...start.start, mediaFormat: { ...format, channels: 2 } },
  });
  assert.equal(bad.readyState, 3);
  const phone = new Socket<PhoneCommand>();
  const model = startCall(phone);
  assert.equal(model.readyState, 0);
  phone.receive({ event: "stop" });
  model.emit("open");
  assert.equal(model.readyState, 3);
  assert.equal(model.sent.length, 0);
});

test("a second call cannot evict the first; model failure ends only the active call", (t) => {
  const { phone, model } = connect(t);
  const extra = new Socket<PhoneCommand>();
  handleCallConnection(extra, () => assert.fail());
  assert.equal(extra.readyState, 3);
  assert.equal(phone.readyState, 1);
  model.emit("error", new Error("disconnected"));
  assert.equal(phone.readyState, 3);
  assert.equal(model.readyState, 3);
});

test("replayed completion executes one handler and one continuation, even across responses", async (t) => {
  const { model } = connect(t);
  accept(model);
  const fetch = t.mock.method(global, "fetch", async () =>
    Response.json({ current: { temperature_2m: 19 } })
  );
  model.receive(done("r", [weather, weather]));
  await tick();
  model.receive(done("r", [weather]));
  model.receive(done("other", [weather]));
  await tick();
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(
    model.sent.slice(2).map((e) => e.type),
    ["conversation.item.create", "response.create"]
  );
});

test("manual tools survive a disconnect and unanswered tools expire once", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { model, frontend } = connect(t);
  accept(model);
  frontend.close();
  model.receive(done("r", [manual]));
  const logs = new Socket();
  handleFrontendConnection(logs);
  assert.deepEqual(sent(logs, "bridge.ready").manual, [manual]);
  t.mock.timers.tick(30001);
  logs.receive(answer);
  assert.match(sent(model, "conversation.item.create", 2).item.output, /timed out/);
  assert.deepEqual(
    model.sent.slice(2).map((e) => e.type),
    ["conversation.item.create", "response.create"]
  );
  logs.close();
});

test("backend exceptions and invalid arguments are reported without leaking details", async (t) => {
  const { model } = connect(t);
  accept(model);
  const request = t.mock.method(global, "fetch", async () => {
    throw new Error("sensitive");
  });
  model.receive(done("r", [weather, { ...weather, call_id: "bad", arguments: "{" }]));
  await tick();
  assert.equal(request.mock.callCount(), 1);
  assert.equal(
    model.sent.filter(
      (e) => e.type === "conversation.item.create" && e.item.output === '{"error":"Tool execution failed"}'
    ).length,
    2
  );
  assert.equal(model.sent.at(-1)?.type, "response.create");
});

test("malformed weather arguments cannot trigger outbound requests", async (t) => {
  const { model } = connect(t);
  accept(model);
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const invalid = [
    "null", "42", "[]", "{}", '{"latitude":1}', '{"longitude":2}',
    '{"latitude":"1","longitude":2}', '{"latitude":1,"longitude":1e999}',
  ];
  const calls = invalid.map((args, i) => ({ ...weather, call_id: String(i), arguments: args }));
  model.receive(done("bad-args", calls));
  await tick();
  assert.equal(request.mock.callCount(), 0);
  assert.equal(model.sent.length, 2 + calls.length + 1);
  for (const [i, call] of calls.entries()) {
    const { item } = sent(model, "conversation.item.create", i + 2);
    assert.equal(item.call_id, call.call_id);
    assert.deepEqual(JSON.parse(item.output), { error: "Tool execution failed" });
  }
  assert.equal(model.sent.at(-1)?.type, "response.create");
});

test("hangup aborts in-flight work and discards a late manual answer", async (t) => {
  const { model, phone, frontend } = connect(t);
  accept(model);
  let signal: AbortSignal | undefined;
  t.mock.method(
    global,
    "fetch",
    (_: unknown, init: RequestInit) =>
      new Promise((_, reject) => {
        assert.ok(init.signal);
        signal = init.signal;
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      })
  );
  model.receive(done("r", [weather, manual]));
  await tick();
  phone.close();
  frontend.receive(answer);
  await tick();
  assert.ok(signal?.aborted);
  assert.equal(model.sent.length, 2);
});

test("reverse transcription completions, duplicates and late deltas cannot corrupt order or revive a truncated reply", () => {
  let items: Item[] = [];
  const receive = (event: PanelEvent) =>
    handleRealtimeEvent(event, update => { items = update(items); });
  for (const id of ["a", "b"]) {
    receive({ ...speech, item_id: id });
    receive({ type: "input_audio_buffer.committed", item_id: id });
  }
  for (const id of ["b", "a", "a"]) {
    receive({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: id,
      transcript: id,
    });
  }
  const end = {
    type: "response.output_audio_transcript.done" as const,
    item_id: "x",
    response_id: "r",
    transcript: "Unheard",
  };
  receive(end);
  receive({ type: "response.done", response: { id: "r", status: "cancelled" } });
  receive({ type: "conversation.item.truncated", item_id: "x" });
  receive(end);
  receive({ ...end, type: "response.output_audio_transcript.delta", delta: "late" });
  assert.deepEqual(
    items.map((i) => [i.id, i.status, i.content[0]?.text]),
    [
      ["a", "completed", "a"],
      ["b", "completed", "b"],
      ["x", "cancelled", undefined],
    ]
  );
});

test("a rejected live edit keeps the accepted settings and call", (t) => {
  const { model, frontend, phone } = connect(t);
  accept(model);
  frontend.receive({ type: "session.update", session: { ...config, voice: "verse" } });
  model.receive({ type: "error", error: { event_id: sent(model, "session.update").event_id } });
  assert.equal(phone.readyState, 1);
  const logs = new Socket();
  handleFrontendConnection(logs);
  assert.deepEqual(sent(logs, "bridge.ready", 0).config, config);
  logs.close();
});

test("VAD before first audio drops a late preamble, transcript and tool completion", (t) => {
  const { model, frontend, phone } = connect(t);
  accept(model);
  model.receive({ type: "response.created", response: { id: "old" } });
  model.receive(speech);
  const before = frontend.sent.length;
  model.receive({ ...delta, response_id: "old" });
  model.receive({
    type: "response.output_audio_transcript.done",
    response_id: "old",
    item_id: "reply",
    transcript: "late",
  });
  model.receive(done("old", [manual]));
  frontend.receive(answer);
  assert.equal(phone.sent.length, 0);
  assert.equal(frontend.sent.length, before);
  model.receive({ ...delta, response_id: "old" });
  assert.deepEqual(model.sent.slice(2), [{
    type: "conversation.item.truncate", item_id: "reply", content_index: 0, audio_end_ms: 0,
  }]);
});

test("repeated barge-ins preserve the acknowledged FIFO prefix over 500 different schedules", () => {
  const playback = new Playback();
  let seed = 42;
  const random = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  type Mark = { name: string; item: string; ms: number };
  let old: Mark[] = [];
  for (let i = 0; i < 500; ++i) {
    const marks: Mark[] = [];
    const durations = new Map<string, number>();
    const count = random(4) + 1;
    for (let j = 0; j < count; ++j) {
      const item = i + "/" + j,
        duration = 1 + random(500);
      durations.set(item, duration);
      playback.append(item, 0, Buffer.alloc(duration * 8, 255), (payload, name) => {
        marks.push({ name, item, ms: Buffer.from(payload, "base64").length / 8 });
      });
    }
    for (const m of old) playback.acknowledge(m.name);
    const heard = random(marks.length + 1);
    const expected = new Map([...durations.keys()].map((item) => [item, 0]));
    for (const m of marks.slice(0, heard)) expected.set(m.item, (expected.get(m.item) ?? 0) + m.ms);
    if (heard) playback.acknowledge(marks[heard - 1].name);
    for (const [id, ms] of expected) if (ms === durations.get(id)) expected.delete(id);
    assert.deepEqual(
      playback.interrupt().map((p) => [p.itemId, p.played / 8]),
      [...expected]
    );
    assert.deepEqual(playback.interrupt(), []);
    old = marks;
  }
});

test("speech while a continuation is in flight cancels that response by ID only", (t) => {
  const { model, frontend, phone } = connect(t);
  accept(model);
  model.receive(done("tool-request", [manual]));
  frontend.receive(answer);
  const { metadata } = sent(model, "response.create").response;
  model.receive(speech);
  model.receive({ type: "response.created", response: { id: "late", metadata } });
  model.receive({ ...delta, response_id: "late" });
  model.receive(done("late", [{ ...manual, call_id: "stale" }]));
  assert.equal(phone.sent.length, 0);
  assert.deepEqual(model.sent.at(-2), { type: "response.cancel", response_id: "late" });
  assert.equal(sent(model, "conversation.item.truncate").audio_end_ms, 0);
  model.receive({ type: "response.created", response: { id: "new" } });
  model.receive({ ...delta, response_id: "new", item_id: "fresh" });
  assert.equal(phone.sent.length, 2);
});

test("reconnect discards stale caller rows and restores only pending manual tools", () => {
  let items: Item[] = [];
  const receive = (event: PanelEvent) =>
    handleRealtimeEvent(event, update => { items = update(items); });
  receive({ type: "conversation.item.input_audio_transcription.completed", item_id: "old", transcript: "Private" });
  receive({ type: "response.output_audio_transcript.delta", item_id: "assistant", delta: "Prior" });
  receive({ type: "bridge.ready", active: true, config, manual: [manual] });
  assert.deepEqual(items.map(item => item.call_id), [manual.call_id]);
  assert.equal(items[0].manual, true);
});

test("a rejected edit cannot drop a newer queued save", (t) => {
  const { model, frontend } = connect(t);
  accept(model);
  frontend.receive({ type: "session.update", session: { ...config, voice: "verse" } });
  const event_id = sent(model, "session.update").event_id;
  const corrected = { ...config, voice: "ash" };
  frontend.receive({ type: "session.update", session: corrected });
  model.receive({ type: "error", error: { event_id } });
  assert.equal(sent(model, "session.update").session.audio.output.voice, "ash");
  accept(model);
  assert.deepEqual(sent(frontend, "bridge.saved").config, corrected);
});

test("an interrupted reply with an acknowledged prefix truncates a later delta just once", (t) => {
  const { phone, model } = connect(t);
  accept(model);
  const part = { ...delta, response_id: "r" };
  model.receive(part);
  phone.receive(mark("1"));
  model.receive(speech);
  assert.equal(model.sent.length, 2);
  model.receive(part);
  model.receive(part);
  assert.deepEqual(model.sent.slice(2), [{
    type: "conversation.item.truncate", item_id: "reply", content_index: 0, audio_end_ms: 20,
  }]);
  assert.equal(phone.sent.length, 2);
});

test("hangup preserves played rows and retires pending or transcript-only replies", (t) => {
  const { model, phone, frontend } = connect(t);
  accept(model);
  const sendTranscript = (id: string) => model.receive({
    type: "response.output_audio_transcript.done", item_id: id, response_id: id, transcript: id,
  });
  for (const id of ["played", "queued", "text"]) {
    sendTranscript(id);
    if (id !== "text") model.receive({ ...delta, response_id: id, item_id: id });
    if (id === "played") phone.receive(mark("1"));
  }
  phone.receive({ event: "stop" });
  const items = transcript(frontend.sent);
  assert.deepEqual(items.map(item => item.status), ["completed", "cancelled", "cancelled"]);
});

test("malformed timestamps cannot throw and provider errors are sanitized", t => {
  const { model, frontend, phone } = connect(t);
  accept(model);
  for (const bad of [null, [], true, { toString: null }, "", " ", "-1"]) phone.receive(media(bad));
  assert.equal(model.sent.length, 2);
  model.receive({ type: "response.done", response: {
    id: "r", status: "failed", status_details: { error: { message: "sensitive" } },
  }});
  assert.equal(frontend.sent.at(-2)?.type, "error");
  assert.ok(!JSON.stringify(frontend.sent).includes("sensitive"));
});

test("acknowledged audio with an unfinished transcript never leaves stale words running", (t) => {
  const { model, phone, frontend } = connect(t);
  accept(model);
  const part = { response_id: "r", item_id: "reply" };
  model.receive({ ...part, type: "response.output_audio_transcript.delta", delta: "unfinished" });
  model.receive({ ...delta, ...part });
  phone.receive(mark("1"));
  model.receive(speech);
  model.receive({ ...part, type: "response.output_audio_transcript.done", transcript: "late" });
  model.receive({ type: "response.done", response: { id: "r", status: "cancelled" } });
  const items = transcript(frontend.sent);
  assert.equal(items[0].status, "completed");
  assert.equal(items[0].content[0].text, "Transcript unavailable");
});

test("invalid saved settings cannot poison subsequent calls", (t) => {
  const { frontend, phone } = connect(t);
  phone.close();
  const tool = { type: "function", name: "lookup" };
  for (const bad of [{ voice: "unknown" }, { tools: [{ name: "missing_type" }] },
    { tools: [tool, tool] }, { tools: [{ ...tool, parameters: null }] }]) {
    frontend.receive({ type: "session.update", session: bad });
    assert.equal(frontend.sent.at(-1)?.type, "error");
  }
  const logs = new Socket();
  handleFrontendConnection(logs);
  assert.deepEqual(sent(logs, "bridge.ready", 0).config, config);
  logs.close();
});

test("a provider-rejected startup edit restores the last accepted settings", (t) => {
  const { frontend, phone, model } = connect(t);
  accept(model);
  phone.close();
  frontend.receive({ type: "session.update", session: { ...config, instructions: "invalid" } });
  const next = new Socket<PhoneCommand>();
  const peer = startCall(next);
  peer.readyState = 1;
  peer.emit("open");
  peer.receive({ type: "error", error: { event_id: sent(peer, "session.update", 0).event_id } });
  assert.equal(next.readyState, 3);
  assert.deepEqual(sent(frontend, "bridge.saved", -2).config, config);
});

test("reconnect reserves pending caller turns ahead of later replies without replaying history", (t) => {
  const { frontend, model } = connect(t);
  accept(model);
  const commit = (item_id: string) => model.receive({ type: "input_audio_buffer.committed", item_id });
  const complete = (item_id: string) => model.receive({
    type: "conversation.item.input_audio_transcription.completed", item_id, transcript: item_id,
  });
  commit("old");
  complete("old");
  frontend.close();
  commit("a");
  commit("b");
  const logs = new Socket();
  handleFrontendConnection(logs);
  assert.deepEqual(sent(logs, "bridge.ready", 0).pendingCallers, ["a", "b"]);
  model.receive({ type: "response.output_audio_transcript.done",
    response_id: "r", item_id: "reply", transcript: "Hello" });
  complete("b");
  model.receive({ type: "conversation.item.input_audio_transcription.failed", item_id: "a" });
  const items = transcript(logs.sent);
  assert.deepEqual(items.map(item => item.id), ["a", "b", "reply"]);
  assert.ok(items.every(item => item.status === "completed"));
  const next = new Socket();
  handleFrontendConnection(next);
  assert.deepEqual(sent(next, "bridge.ready", 0).pendingCallers, []);
  next.close();
});

test("replayed commits cannot reopen settled callers on reconnect", (t) => {
  const { model, frontend } = connect(t);
  accept(model);
  const commit = (item_id: string) => model.receive({ type: "input_audio_buffer.committed", item_id });
  for (const outcome of ["completed", "failed"]) {
    commit(outcome);
    model.receive({
      type: "conversation.item.input_audio_transcription." + outcome,
      item_id: outcome,
      transcript: "Done",
    });
  }
  frontend.close();
  commit("completed");
  commit("failed");
  commit("pending");

  const panel = new Socket();
  handleFrontendConnection(panel);
  t.after(() => panel.close());
  assert.deepEqual(sent(panel, "bridge.ready", 0).pendingCallers, ["pending"]);
});

for (const outcome of ["completed", "failed"]) {
  test("replaying a " + outcome + " transcription cannot put the caller after the answer", (t) => {
    const { model, frontend } = connect(t);
    accept(model);
    const commit = { type: "input_audio_buffer.committed", item_id: "q" };
    const result = {
      type: "conversation.item.input_audio_transcription." + outcome,
      item_id: "q", event_id: "result-q", content_index: 0,
      ...(outcome === "completed" ? { transcript: "Question" } : { error: { message: "Failed" } }),
    };
    model.receive(commit);
    model.receive(result);
    assert.deepEqual(frontend.sent.at(-1), result);
    frontend.close();

    const panel = new Socket();
    handleFrontendConnection(panel);
    t.after(() => panel.close());
    assert.deepEqual(sent(panel, "bridge.ready", 0).pendingCallers, []);
    model.receive(commit);
    model.receive({ type: "response.output_audio_transcript.done",
      item_id: "answer", response_id: "r", transcript: "Live answer" });
    model.receive(result);

    const items = transcript(panel.sent);
    assert.deepEqual(items.map(item => item.content[0].text), ["Live answer"]);
  });
}

test("replaying whole caller turns in reverse cannot restore history or interrupt a live reply", (t) => {
  const { model, frontend } = connect(t);
  accept(model);
  const turn = (item_id: string, previous_item_id?: string) => {
    model.receive({ type: "input_audio_buffer.speech_started", item_id });
    model.receive({ type: "input_audio_buffer.committed", item_id, previous_item_id });
    model.receive({ type: "conversation.item.input_audio_transcription.completed",
      item_id, transcript: item_id });
  };
  frontend.close();
  turn("e");
  turn("f", "e");
  const panel = new Socket();
  handleFrontendConnection(panel);
  t.after(() => panel.close());
  model.receive({ type: "response.created", response: { id: "live" } });
  turn("f", "e");
  turn("e");
  assert.deepEqual(panel.sent.map(event => event.type), ["bridge.ready", "response.created"]);
});

test("transcription corrections and other content parts survive replay of the original event", (t) => {
  const { model, frontend } = connect(t);
  accept(model);
  const first = { type: "conversation.item.input_audio_transcription.completed",
    item_id: "a", content_index: 0, event_id: "original", transcript: "First" };
  const correction = { ...first, event_id: "correction", transcript: "Corrected" };
  const part = { ...first, event_id: "next", content_index: 1, transcript: "Next" };
  const before = frontend.sent.length;
  for (const event of [first, correction, first, part, first]) model.receive(event);
  assert.deepEqual(frontend.sent.slice(before), [first, correction, part]);
});

test("a reused event ID cannot hide a different caller item or content part", (t) => {
  const { model, frontend } = connect(t);
  accept(model);
  const first = { type: "conversation.item.input_audio_transcription.completed",
    event_id: "shared", item_id: "a", content_index: 0, transcript: "First" };
  const part = { ...first, content_index: 1, transcript: "Next" };
  const second = { ...first, item_id: "b", transcript: "Second" };
  model.receive({ type: "input_audio_buffer.committed", item_id: "b" });
  const before = frontend.sent.length;
  for (const event of [first, part, second, first, second]) model.receive(event);
  assert.deepEqual(frontend.sent.slice(before), [first, part, second]);
  const panel = new Socket();
  handleFrontendConnection(panel);
  t.after(() => panel.close());
  assert.deepEqual(sent(panel, "bridge.ready", 0).pendingCallers, []);
});

test("invalid transcription indexes cannot settle a caller or consume its event ID", (t) => {
  const { model, frontend } = connect(t);
  accept(model);
  const result = { type: "conversation.item.input_audio_transcription.completed",
    event_id: "result", item_id: "a", transcript: "Done" };
  model.receive({ type: "input_audio_buffer.committed", item_id: "a" });
  const before = frontend.sent.length;
  for (const content_index of [-1, 0.5, "0", {}, []]) model.receive({ ...result, content_index });
  model.receive({ type: "input_audio_buffer.committed", item_id: "a" });
  model.receive({ ...result, content_index: 0 });
  assert.deepEqual(frontend.sent.slice(before), [
    { type: "input_audio_buffer.committed", item_id: "a" },
    { ...result, content_index: 0 },
  ]);
});

test("without event IDs, each transcription outcome and content part reaches the panel once", (t) => {
  const { model, frontend } = connect(t);
  accept(model);
  const failed = { type: "conversation.item.input_audio_transcription.failed", item_id: "a" };
  const completed = { type: "conversation.item.input_audio_transcription.completed",
    item_id: "a", content_index: 0, transcript: "Recovered" };
  const next = { ...completed, content_index: 1, transcript: "Next" };
  const before = frontend.sent.length;
  for (const event of [failed, completed, failed, next, completed]) model.receive(event);
  assert.deepEqual(frontend.sent.slice(before), [failed, completed, next]);
});

test("an output limit preserves spoken text until a real playback interruption", () => {
  let items: Item[] = [];
  const receive = (event: PanelEvent) =>
    handleRealtimeEvent(event, update => { items = update(items); });
  receive({ type: "response.output_audio_transcript.done", item_id: "reply",
    response_id: "r", transcript: "Here is" });
  receive({ type: "response.done", response: { id: "r", status: "incomplete",
    status_details: { reason: "max_output_tokens" }, output: [manual] } });
  assert.equal(items.length, 1);
  assert.equal(items[0].status, "incomplete");
  assert.equal(items[0].content[0].text, "Here is");
  receive({ type: "bridge.interrupted", item_id: "reply" });
  assert.equal(items[0].status, "cancelled");
  assert.deepEqual(items[0].content, []);
});

test("late truncation confirmations do not invent a reply after the next caller turn", () => {
  let items: Item[] = [];
  const receive = (event: PanelEvent) =>
    handleRealtimeEvent(event, update => { items = update(items); });
  receive({ type: "input_audio_buffer.committed", item_id: "a" });
  receive({ ...speech, item_id: "b" });
  receive({ type: "conversation.item.truncated", item_id: "unheard" });
  receive({ type: "input_audio_buffer.committed", item_id: "b", previous_item_id: "unheard" });
  assert.deepEqual(items.map(item => item.id), ["a", "b"]);
});
