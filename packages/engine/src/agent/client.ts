import { z } from "zod";
import type { Config } from "../config.ts";
import { fieldsSchema } from "../grocery/batch-store.ts";
import {
  discardBody,
  readVendorJson,
  unsafeVendorUrl,
  vendorSignal,
} from "../sources/vendor-request.ts";

const line = z.strictObject({ line: z.int().positive() });
const schemas = {
  find_food: line,
  grocy_lookup: line,
  lookup_barcode: line,
  search_food_candidates: line,
  search_online: line,
  update_line: line.extend({
    fields: fieldsSchema.pick({
      name: true,
      amount: true,
      purchased_date: true,
      best_before_date: true,
      quantity_per_serving: true,
    }),
  }),
};
export type AgentToolName = keyof typeof schemas;
export type AgentToolInput<Name extends AgentToolName> = z.output<
  (typeof schemas)[Name]
>;
/** What the provider is offered (`wire`) and what its arguments must parse against (`schemas`). */
export interface AgentToolSchemas {
  schemas: Record<string, z.ZodType>;
  wire: readonly unknown[];
}
export const wireTools = (parameters: Record<string, z.ZodType>) =>
  Object.entries(parameters).map(([name, schema]) => ({
    type: "function",
    function: { name, parameters: z.toJSONSchema(schema, { io: "input" }) },
  }));
export const agentTools = wireTools(schemas);
export const groceryToolSchemas: AgentToolSchemas = {
  schemas,
  wire: agentTools,
};
// Gemini 3 and later reject the next request unless its tool calls carry this back.
const extraContent = z
  .object({
    google: z
      .object({ thought_signature: z.string().min(1).max(100_000) })
      .optional(),
  })
  .optional();
const callSchema = z.object({
  id: z.string().min(1),
  type: z.literal("function"),
  function: z.object({ name: z.string(), arguments: z.string() }),
  extra_content: extraContent,
});
const envelope = z.object({
  choices: z.tuple([
    z.object({
      finish_reason: z.string(),
      message: z.unknown(),
    }),
  ]),
});
export type AgentMessage = { role: "user" | "assistant"; content: string };
type ToolCall = Omit<z.infer<typeof callSchema>, "extra_content"> & {
  extra_content?: { google: { thought_signature: string } };
};
export type AgentCall = { wire: ToolCall; input: unknown };

export const assistantMessage = (
  reply: string,
  calls: readonly AgentCall[],
) => ({
  role: "assistant",
  content: reply || null,
  tool_calls: calls.map(({ wire }) => wire),
});
export const toolMessage = (callId: string, result: unknown) => ({
  role: "tool",
  tool_call_id: callId,
  content: JSON.stringify(result),
});
export type ClientFailure =
  | "agent_failed"
  | "agent_rate_limited"
  | "agent_incomplete"
  | "agent_invalid_response";

export async function agentCompletion(
  config: NonNullable<Config["agentModel"]>,
  tools: AgentToolSchemas,
  messages: readonly unknown[],
  unsafe: (text: string) => boolean,
  signal: AbortSignal,
  remaining: number,
  fetcher = fetch,
): Promise<
  | { status: ClientFailure }
  | { status: "ok"; reply: string; calls: AgentCall[] }
> {
  if (signal.aborted || !(remaining > 0)) return { status: "agent_failed" };
  const url = new URL(`${config.baseURL.replace(/\/+$/, "")}/chat/completions`);
  const body = JSON.stringify({
    model: config.model,
    stream: false,
    messages,
    tools: tools.wire,
    // JSON.stringify drops it when unset, for providers that reject the field.
    reasoning_effort: config.reasoningEffort,
  });
  if (unsafeVendorUrl(url, unsafe) || unsafe(body))
    return { status: "agent_failed" };
  const requestSignal = vendorSignal(
    { signal },
    Math.ceil(Math.min(30_000, remaining)),
  );
  let response: Response;
  try {
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      // A stream prevents fetch from replaying a string body on HTTP 421.
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
      }),
      duplex: "half",
      redirect: "manual",
      signal: requestSignal,
    };
    response = await fetcher(url, init);
  } catch {
    return { status: "agent_failed" };
  }
  if (!response.ok) {
    discardBody(response);
    return {
      status: response.status === 429 ? "agent_rate_limited" : "agent_failed",
    };
  }
  try {
    const raw = await readVendorJson(response, requestSignal);
    requestSignal.throwIfAborted();
    if (unsafe(JSON.stringify(raw))) return { status: "agent_failed" };
    const {
      choices: [choice],
    } = envelope.parse(raw);
    if (choice.finish_reason === "length")
      return { status: "agent_incomplete" };
    const message = z
      .object({
        role: z.literal("assistant"),
        content: z.string().nullish(),
        tool_calls: z.array(callSchema).optional(),
      })
      .parse(choice.message);
    const calls: AgentCall[] = [];
    const textReply =
      choice.finish_reason === "stop" &&
      !message.tool_calls &&
      typeof message.content === "string";
    if (
      !textReply &&
      (choice.finish_reason !== "tool_calls" || !message.tool_calls?.length)
    )
      return { status: "agent_invalid_response" };
    const ids = new Set<string>();
    for (const {
      id,
      function: { name, arguments: rawArgs },
      extra_content,
    } of message.tool_calls ?? []) {
      let unsafeField = false;
      const args: unknown = JSON.parse(rawArgs, (key, value: unknown) => {
        if (unsafe(key) || (typeof value === "string" && unsafe(value)))
          unsafeField = true;
        return value;
      });
      if (unsafeField) return { status: "agent_failed" };
      if (ids.has(id)) return { status: "agent_invalid_response" };
      ids.add(id);
      const schema = Object.hasOwn(tools.schemas, name) && tools.schemas[name];
      if (!schema) return { status: "agent_invalid_response" };
      const input = schema.parse(args);
      const signature = extra_content?.google?.thought_signature;
      const wire: ToolCall = {
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(input) },
        ...(signature
          ? { extra_content: { google: { thought_signature: signature } } }
          : {}),
      };
      calls.push({ wire, input });
    }
    const result = {
      status: "ok" as const,
      reply: message.content ?? "",
      calls,
    };
    const strings = [
      result.reply,
      ...result.calls.flatMap(({ wire }) => [wire.id, wire.function.arguments]),
    ];
    return strings.some(unsafe) || unsafe(JSON.stringify(result))
      ? { status: "agent_failed" }
      : result;
  } catch (error) {
    discardBody(response);
    const invalid =
      error instanceof SyntaxError ||
      error instanceof z.ZodError ||
      (error instanceof Error && error.message === "invalid_response");
    return {
      status:
        !requestSignal.aborted && invalid
          ? "agent_invalid_response"
          : "agent_failed",
    };
  }
}
