import type { Config, Item } from "../components/types.ts";

type ToolCall = {
  type: "function_call";
  id: string;
  name: string;
  arguments: string;
  call_id: string;
  status: string;
};

export type PanelEvent =
  | { type: "session.created" | "response.created" }
  | {
      type: "bridge.ready";
      active: boolean;
      config: Config;
      voices?: string[];
      pendingCallers?: string[];
      manual: ToolCall[];
    }
  | { type: "bridge.saved"; config: Config }
  | { type: "bridge.ended"; error?: string }
  | { type: "bridge.cancelled"; response_id: string; played?: string[] }
  | { type: "error"; error?: { message?: string } }
  | {
      type: "input_audio_buffer.speech_started" | "input_audio_buffer.committed";
      item_id: string;
      previous_item_id?: string;
    }
  | {
      type: "conversation.item.added";
      item: { type: "function_call_output"; id: string; call_id: string; output: string };
    }
  | {
      type:
        | "conversation.item.input_audio_transcription.completed"
        | "conversation.item.input_audio_transcription.failed";
      item_id: string;
      transcript?: string;
    }
  | { type: "response.output_audio_transcript.delta"; item_id: string; response_id?: string; delta: string }
  | { type: "response.output_audio_transcript.done"; item_id: string; response_id?: string; transcript: string }
  | { type: "conversation.item.truncated" | "bridge.interrupted"; item_id: string }
  | {
      type: "response.done";
      response: {
        id?: string;
        status: string;
        output?: (ToolCall | { id: string; type: "message" })[];
        status_details?: { reason: string };
      };
      manual?: string[];
    };

function row(fields: Omit<Item, "object">): Item {
  return { object: "realtime.item", timestamp: new Date().toLocaleTimeString(), ...fields };
}

const content = (text: string) => [{ type: "text", text }];

export default function handleRealtimeEvent(
  ev: PanelEvent,
  setItems: (update: (items: Item[]) => Item[]) => void
) {
  function upsert(id: string, fields: Omit<Item, "object" | "id">, reserve = false) {
    if (!id) return;
    setItems((prev) => {
      const index = prev.findIndex((m) => m.id === id);
      if (index < 0) {
        const next = [...prev];
        const before = prev.findIndex((m) => m.previous_item_id === id);
        next.splice(before < 0 ? next.length : before, 0, row({ id, ...fields }));
        return next;
      }
      const old = prev[index];
      if (old.status === "cancelled" || (old.status === "completed" && fields.status === "running"))
        return prev;
      const next = [...prev];
      next[index] = reserve
        ? { ...fields, ...old, previous_item_id: fields.previous_item_id ?? old.previous_item_id }
        : { ...old, ...fields };
      return next;
    });
  }

  function reserveCaller(id: string, previous_item_id?: string) {
    upsert(id, {
      type: "message",
      role: "user",
      content: content("..."),
      status: "running",
      previous_item_id,
    }, true);
  }

  function addTool(item: ToolCall, manual: boolean) {
    upsert(
      item.id,
      {
        ...item,
        role: "assistant",
        manual,
        content: content(`${item.name}(${item.arguments})`),
        status: "running",
      },
      true
    );
  }

  switch (ev.type) {
    case "session.created":
      setItems(() => []);
      break;
    case "bridge.ready":
      // The panel may have missed a hangup and an entirely new session.
      // Never carry another caller's rows across a gap in the event stream.
      setItems(() => []);
      for (const id of ev.pendingCallers ?? []) reserveCaller(id);
      for (const item of ev.manual) addTool(item, true);
      break;
    case "bridge.cancelled":
      setItems((prev) =>
        prev.map((item) => {
          if (item.response_id !== ev.response_id) return item;
          if (!ev.played?.includes(item.id)) return { ...item, status: "cancelled", content: [] };
          // An acknowledged prefix cannot establish which partial words were heard.
          return item.status === "running"
            ? { ...item, status: "completed", content: content("Transcript unavailable") }
            : item;
        })
      );
      break;
    case "bridge.ended":
      setItems((prev) =>
        prev.map((item) => (item.status === "running" ? { ...item, status: "cancelled" } : item))
      );
      break;
    case "input_audio_buffer.speech_started":
      setItems((prev) =>
        prev.map((item) =>
          item.type === "function_call" && item.status === "running"
            ? { ...item, status: "cancelled" }
            : item
        )
      );
    // Reserve rows before asynchronous transcription finishes.
    // falls through
    case "input_audio_buffer.committed":
      reserveCaller(ev.item_id, ev.previous_item_id);
      break;
    case "conversation.item.added": {
      const item = ev.item;
      if (item.type !== "function_call_output") break;
      upsert(item.id, {
        ...item,
        role: "tool",
        content: content(`Function call response: ${item.output}`),
        status: "completed",
      });
      setItems((prev) =>
        prev.map((m) =>
          m.call_id === item.call_id && m.type === "function_call"
            ? { ...m, status: "completed" }
            : m
        )
      );
      break;
    }
    case "conversation.item.input_audio_transcription.failed":
    case "conversation.item.input_audio_transcription.completed":
      upsert(ev.item_id, {
        type: "message",
        role: "user",
        content: content(ev.transcript ?? "Transcript unavailable"),
        status: "completed",
      });
      break;
    case "response.output_audio_transcript.delta":
      if (!ev.delta) break;
      setItems((prev) => {
        const existing = prev.find((item) => item.id === ev.item_id);
        if (!existing)
          return [
            ...prev,
            row({
              id: ev.item_id,
              type: "message",
              role: "assistant",
              response_id: ev.response_id,
              content: content(ev.delta),
              status: "running",
            }),
          ];
        if (existing.status !== "running") return prev;
        return prev.map((item) =>
          item !== existing
            ? item
            : {
                ...item,
                content: [...(item.content ?? []), ...content(ev.delta)],
              }
        );
      });
      break;
    case "response.output_audio_transcript.done":
      upsert(ev.item_id, {
        type: "message",
        role: "assistant",
        response_id: ev.response_id,
        content: content(ev.transcript),
        status: "completed",
      });
      break;
    case "conversation.item.truncated":
      // A late provider acknowledgement must not insert an unheard reply
      // into a newer turn. The bridge marks queued audio at interruption time.
      setItems(prev => prev.map(item => item.id === ev.item_id
        ? { ...item, status: "cancelled", content: [] }
        : item));
      break;
    case "bridge.interrupted":
      // The service cannot align words to a cut within an audio item.
      upsert(ev.item_id, { type: "message", role: "assistant", status: "cancelled", content: [] });
      break;
    case "response.done":
      if (ev.response.status !== "completed") {
        const ids = new Set((ev.response.output ?? []).map((m) => m.id));
        const incomplete = ev.response.status === "incomplete";
        setItems((prev) =>
          prev.map((m) =>
            m.role === "assistant" &&
            m.type === "message" &&
            (ids.has(m.id) || (ev.response.id && m.response_id === ev.response.id))
              ? incomplete
                ? { ...m, status: "incomplete" }
                : { ...m, status: "cancelled", content: [] }
              : m
          )
        );
        break;
      }
      for (const item of ev.response.output ?? []) {
        if (item.type === "function_call" && item.status === "completed") {
          addTool(item, ev.manual?.includes(item.call_id) ?? true);
        }
      }
  }
}
