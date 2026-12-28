import { expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai";
import { customProviderSync } from "../../src/agents/durable/models.ts";
import {
  nonStreamingResponsesOptions,
  withNonStreamingComplete,
} from "../../src/agents/durable/non_streaming_responses.ts";

test("non-streaming Responses adapter rejects unsafe replies, honors cancellation, and auto-recovers from malformed SSE", async () => {
  const baseModels = createModels();
  customProviderSync(
    baseModels,
    () => "fixture",
  )({
    "custom-json": {
      base_url: "http://127.0.0.1:9/v1",
      env_key: "FIXTURE_KEY",
      wire_api: "responses",
      compaction_stream: false,
      models: [{ id: "fixture", effort: null }],
    },
    "custom-auto": {
      base_url: "http://127.0.0.1:9/v1",
      env_key: "FIXTURE_KEY",
      wire_api: "responses",
      models: [{ id: "fixture", effort: null }],
    },
    "custom-stream": {
      base_url: "http://127.0.0.1:9/v1",
      env_key: "FIXTURE_KEY",
      wire_api: "responses",
      compaction_stream: true,
      models: [{ id: "fixture", effort: null }],
    },
  });
  const models = withNonStreamingComplete(baseModels);
  const jsonModel = models.getModel("custom-json", "fixture")!;
  const autoModel = models.getModel("custom-auto", "fixture")!;
  const streamModel = models.getModel("custom-stream", "fixture")!;
  const message = {
    type: "message",
    role: "assistant",
    status: "completed",
    id: "m",
    content: [{ type: "output_text", text: "partial" }],
  };
  const full = { status: "completed", output: [message] };
  const options = { cacheRetention: "none" as const };
  expect(
    nonStreamingResponsesOptions({ api: "openai-completions" }, options),
  ).toBe(options);

  const run = async (reply: Response, cancel = false) => {
    const controller = new AbortController();
    let wire: unknown;
    const fixture = async (_url: unknown, init?: RequestInit) => {
      wire = JSON.parse(String(init?.body)).stream;
      if (cancel) controller.abort();
      return reply;
    };
    const result = await models.completeSimple(
      jsonModel,
      { messages: [{ role: "user", content: "fixture", timestamp: 1 }] },
      {
        ...options,
        fetch: fixture as typeof fetch,
        signal: controller.signal,
        maxRetries: 0,
      },
    );
    expect(wire).toBe(false);
    expect(result.content).toHaveLength(0);
    expect(result.errorMessage ?? "").not.toContain("private-marker");
    return result.stopReason;
  };
  for (const reply of [
    new Response('{"private-marker":'),
    Response.json({ error: { message: "private-marker" } }, { status: 401 }),
    Response.json({ ...full, status: "queued" }),
    Response.json({
      ...full,
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
    }),
    Response.json({ ...full, output: [message, { type: "function_call" }] }),
    Response.json({ ...full, output: [{ ...message, status: "incomplete" }] }),
    Response.json({
      ...full,
      output: [
        {
          ...message,
          content: [{ type: "refusal", refusal: "private-marker" }],
        },
      ],
    }),
    Response.json({
      ...full,
      output: [{ ...message, content: [{ type: "output_text", text: "  " }] }],
    }),
  ])
    expect(await run(reply)).toBe("error");
  expect(
    await run(
      Response.json({
        ...full,
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      }),
    ),
  ).toBe("length");
  expect(await run(Response.json(full), true)).toBe("aborted");

  const autoStreams: unknown[] = [];
  const recovered = await models.completeSimple(
    autoModel,
    { messages: [{ role: "user", content: "fixture", timestamp: 1 }] },
    {
      ...options,
      maxRetries: 0,
      fetch: (async (_url: unknown, init?: RequestInit) => {
        const stream = JSON.parse(String(init?.body)).stream;
        autoStreams.push(stream);
        if (stream)
          return new Response("data: not-json\n\n", {
            headers: { "content-type": "text/event-stream" },
          });
        return Response.json(full);
      }) as typeof fetch,
    },
  );
  expect(autoStreams).toEqual([true, false]);
  expect(recovered.stopReason).toBe("stop");
  expect(recovered.content).toMatchObject([{ type: "text", text: "partial" }]);

  const forcedStreams: unknown[] = [];
  const unrecovered = await models.completeSimple(
    streamModel,
    { messages: [{ role: "user", content: "fixture", timestamp: 1 }] },
    {
      ...options,
      maxRetries: 0,
      fetch: (async (_url: unknown, init?: RequestInit) => {
        const stream = JSON.parse(String(init?.body)).stream;
        forcedStreams.push(stream);
        return new Response("data: not-json\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch,
    },
  );
  expect(forcedStreams).toEqual([true]);
  expect(unrecovered.stopReason).toBe("error");
});
