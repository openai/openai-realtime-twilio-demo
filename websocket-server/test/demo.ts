// An isolated local control panel with scripted peers. No gateway, dotenv,
// account, microphone or model connection is involved.
import { EventEmitter } from "node:events";
import { createPanel } from "../src/panel.ts";
import {
  handleCallConnection,
  handleFrontendConnection,
  type Connection,
} from "../src/sessionManager.ts";
import type { ModelCommand, PhoneCommand } from "../src/types.ts";

class Peer extends EventEmitter implements Connection {
  readyState: Connection["readyState"] = 1;
  readonly send: (data: string) => void;
  constructor(send: (data: string) => void) {
    super();
    this.send = send;
  }
  receive(event: object) {
    if (this.readyState === 1) this.emit("message", Buffer.from(JSON.stringify(event)));
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
}

let phone: Peer;
let model: Peer;
let serial = 0;
const id = () => String(++serial);
const silence = (ms: number) => Buffer.alloc(ms * 8, 0xff).toString("base64");

function caller(transcript: string) {
  const item_id = id();
  phone.receive({ event: "media", media: { timestamp: 0, payload: silence(20) } });
  model.receive({ type: "input_audio_buffer.speech_started", item_id });
  model.receive({ type: "input_audio_buffer.committed", item_id });
  model.receive({
    type: "conversation.item.input_audio_transcription.completed",
    item_id,
    transcript,
  });
}

function reply(transcript: string) {
  const response_id = id(),
    item_id = id();
  model.receive({ type: "response.created", response: { id: response_id } });
  model.receive({
    type: "response.output_audio.delta",
    item_id,
    response_id,
    content_index: 0,
    delta: silence(5000),
  });
  model.receive({
    type: "response.output_audio_transcript.done",
    response_id,
    item_id,
    transcript,
  });
  model.receive({
    type: "response.done",
    response: { id: response_id, status: "completed", output: [] },
  });
}

function start() {
  phone?.close();
  let queuedUntil = 0;
  phone = new Peer((data) => {
    const event: PhoneCommand = JSON.parse(data);
    if (event.event === "clear") queuedUntil = 0;
    // Browser tests can hold marks so the caller always interrupts queued audio.
    if (event.event === "mark" && process.env.DEMO_HOLD_PLAYBACK !== "1") {
      const target = phone;
      queuedUntil = Math.max(Date.now(), queuedUntil) + 40;
      setTimeout(() => target.receive(event), queuedUntil - Date.now());
    }
  });
  model = new Peer((data) => {
    const event: ModelCommand = JSON.parse(data);
    switch (event.type) {
      case "session.update":
        model.receive({ type: "session.updated", session: event.session });
        break;
      case "conversation.item.create":
        model.receive({ type: "conversation.item.added", item: { ...event.item, id: id() } });
        break;
      case "response.create":
        reply("Thanks, I received the tool result.");
        break;
    }
  });
  handleCallConnection(phone, () => model);
  phone.receive({
    event: "start",
    start: {
      streamSid: "demo",
      mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
    },
  });
  model.receive({ type: "session.created" });
  model.emit("open");
  caller("Can you help me check a reservation?");
  reply("Of course. Let me find your reservation. What name is it under?");
}

createPanel((ws) => {
  handleFrontendConnection(ws);
  ws.on("message", (data) => {
    let msg: { type: string; action?: string };
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg?.type !== "demo" || ws.readyState !== 1) return;
    if (msg.action === "End") return phone?.receive({ event: "stop" });
    if (msg.action === "Start" || phone?.readyState !== 1) start();
    if (msg.action === "Interrupt") {
      caller("Wait, I have the reference number.");
      reply("Go ahead. I’m listening.");
    }
    if (msg.action === "Tool") {
      caller("It’s DEMO-42. Can you confirm the time?");
      model.receive({
        type: "response.done",
        response: {
          id: id(),
          status: "completed",
          output: [
            {
              id: id(),
              call_id: id(),
              status: "completed",
              type: "function_call",
              name: "lookup_reservation",
              arguments: '{"reference":"DEMO-42"}',
            },
          ],
        },
      });
    }
  });
}).listen(Number(process.env.DEMO_PORT || 8083), "127.0.0.1", () =>
  console.log("Open http://localhost:3000/?demo=1 with the web app running.")
);
