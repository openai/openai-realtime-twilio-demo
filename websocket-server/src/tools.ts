import functions from "./functionHandlers";
import type { FunctionCallItem } from "./types";

type ToolCall = FunctionCallItem & {
  call_id: string;
  id: string;
  type: "function_call";
  status: "completed";
};

function isTool(item: any): item is ToolCall {
  return (
    item?.type === "function_call" &&
    item.status === "completed" &&
    typeof item.name === "string" &&
    typeof item.arguments === "string" &&
    typeof item.call_id === "string" &&
    item.call_id.length > 0
  );
}

// Only the bridge may continue a response. Manual and automatic tools share
// the same deadline and cancellation boundary.
export class Tools {
  private seen = new Set<string>();
  private pending = new Map<string, { item: ToolCall; manual: boolean }>();
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;

  constructor(
    private send: (event: object) => void,
    private continueResponse: () => void
  ) {}

  get manual() {
    return [...this.pending.values()].filter((p) => p.manual).map((p) => p.item);
  }

  start(output: unknown[]) {
    const items = output.filter(isTool).filter((item) => !this.seen.has(item.call_id));
    if (!items.length) return;
    this.cancel();
    const controller = (this.controller = new AbortController());
    for (const item of items) {
      const id = item.call_id;
      if (this.seen.has(id)) continue;
      this.seen.add(id);
      const tool = functions.find((fn) => fn.schema.name === item.name);
      this.pending.set(id, { item, manual: !tool });
      if (tool) {
        // Defer parsing as well as execution until the whole batch is registered.
        void Promise.resolve()
          .then(() => {
            if (!controller.signal.aborted) {
              return tool.handler(JSON.parse(item.arguments), controller.signal);
            }
          })
          .catch(() => JSON.stringify({ error: "Tool execution failed" }))
          .then((result) => {
            if (!controller.signal.aborted && result !== undefined) this.finish(id, result);
          });
      }
    }
    this.timer = setTimeout(() => {
      for (const id of this.pending.keys()) {
        this.finish(id, JSON.stringify({ error: "Tool timed out" }));
      }
    }, 30_000);
  }

  answer(id: string, output: string) {
    if (this.pending.get(id)?.manual && typeof output === "string") this.finish(id, output);
  }

  private finish(id: string, output: string) {
    if (!this.pending.delete(id)) return;
    this.send({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: id, output },
    });
    if (!this.pending.size) {
      this.cancel();
      this.continueResponse();
    }
  }

  cancel() {
    this.controller?.abort();
    clearTimeout(this.timer);
    this.pending.clear();
  }
}
