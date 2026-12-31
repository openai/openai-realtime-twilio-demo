export type Item = {
  id: string;
  object: string;
  response_id?: string;
  previous_item_id?: string | null;
  manual?: boolean;
  type: "message" | "function_call" | "function_call_output";
  timestamp?: string;
  status?: "running" | "completed" | "cancelled" | "incomplete";
  // For "message" items
  role?: "system" | "user" | "assistant" | "tool";
  content: { type: string; text: string }[];
  // For "function_call" items
  name?: string;
  call_id?: string;
  arguments?: string;
  params?: Record<string, unknown>;
  // For "function_call_output" items
  output?: string;
};

export interface PhoneNumber {
  sid: string;
  friendlyName: string;
  voiceUrl?: string;
  voiceMethod?: string;
}

export type FunctionCall = {
  name: string;
  params: Record<string, unknown>;
  completed?: boolean;
  response?: string;
  status?: string;
  call_id?: string; // ensure each call has a call_id
};

export type Config = { instructions?: string; voice?: string; tools?: ToolSchema[] };

export interface ToolSchema {
  type: "function";
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}
