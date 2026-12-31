export interface FunctionCallItem {
  name: string;
  arguments: string;
  call_id?: string;
}

export interface FunctionSchema {
  name: string;
  type: "function";
  description?: string;
  parameters: {
    type: string;
    properties: Record<string, { type: string; description?: string }>;
    required: string[];
  };
}

export interface FunctionHandler {
  schema: FunctionSchema;
  handler: (args: unknown, signal: AbortSignal) => Promise<string>;
}

// Only the fields used by the bridge. The provider can send additional events.
export type PhoneMessage = { streamSid?: string } & (
  | {
      event: "start";
      start?: {
        streamSid?: string;
        mediaFormat?: { encoding: string; sampleRate: number; channels: number };
      };
    }
  | { event: "media"; media?: { timestamp: unknown; payload: string } }
  | { event: "mark"; mark: { name: string } }
  | { event: "stop" | "close" }
);

export interface RealtimeSession {
  type: string;
  instructions?: string;
  tools?: unknown[];
  output_modalities: string[];
  audio: {
    input: {
      format: { type: string };
      transcription: { model: string } | null;
      turn_detection: {
        type: string;
        interrupt_response?: boolean;
        create_response?: boolean;
      };
    };
    output: { format: { type: string }; voice?: string };
  };
}

export type ModelEvent =
  | { type: "error"; error?: { event_id?: string } }
  | { type: "session.updated"; session: RealtimeSession }
  | { type: "response.created"; response: { id: string; metadata?: { bridge_turn?: string } } }
  | {
      type: "response.output_audio_transcript.delta" | "response.output_audio_transcript.done";
      response_id: string;
    }
  | { type: "input_audio_buffer.committed" | "input_audio_buffer.speech_started"; item_id: string }
  | {
      type:
        | "conversation.item.input_audio_transcription.completed"
        | "conversation.item.input_audio_transcription.failed";
      item_id: string;
      content_index?: number;
      event_id?: string;
    }
  | {
      type: "response.output_audio.delta";
      response_id: string;
      item_id: string;
      content_index: number;
      delta: string;
    }
  | { type: "response.done"; response: { id: string; status: string; output?: unknown[] } }
  | { type: "conversation.item.added"; item: { type: string } };

export type PhoneCommand = { streamSid: string } & (
  | { event: "media"; media: { payload: string } }
  | { event: "mark"; mark: { name: string } }
  | { event: "clear" }
);

export type ModelCommand =
  | { type: "session.update"; event_id: string; session: RealtimeSession }
  | { type: "input_audio_buffer.append"; audio: string }
  | { type: "response.create"; response: { metadata: { bridge_turn: string } } }
  | { type: "response.cancel"; response_id: string }
  | {
      type: "conversation.item.create";
      item: { type: "function_call_output"; call_id: string; output: string };
    }
  | { type: "conversation.item.truncate"; item_id: string; content_index: number; audio_end_ms: number };
