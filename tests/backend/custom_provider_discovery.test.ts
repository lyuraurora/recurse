import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../../src/config";
import { discoverCustomProviderModels, PiModelUpdater } from "../../src/models";
import { Router } from "../../src/web/router";
import { registerSettingsRoutes } from "../../src/web/settings";
import { TaskSet } from "../../src/utils/tasks";
import { serveOpen } from "./http_open_app";
import { TEST_PI_MODELS } from "./pi_model_list_fixture";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

test("custom provider /models discovery overrides with manual metadata, preserves cache on failure, and falls back to manual config", async () => {
  const root = mkdtempSync(join(tmpdir(), "custom-provider-discovery-"));
  roots.push(root);
  const dataDir = join(root, "data");
  mkdirSync(join(dataDir, "config"), { recursive: true });

  const requests: { path: string; auth: string | null }[] = [];
  let mode: "ok" | "error" | "invalid" = "ok";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push({ path, auth: request.headers.get("authorization") });
      if (path === "/gw/v1/models") {
        if (mode === "error")
          return new Response("secret-gateway-body-error", { status: 502 });
        if (mode === "invalid") return new Response("{not-json");
        return Response.json({
          data: [
            { id: "alpha-pro", context_length: 200_000 },
            { id: "beta-fast", name: "Beta Auto", context_window: 272_000 },
            { id: "bad model id" },
          ],
        });
      }
      if (path === "/manual-only/v1/models")
        return Response.json({ data: [{ id: "should-not-be-fetched" }] });
      if (path === "/broken/v1/models")
        return new Response("broken-secret-body", { status: 404 });
      return new Response("not found", { status: 404 });
    },
  });

  try {
    const base = `http://127.0.0.1:${server.port}`;
    writeFileSync(
      join(dataDir, "config", "model-providers.json"),
      JSON.stringify({
        providers: {
          gw: {
            base_url: `${base}/gw/v1`,
            env_key: "GW_KEY",
            wire_api: "responses",
            models: [
              {
                id: "alpha-pro",
                label: "Alpha Custom Label",
                context_window: 300_000,
                effort: "xhigh",
              },
              { id: "manual-preview", label: "Manual Preview" },
            ],
          },
          "auto-empty": {
            base_url: `${base}/gw/v1`,
            env_key: "GW_KEY",
            wire_api: "responses",
            models: [],
          },
          broken: {
            base_url: `${base}/broken/v1`,
            env_key: "BROKEN_KEY",
            wire_api: "completions",
            models: [{ id: "fallback-model", label: "Fallback Model" }],
          },
          "manual-only": {
            base_url: `${base}/manual-only/v1`,
            env_key: "MANUAL_KEY",
            wire_api: "completions",
            discover_models: false,
            models: [{ id: "pinned-model", label: "Pinned" }],
          },
          unauthed: {
            base_url: `${base}/manual-only/v1`,
            env_key: "MISSING_KEY",
            wire_api: "completions",
            models: [{ id: "unauthed-model" }],
          },
        },
      }),
    );

    const env = {
      CHAT_DATA_DIR: dataDir,
      HOME: join(root, "home"),
      GW_KEY: "gw-secret-token",
      BROKEN_KEY: "broken-secret-token",
      MANUAL_KEY: "manual-secret-token",
    };
    const config = new Config({ env });
    await config.models.setPiModelList([]);

    const warnings: { event: string; fields: Record<string, string> }[] = [];
    const runDiscovery = () =>
      discoverCustomProviderModels({
        providers: () => config.models.customModelProviders(),
        cached: () => config.models.cachedCustomProviderModels(),
        save: (providers) => config.models.setCustomProviderModels(providers),
        resolveToken: async (_name, spec) =>
          env[spec.env_key as keyof typeof env],
        now: () => 1_790_000_000,
        warn: (event, fields) => warnings.push({ event, fields }),
      });

    const first = await runDiscovery();
    expect(first.updated).toBe(2);
    expect(first.errors).toEqual(["broken: HTTP 404"]);
    expect(JSON.stringify(warnings)).not.toContain("broken-secret");
    expect(JSON.stringify(warnings)).not.toContain("gw-secret-token");
    expect(requests.map((r) => r.path)).toEqual([
      "/gw/v1/models",
      "/gw/v1/models",
      "/broken/v1/models",
    ]);
    expect(requests[0]?.auth).toBe("Bearer gw-secret-token");

    const router = new Router();
    registerSettingsRoutes(router, {
      config,
      providers: { refreshOpenAI: async () => {} },
    } as unknown as Parameters<typeof registerSettingsRoutes>[1]);
    const { running } = await serveOpen(router, dataDir);
    try {
      const list = (await (
        await fetch(`${running.url}/api/settings/model-list`)
      ).json()) as {
        models: {
          id: string;
          label: string;
          route: string;
          context_window: number | null;
          reasoning_levels: string[] | null;
        }[];
      };
      expect(list.models).toEqual([
        {
          id: "gw/alpha-pro",
          label: "Alpha Custom Label",
          route: "gw",
          context_window: 300_000,
          reasoning_levels: null,
        },
        {
          id: "gw/beta-fast",
          label: "Beta Auto",
          route: "gw",
          context_window: 272_000,
          reasoning_levels: null,
        },
        {
          id: "gw/manual-preview",
          label: "Manual Preview",
          route: "gw",
          context_window: null,
          reasoning_levels: null,
        },
        {
          id: "auto-empty/alpha-pro",
          label: "alpha-pro",
          route: "auto-empty",
          context_window: 200_000,
          reasoning_levels: null,
        },
        {
          id: "auto-empty/beta-fast",
          label: "Beta Auto",
          route: "auto-empty",
          context_window: 272_000,
          reasoning_levels: null,
        },
        {
          id: "broken/fallback-model",
          label: "Fallback Model",
          route: "broken",
          context_window: null,
          reasoning_levels: null,
        },
        {
          id: "manual-only/pinned-model",
          label: "Pinned",
          route: "manual-only",
          context_window: null,
          reasoning_levels: null,
        },
      ]);
      expect(config.models.chatModel("gw/alpha-pro").effort).toBe("xhigh");
    } finally {
      await running.close();
    }

    mode = "error";
    const second = await runDiscovery();
    expect(second.updated).toBe(0);
    expect(second.errors).toContain("gw: HTTP 502");
    expect(JSON.stringify(second.errors)).not.toContain("secret-gateway-body");
    expect(
      config.models
        .customModelProviders()
        ["auto-empty"]?.models.map((m) => m.id),
    ).toEqual(["alpha-pro", "beta-fast"]);

    const rawProviders = JSON.parse(
      readFileSync(join(dataDir, "config", "model-providers.json"), "utf8"),
    ) as { providers: { "auto-empty": { models: unknown[] } } };
    expect(rawProviders.providers["auto-empty"].models).toEqual([]);

    mode = "ok";
    const tasks = new TaskSet(() => {});
    const updater = new PiModelUpdater({
      nativeRequest: async () => ({
        kind: "models",
        models: TEST_PI_MODELS.slice(0, 1),
      }),
      catalog: config.models,
      refreshCustomProviders: async () => (await runDiscovery()).errors,
      spawn: (name, work) => tasks.spawn(name, work),
      now: () => 1_790_000_100,
    });
    updater.start();
    await updater.settled();
    expect(updater.status()).toMatchObject({
      updating: false,
      updated_at: 1_790_000_100,
      count: 1,
      error: "broken: HTTP 404",
    });
  } finally {
    server.stop(true);
  }
});
