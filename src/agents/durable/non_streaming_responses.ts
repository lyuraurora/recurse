// Protocol-level non-streaming Responses transport for compaction summaries and
// one-shot completeSimple calls, driven by ProviderSpec.compaction_stream.
import type { Models, Provider } from "@earendil-works/pi-ai";
import type { CompactionStreamMode } from "../../models";

type Options = Parameters<Models["streamSimple"]>[2];
type RecordValue = Record<string, unknown>;

const MAX_SUMMARY_BYTES = 8 * 1024 * 1024;
const STREAM_PARSE_ERROR =
  /malformed server-sent event|could not parse message into json|stream ended before a terminal response event|unexpected (?:token|end of json)|json parse error/iu;

const providerModes = new WeakMap<Provider, CompactionStreamMode>();

const object = (value: unknown): value is RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Record a custom provider's compaction stream policy on its registered Provider. */
export function setProviderCompactionStreamMode(
  provider: Provider,
  mode: CompactionStreamMode,
): void {
  providerModes.set(provider, mode);
}

/** Read a provider's compaction stream policy; built-in providers stay streaming. */
function compactionStreamMode(
  models: Models,
  providerId: string,
): CompactionStreamMode {
  const provider = models.getProvider(providerId);
  return (provider && providerModes.get(provider)) ?? true;
}

/** True when a streaming Responses failure came from broken or truncated SSE. */
function isRetryableStreamParseError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return STREAM_PARSE_ERROR.test(message);
}

// Bound the decoded body even when the gateway uses chunked transfer.
async function readSummary(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_SUMMARY_BYTES) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    // Never include the remote body (or a JSON parser excerpt) in errors.
    if (error instanceof SyntaxError || error instanceof TypeError) return null;
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function invalidSummary(): Response {
  return Response.json(
    {
      error: {
        message: "Provider did not return a complete Responses JSON summary.",
      },
    },
    { status: 422 },
  );
}

// Reuse Pi's text, usage and stop-reason handling. Only validated, finished
// text becomes an output item; a length stop must not commit partial text.
function asPiEvents(data: unknown): Response {
  if (!object(data) || data.error != null) return invalidSummary();
  const events: string[] = [];
  const emit = (event: RecordValue) =>
    events.push(`data: ${JSON.stringify(event)}\n\n`);
  const usage = data.usage;
  const meta = {
    id: data.id,
    usage,
    service_tier: data.service_tier,
    status: data.status,
  };
  if (
    data.status === "incomplete" &&
    object(data.incomplete_details) &&
    data.incomplete_details.reason === "max_output_tokens"
  ) {
    emit({
      type: "response.incomplete",
      response: { ...meta, incomplete_details: data.incomplete_details },
    });
  } else {
    if (
      data.status !== "completed" ||
      data.incomplete_details != null ||
      !Array.isArray(data.output)
    )
      return invalidSummary();
    let count = 0;
    for (const item of data.output) {
      if (!object(item) || (item.status != null && item.status !== "completed"))
        return invalidSummary();
      if (item.type === "reasoning") continue;
      if (
        item.type !== "message" ||
        item.role !== "assistant" ||
        !Array.isArray(item.content) ||
        !item.content.length ||
        !item.content.every(
          (part: unknown) =>
            object(part) &&
            part.type === "output_text" &&
            typeof part.text === "string",
        ) ||
        !item.content.some((part) => part.text.trim())
      )
        return invalidSummary();
      emit({ type: "response.output_item.done", output_index: count++, item });
    }
    if (!count) return invalidSummary();
    emit({ type: "response.completed", response: meta });
  }
  return new Response(events.join("") + "data: [DONE]\n\n");
}

/** Rewrite one openai-responses request to stream: false JSON at the fetch
 * boundary and translate the validated reply back into Pi events in-process. */
export function nonStreamingResponsesOptions<T extends Options>(
  model: { api: string },
  options: T,
): T {
  if (model.api !== "openai-responses") return options;
  const send = options?.fetch ?? globalThis.fetch;
  // The SDK decides whether to iterate the result *before* invoking fetch.
  // Change the wire payload here, not the SDK's stream flag in onPayload.
  const transport = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    options?.signal?.throwIfAborted();
    if (typeof init?.body !== "string") return invalidSummary();
    const body = JSON.parse(init.body);
    delete body.stream_options;
    const headers = new Headers(init.headers);
    headers.set("accept", "application/json");
    headers.delete("content-length");
    const reply = await send(input, {
      ...init,
      headers,
      body: JSON.stringify({ ...body, stream: false }),
    });
    if (!reply.ok) {
      // Keep the retry policy and HTTP status, not a provider's echoed prompt.
      await reply.body?.cancel();
      const retry = reply.headers.get("retry-after");
      return Response.json(
        { error: { message: `Summary request HTTP ${reply.status}` } },
        {
          status: reply.status,
          headers: retry ? { "retry-after": retry } : {},
        },
      );
    }
    const type = reply.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase();
    if (
      type &&
      type !== "application/json" &&
      !type.endsWith("+json") &&
      type !== "text/plain"
    ) {
      await reply.body?.cancel();
      return invalidSummary();
    }
    const data = await readSummary(reply);
    init.signal?.throwIfAborted();
    options?.signal?.throwIfAborted();
    return asPiEvents(data);
  };
  return { ...options, fetch: transport as typeof fetch };
}

/** Summary transport adapter injected into the core context extension. */
export function createSummaryTransport(models: Models) {
  return {
    mode: (provider: string) => compactionStreamMode(models, provider),
    nonStreamingOptions: <T extends Record<string, unknown>>(
      model: { api: string },
      options: T,
    ) =>
      nonStreamingResponsesOptions(model, options as Options) as unknown as T,
    isStreamParseError: isRetryableStreamParseError,
  };
}

/** Apply custom provider compaction_stream policy to one-shot completeSimple
 * calls (including Pi Durable's fallback compaction) without touching live
 * streamSimple generation turns. */
export function withNonStreamingComplete(models: Models): Models {
  return new Proxy(models, {
    get(target, key) {
      if (key === "completeSimple")
        return async (
          ...[model, context, options]: Parameters<Models["completeSimple"]>
        ) => {
          if (model.api !== "openai-responses")
            return target.completeSimple(model, context, options);
          const mode = compactionStreamMode(target, model.provider);
          if (mode === false)
            return target.completeSimple(
              model,
              context,
              nonStreamingResponsesOptions(model, options),
            );
          if (mode === "auto") {
            const first = await target.completeSimple(model, context, options);
            if (
              first.stopReason === "error" &&
              !options?.signal?.aborted &&
              isRetryableStreamParseError(first.errorMessage)
            )
              return target.completeSimple(
                model,
                context,
                nonStreamingResponsesOptions(model, options),
              );
            return first;
          }
          return target.completeSimple(model, context, options);
        };
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
