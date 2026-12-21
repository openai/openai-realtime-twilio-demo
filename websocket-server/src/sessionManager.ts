import { RawData, WebSocket } from "ws";
import functions from "./functionHandlers";
import type { FunctionCallItem, FunctionHandler } from "./types";

interface Session {
  twilioConn?: WebSocket;
  frontendConn?: WebSocket;
  modelConn?: WebSocket;
  streamSid?: string;
  savedConfig?: {
    voice?: string;
    instructions?: string;
    tools?: unknown[];
  };
  pendingAudio?: string[];
  pendingTools?: Map<string, "backend" | "frontend">;
  playback?: {
    itemId: string;
    contentIndex: number;
    startTimestamp: number;
    bytes: number;
    pendingMark?: string;
  };
  interruptedItemId?: string;
  latestMediaTimestamp?: number;
  openAIApiKey?: string;
}

let session: Session = {};

export function handleCallConnection(ws: WebSocket, openAIApiKey: string) {
  endCall();
  session.twilioConn = ws;
  session.openAIApiKey = openAIApiKey;

  ws.on("message", (data) => {
    if (ws === session.twilioConn) handleTwilioMessage(data);
  });
  ws.on("error", () => ws.close());
  ws.on("close", () => {
    if (ws === session.twilioConn) endCall();
  });
}

export function handleFrontendConnection(ws: WebSocket) {
  cleanupConnection(session.frontendConn);
  session.frontendConn = ws;

  ws.on("message", (data) => {
    if (ws === session.frontendConn) handleFrontendMessage(data);
  });
  ws.on("error", () => ws.close());
  ws.on("close", () => {
    if (ws !== session.frontendConn) return;
    session.frontendConn = undefined;
    session.savedConfig = undefined;
    if (!session.twilioConn && !session.modelConn) session = {};
  });
}

async function handleFunctionCall(fnDef: FunctionHandler, item: FunctionCallItem) {
  let args: unknown;
  try {
    args = JSON.parse(item.arguments);
  } catch {
    return JSON.stringify({
      error: "Invalid JSON arguments for function call.",
    });
  }

  try {
    const result = await fnDef.handler(args as any);
    return result;
  } catch (err: any) {
    console.error("Error running function:", err);
    return JSON.stringify({
      error: `Error running function ${item.name}: ${err.message}`,
    });
  }
}

function handleTwilioMessage(data: RawData) {
  const msg = parseMessage(data);
  if (!msg) return;

  switch (msg.event) {
    case "start":
      if (session.streamSid || typeof msg.start?.streamSid !== "string") return;
      session.streamSid = msg.start.streamSid;
      session.latestMediaTimestamp = 0;
      // Hold the first caller frames until Realtime acknowledges the codec.
      session.pendingAudio = [];
      tryConnectModel();
      break;
    case "media": {
      const timestamp = Number(msg.media?.timestamp);
      if (!session.streamSid || !Number.isFinite(timestamp) ||
          typeof msg.media?.payload !== "string") return;
      session.latestMediaTimestamp = timestamp;
      if (session.pendingAudio) {
        // Bound startup buffering to 5 seconds of 20 ms Twilio frames.
        if (session.pendingAudio.length >= 250) session.pendingAudio.shift();
        session.pendingAudio.push(msg.media.payload);
      } else {
        appendAudio(msg.media.payload);
      }
      break;
    }
    case "mark":
      if (session.playback && msg.mark?.name === session.playback.pendingMark) {
        session.playback.pendingMark = undefined;
      }
      break;
    case "stop":
    case "close":
      endCall();
      break;
  }
}

function appendAudio(audio: string) {
  jsonSend(session.modelConn, { type: "input_audio_buffer.append", audio });
}

function handleFrontendMessage(data: RawData) {
  const msg = parseMessage(data);
  if (!msg) return;

  if (msg.type === "session.update") {
    session.savedConfig = msg.session;
    updateSession();
  } else if (
    msg.type === "conversation.item.create" &&
    msg.item?.type === "function_call_output" &&
    typeof msg.item.output === "string" &&
    session.pendingTools?.get(msg.item.call_id) === "frontend"
  ) {
    completeTool(msg.item.call_id, msg.item.output);
  }
}

function updateSession() {
  const { voice = "ash", instructions, tools } = session.savedConfig ?? {};
  jsonSend(session.modelConn, {
    type: "session.update",
    session: {
      type: "realtime",
      instructions,
      tools,
      output_modalities: ["audio"],
      audio: {
        input: {
          format: { type: "audio/pcmu" },
          transcription: { model: "gpt-transcribe" },
          turn_detection: { type: "server_vad", interrupt_response: true },
        },
        output: {
          format: { type: "audio/pcmu" },
          // Voice is fixed after the first response. Save changes for the next call.
          voice: session.playback || session.interruptedItemId ? undefined : voice,
        },
      },
    },
  });
}

function tryConnectModel() {
  if (!session.twilioConn || !session.streamSid || !session.openAIApiKey)
    return;
  if (session.modelConn) return;

  const model = new WebSocket(
    "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
    {
      headers: { Authorization: `Bearer ${session.openAIApiKey}` },
    }
  );
  session.modelConn = model;
  model.on("open", () => {
    if (model === session.modelConn) updateSession();
  });
  model.on("message", (data) => {
    if (model === session.modelConn) handleModelMessage(data);
  });
  model.on("error", () => model.close());
  model.on("close", () => {
    if (model === session.modelConn) endCall();
  });
}

function handleModelMessage(data: RawData) {
  const event = parseMessage(data);
  if (!event) return;

  // The UI needs transcripts and tool events, never the raw call audio.
  if (event.type !== "response.output_audio.delta") {
    jsonSend(session.frontendConn, event);
  }

  switch (event.type) {
    case "error":
      // A rejected initial configuration leaves the session on the wrong codec.
      if (session.pendingAudio) endCall();
      break;

    case "session.updated":
      session.pendingAudio?.forEach(appendAudio);
      session.pendingAudio = undefined;
      break;

    case "input_audio_buffer.speech_started":
      // The caller has started another turn. Late tools must not interrupt it.
      session.pendingTools = undefined;
      handleTruncation();
      break;

    case "response.output_audio.delta":
      if (event.item_id === session.interruptedItemId) break;
      if (session.twilioConn && session.streamSid) {
        if (!session.playback || session.playback.itemId !== event.item_id) {
          session.playback = {
            itemId: event.item_id,
            contentIndex: event.content_index,
            startTimestamp: session.latestMediaTimestamp ?? 0,
            bytes: 0,
          };
        }
        session.playback.bytes += Buffer.from(event.delta, "base64").length;
        session.playback.pendingMark = event.event_id;
        jsonSend(session.twilioConn, {
          event: "media",
          streamSid: session.streamSid,
          media: { payload: event.delta },
        });
        jsonSend(session.twilioConn, {
          event: "mark",
          streamSid: session.streamSid,
          mark: { name: event.event_id },
        });
      }
      break;

    case "response.done":
      if (event.response.status === "completed") {
        respondToTools(event.response.output ?? []);
      }
      break;
  }
}

type ResponseItem = {
  type: string;
  status?: string;
} & Partial<FunctionCallItem>;

function respondToTools(items: ResponseItem[]) {
  const pending = new Map<string, "backend" | "frontend">();
  session.pendingTools = pending;
  for (const item of items) {
    if (
      item.type !== "function_call" || item.status !== "completed" ||
      typeof item.name !== "string" || typeof item.arguments !== "string" ||
      typeof item.call_id !== "string" || pending.has(item.call_id)
    ) continue;
    const callId = item.call_id;
    const tool = functions.find((fn) => fn.schema.name === item.name);
    pending.set(callId, tool ? "backend" : "frontend");
    if (tool) {
      void handleFunctionCall(tool, { name: item.name, arguments: item.arguments })
        .then((output) => {
          if (session.pendingTools === pending) completeTool(callId, output);
        });
    }
  }
}

function completeTool(callId: string, output: string) {
  const pending = session.pendingTools;
  if (!pending?.delete(callId)) return;
  jsonSend(session.modelConn, {
    type: "conversation.item.create",
    item: { type: "function_call_output", call_id: callId, output },
  });
  // A single response can contain both backend tools and manual tools.
  if (!pending.size) jsonSend(session.modelConn, { type: "response.create" });
}

function handleTruncation() {
  const playback = session.playback;
  if (!playback) return;

  session.interruptedItemId = playback.itemId;
  session.playback = undefined;
  // Acknowledged marks mean Twilio has finished playing this audio.
  if (!playback.pendingMark) return;
  jsonSend(session.twilioConn, { event: "clear", streamSid: session.streamSid });

  // Server VAD cancels generation. Truncate unplayed audio in conversation
  // history, capped at the duration sent (8 kHz mono PCMU, 8 bytes per ms).
  const elapsedMs = (session.latestMediaTimestamp ?? 0) - playback.startTimestamp;
  jsonSend(session.modelConn, {
    type: "conversation.item.truncate",
    item_id: playback.itemId,
    content_index: playback.contentIndex,
    audio_end_ms: Math.max(0, Math.min(elapsedMs, Math.floor(playback.bytes / 8))),
  });
}

function endCall() {
  const { twilioConn, modelConn, frontendConn, savedConfig } = session;
  session = { frontendConn, savedConfig };
  cleanupConnection(twilioConn);
  cleanupConnection(modelConn);
}

function cleanupConnection(ws?: WebSocket) {
  if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
}

function parseMessage(data: RawData): any {
  try {
    return JSON.parse(data.toString());
  } catch {
    return null;
  }
}

function jsonSend(ws: WebSocket | undefined, obj: unknown) {
  if (!isOpen(ws)) return;
  ws.send(JSON.stringify(obj));
}

function isOpen(ws?: WebSocket): ws is WebSocket {
  return !!ws && ws.readyState === WebSocket.OPEN;
}
