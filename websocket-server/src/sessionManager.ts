import { type RawData, WebSocket } from "ws";
import { Playback } from "./playback.ts";
import { Tools } from "./tools.ts";
import type { ModelCommand, ModelEvent, PhoneCommand, PhoneMessage, RealtimeSession } from "./types.ts";

export interface Connection {
  readonly readyState: WebSocket["readyState"];
  on(event: "message", listener: (data: RawData) => void): void;
  on(event: "open" | "close" | "error", listener: () => void): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

type PanelMessage =
  | { type: "session.update"; session: Config }
  | { type: "conversation.item.create"; item: { type: string; call_id: string; output: string } };

type Config = { voice?: string; instructions?: string; tools?: unknown[] };

const PCMU_BYTES_PER_MS = 8;
const SETUP_MS = 5000;
const MAX_STARTUP_BYTES = SETUP_MS * PCMU_BYTES_PER_MS;
const MIN_GAP_BYTES = 20 * PCMU_BYTES_PER_MS;
const MAX_GAP_BYTES = 1000 * PCMU_BYTES_PER_MS;
const VOICES = [
  "alloy", "ash", "ballad", "cedar", "coral", "echo", "marin", "sage", "shimmer", "verse",
];
let frontend: Connection | undefined;
let current: Call | undefined;
// This demo has one local operator. Keep the last saved settings across
// browser reconnects and calls, until the operator restarts the bridge.
let saved: Config = {};
let accepted: Config = {};

function configError(config: Config) {
  if (config.voice !== undefined && !VOICES.includes(config.voice))
    return "Select a supported voice.";
  if (config.instructions !== undefined && typeof config.instructions !== "string")
    return "Instructions must be text.";
  const tools: unknown = config.tools;
  if (tools === undefined) return;
  if (!Array.isArray(tools)) return "Tools must be an array.";
  const names = new Set<string>();
  for (const [i, tool] of tools.entries()) {
    if (tool?.type !== "function" || typeof tool.name !== "string" ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name))
      return `Tool ${i + 1} needs type "function" and a valid name.`;
    if (names.has(tool.name)) return `Duplicate tool name: ${tool.name}`;
    if (tool.parameters !== undefined && tool.parameters?.type !== "object")
      return `Tool ${tool.name} needs an object parameter schema.`;
    names.add(tool.name);
  }
}

function send(ws: Connection | undefined, event: object) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
}

function close(ws?: Connection) {
  if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
}

function read<T>(data: RawData): T | null {
  try {
    return JSON.parse(data.toString());
  } catch {
    return null;
  }
}

function decode(payload: unknown) {
  if (typeof payload !== "string" || !payload.length) return;
  const bytes = Buffer.from(payload, "base64");
  if (bytes.toString("base64") === payload) return bytes;
}

function save(config: Config) {
  saved = config;
  send(frontend, { type: "bridge.saved", config });
}

export function handleFrontendConnection(ws: Connection) {
  const previous = frontend;
  frontend = ws;
  previous?.close(4001, "Control moved to another tab");
  ws.on("message", (data) => {
    if (ws !== frontend) return;
    const msg = read<PanelMessage>(data);
    if (msg?.type === "session.update" && msg.session && typeof msg.session === "object" && !Array.isArray(msg.session)) {
      const { voice, instructions, tools } = msg.session;
      const config = { voice, instructions, tools };
      const message = configError(config);
      if (message) return send(ws, { type: "error", error: { message } });
      if (current) current.configure(config);
      else save(config);
    } else if (
      msg?.type === "conversation.item.create" &&
      msg.item?.type === "function_call_output"
    ) {
      current?.tools.answer(msg.item.call_id, msg.item.output);
    }
  });
  ws.on("error", () => close(ws));
  ws.on("close", () => {
    if (ws === frontend) frontend = undefined;
  });
  send(ws, {
    type: "bridge.ready",
    config: saved,
    voices: VOICES,
    active: !!current,
    manual: current?.tools.manual ?? [],
    pendingCallers: current ? [...current.pendingCallers] : [],
  });
}

export function handleCallConnection(ws: Connection, openModel: () => Connection) {
  if (current) {
    ws.on("error", () => close(ws));
    ws.close(1013, "Another call is active");
    return;
  }
  current = new Call(ws, openModel);
}

class Call {
  private readonly phone: Connection;
  private readonly openModel: () => Connection;
  private model?: Connection;
  private sid = "";
  private pending?: string[] = [];
  private bytes = 0;
  private lastFrame?: { mediaEnd: number; receivedEnd: number };
  private timer?: NodeJS.Timeout;
  private updating?: Config;
  private revision = 0;
  private queued?: Config;
  private playback = new Playback();
  private active = new Set<string>();
  private finished = new Set<string>();
  private interrupted = new Set<string>();
  private turn = 0;
  // Restore caller order across panel gaps without retaining transcript text.
  readonly pendingCallers = new Set<string>();
  private settledCallers = new Set<string>();
  private readonly seenTranscriptions = new Set<string>();
  readonly tools = new Tools(
    (event) => this.sendModel(event),
    () => this.sendModel({
      type: "response.create",
      response: { metadata: { bridge_turn: String(this.turn) } },
    })
  );

  constructor(phone: Connection, openModel: () => Connection) {
    this.phone = phone;
    this.openModel = openModel;
    this.armTimeout();
    phone.on("message", (data) => {
      if (current === this) this.onPhone(read(data));
    });
    phone.on("error", () => this.end("Phone connection failed"));
    phone.on("close", () => this.end());
  }

  private sendPhone(event: PhoneCommand) {
    send(this.phone, event);
  }

  private sendModel(event: ModelCommand) {
    send(this.model, event);
  }

  private armTimeout() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.end("Timed out waiting for audio setup"), SETUP_MS);
  }

  private end(error?: string) {
    if (current !== this) return;
    current = undefined;
    clearTimeout(this.timer);
    this.tools.cancel();
    this.interrupt(true);
    close(this.phone);
    close(this.model);
    send(frontend, { type: "bridge.ended", error });
  }

  private onPhone(msg: PhoneMessage | null) {
    if (!msg || (msg.streamSid && this.sid && msg.streamSid !== this.sid)) return;
    switch (msg.event) {
      case "start": {
        if (this.sid) return;
        const { streamSid, mediaFormat } = msg.start ?? {};
        if (
          !streamSid ||
          typeof streamSid !== "string" ||
          mediaFormat?.encoding !== "audio/x-mulaw" ||
          mediaFormat.sampleRate !== 8000 ||
          mediaFormat.channels !== 1
        ) {
          return this.end("Expected mono 8 kHz μ-law from Twilio");
        }
        this.sid = streamSid;
        this.connect();
        break;
      }
      case "media": {
        if (!this.sid || !msg.media) return;
        const { timestamp, payload } = msg.media;
        if ((typeof timestamp !== "number" &&
            (typeof timestamp !== "string" || !timestamp.trim())) ||
            !Number.isFinite(Number(timestamp)) || Number(timestamp) < 0) return;
        const bytes = decode(payload);
        if (!bytes) return this.end("Invalid phone audio");
        const padding = this.gapBytes(Number(timestamp), bytes.length);
        if (this.pending) {
          this.bytes += bytes.length + padding;
          if (this.bytes > MAX_STARTUP_BYTES) return this.end("Audio setup buffer full");
        }
        const audio = padding
          ? Buffer.concat([Buffer.alloc(padding, 0xff), bytes]).toString("base64")
          : payload;
        if (this.pending) this.pending.push(audio);
        else this.append(audio);
        break;
      }
      case "mark":
        this.playback.acknowledge(msg.mark?.name);
        break;
      case "stop":
      case "close":
        this.end();
    }
  }

  // Realtime sees concatenated samples, without Twilio's presentation timestamps.
  // Only pad a pause visible on both clocks. A timestamp jump alone must not
  // manufacture a turn boundary, and a network stall alone isn't missing audio.
  private gapBytes(timestamp: number, length: number) {
    const start = timestamp * PCMU_BYTES_PER_MS;
    const received = Math.floor(performance.now() * PCMU_BYTES_PER_MS);
    const previous = this.lastFrame;
    const end = start + length;
    // Re-anchor after a clock reset so an old frame can't create a false gap.
    if (!Number.isSafeInteger(end) || (previous && end < previous.mediaEnd)) {
      this.lastFrame = undefined;
      return 0;
    }
    this.lastFrame = { mediaEnd: end, receivedEnd: received + length };
    if (!previous) return 0;
    const gap = Math.min(
      start - previous.mediaEnd,
      received - previous.receivedEnd,
      MAX_GAP_BYTES
    );
    return gap >= MIN_GAP_BYTES ? gap : 0;
  }

  private append(audio: string) {
    this.sendModel({ type: "input_audio_buffer.append", audio });
  }

  private connect() {
    const model = (this.model = this.openModel());
    model.on("open", () => {
      if (current === this) this.configure(saved);
    });
    model.on("message", (data) => {
      if (current === this) this.onModel(read(data));
    });
    model.on("error", () => this.end("Realtime connection failed"));
    model.on("close", () => this.end("Realtime disconnected"));
  }

  configure(config: Config) {
    if (this.model?.readyState !== WebSocket.OPEN) return save(config);
    // session.updated has no client request ID. Allow only one in flight.
    if (this.updating) {
      this.queued = config;
      return;
    }
    this.updating = config;
    if (!this.pending) this.armTimeout();
    this.sendModel({
      type: "session.update",
      event_id: "settings-" + ++this.revision,
      session: {
        type: "realtime",
        instructions: config.instructions,
        tools: config.tools,
        output_modalities: ["audio"],
        audio: {
          input: {
            format: { type: "audio/pcmu" },
            transcription: { model: "gpt-transcribe" },
            turn_detection: { type: "server_vad", interrupt_response: true },
          },
          output: {
            format: { type: "audio/pcmu" },
            voice: this.playback.started ? undefined : (config.voice ?? "ash"),
          },
        },
      },
    });
  }

  private accept(session: RealtimeSession) {
    if (!this.updating) return;
    const { input, output } = session?.audio ?? {};
    if (
      session?.type !== "realtime" ||
      !Array.isArray(session.output_modalities) ||
      !session.output_modalities.includes("audio") ||
      input?.format?.type !== "audio/pcmu" ||
      output?.format?.type !== "audio/pcmu" ||
      input?.transcription?.model !== "gpt-transcribe" ||
      input?.turn_detection?.type !== "server_vad" ||
      input.turn_detection.interrupt_response !== true ||
      input.turn_detection.create_response === false
    ) {
      return this.end("Realtime did not accept the required audio settings");
    }
    // A mid-call voice change only takes effect on the next connection.
    accepted = this.playback.started
      ? { ...this.updating, voice: accepted.voice }
      : this.updating;
    if (this.updating !== saved) save(this.updating);
    this.pending?.forEach((payload) => this.append(payload));
    this.pending = undefined;
    this.finishUpdate();
  }

  private finishUpdate() {
    clearTimeout(this.timer);
    this.updating = undefined;
    if (this.queued) {
      const config = this.queued;
      this.queued = undefined;
      this.configure(config);
    }
  }

  private onModel(event: ModelEvent | null) {
    if (!event?.type) return;
    switch (event.type) {
      case "error":
        send(frontend, event);
        if (this.pending) {
          if (event.error?.event_id === "settings-" + this.revision && saved !== accepted) {
            save(accepted);
          }
          this.end("Realtime rejected session setup. Check the voice, instructions and tool schemas.");
        } else if (this.updating && event.error?.event_id === "settings-" + this.revision) {
          // A rejected edit leaves the current settings in effect.
          this.finishUpdate();
        }
        return;
      case "session.updated":
        this.accept(event.session);
        return;
      case "response.created": {
        const response = event.response;
        if (!response?.id || this.finished.has(response.id)) return;
        // A tool continuation can be in flight when VAD starts a new turn.
        // It had no response ID at interruption time, so cancel it now.
        const turn = response.metadata?.bridge_turn;
        if (turn !== undefined && turn !== String(this.turn)) {
          this.finished.add(response.id);
          this.interrupted.add(response.id);
          this.sendModel({ type: "response.cancel", response_id: response.id });
          return;
        }
        this.active.add(response.id);
        break;
      }
      case "response.output_audio_transcript.delta":
      case "response.output_audio_transcript.done":
        if (this.finished.has(event.response_id)) return;
        if (event.response_id) this.active.add(event.response_id);
        break;
      case "input_audio_buffer.committed":
        // A replayed commit must not create a new placeholder after reconnect.
        if (typeof event.item_id !== "string" || !event.item_id) return;
        if (this.settledCallers.has(event.item_id)) return;
        this.pendingCallers.add(event.item_id);
        break;
      case "conversation.item.input_audio_transcription.completed":
      case "conversation.item.input_audio_transcription.failed": {
        if (typeof event.item_id !== "string" || !event.item_id) return;
        const index = event.content_index ?? 0;
        if (!Number.isSafeInteger(index) || index < 0) return;
        // Scope replay detection to the part. Corrections have new event IDs,
        // while the offline demo omits IDs and sends one result per outcome.
        const eventId = typeof event.event_id === "string" ? event.event_id : "";
        const key = JSON.stringify([event.item_id, index, event.type, eventId]);
        if (this.seenTranscriptions.has(key)) return;
        this.seenTranscriptions.add(key);
        this.pendingCallers.delete(event.item_id);
        this.settledCallers.add(event.item_id);
        break;
      }
      case "input_audio_buffer.speech_started":
        if (this.settledCallers.has(event.item_id)) return;
        this.turn++;
        this.tools.cancel();
        this.interrupt();
        break;
      case "response.output_audio.delta": {
        if (this.finished.has(event.response_id)) {
          if (this.interrupted.has(event.response_id) && event.item_id &&
              Number.isInteger(event.content_index)) {
            const offset = this.playback.lateOffset(event.item_id, event.content_index);
            if (offset !== null) this.truncate(event.item_id, event.content_index, offset);
          }
          return;
        }
        const audio = decode(event.delta);
        if (this.pending || !audio || !event.item_id || !Number.isInteger(event.content_index)) {
          return this.end("Unexpected Realtime audio");
        }
        if (event.response_id) this.active.add(event.response_id);
        this.playback.append(event.item_id, event.content_index, audio, (payload, name) => {
          this.sendPhone({ event: "media", streamSid: this.sid, media: { payload } });
          this.sendPhone({ event: "mark", streamSid: this.sid, mark: { name } });
        });
        return; // Never stream raw audio to the browser.
      }
      case "response.done": {
        const response = event.response;
        if (!response || this.finished.has(response.id)) return;
        if (response.id) {
          this.finished.add(response.id);
          this.active.delete(response.id);
        }
        if (response.status === "failed") {
          send(frontend, { type: "error", error: { message: "Realtime response failed. Try another turn." } });
          send(frontend, { type: "response.done", response: { status: "failed", id: response.id } });
          return;
        }
        if (response.status === "completed" && Array.isArray(response.output)) {
          this.tools.start(response.output);
          send(frontend, { ...event, manual: this.tools.manual.map((item) => item.call_id) });
          return;
        }
        break;
      }
    }
    // Conversation messages can include audio. Render their transcript events instead.
    if (event.type === "conversation.item.added" && event.item?.type !== "function_call_output")
      return;
    send(frontend, event);
  }

  private truncate(itemId: string, contentIndex: number, played: number) {
    this.sendModel({
      type: "conversation.item.truncate",
      item_id: itemId,
      content_index: contentIndex,
      audio_end_ms: Math.floor(played / PCMU_BYTES_PER_MS),
    });
  }

  private interrupt(ending = false) {
    const played = this.playback.fullyPlayed();
    const parts = this.playback.interrupt();
    if (parts.length && !ending) {
      this.sendPhone({ event: "clear", streamSid: this.sid });
    }
    for (const id of this.active) {
      this.finished.add(id);
      this.interrupted.add(id);
      send(frontend, { type: "bridge.cancelled", response_id: id, played });
    }
    this.active.clear();
    for (const part of parts) {
      if (!ending) this.truncate(part.itemId, part.contentIndex, part.played);
      send(frontend, { type: "bridge.interrupted", item_id: part.itemId });
    }
  }
}
