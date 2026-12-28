// Discover custom OpenAI-compatible provider models from GET {base_url}/models
// with bounded reads, persistent caching, and manual config override/fallback.
import { isObject } from "../config_files";
import type { ProviderModel, ProviderSpec } from "./custom_providers";
import { validModelScopeKey } from "./model_id";

export const CUSTOM_PROVIDER_MODELS_VERSION = 1;
const MAX_DISCOVERY_BYTES = 2 * 1024 * 1024;
const MAX_PROVIDER_MODELS = 500;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;

export interface CachedCustomProviderEntry {
  updated_at: number | null;
  models: ProviderModel[];
}

export interface StoredCustomProviderModels {
  providers: Record<string, CachedCustomProviderEntry>;
}

type Warn = (event: string, fields: Record<string, string>) => void;

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function parseCachedModel(
  provider: string,
  value: unknown,
): ProviderModel | null {
  if (
    !isObject(value) ||
    typeof value.id !== "string" ||
    !value.id.trim() ||
    !validModelScopeKey(`${provider}/${value.id.trim()}`)
  )
    return null;
  const id = value.id.trim();
  const entry: ProviderModel = { id, effort: null };
  const label =
    typeof value.label === "string" && value.label.trim()
      ? value.label.trim()
      : typeof value.name === "string" && value.name.trim()
        ? value.name.trim()
        : typeof value.display_name === "string" && value.display_name.trim()
          ? value.display_name.trim()
          : undefined;
  if (label && label !== id) entry.label = label;
  const contextWindow =
    positiveInt(value.context_window) ??
    positiveInt(value.context_length) ??
    positiveInt(value.max_context_length) ??
    positiveInt(value.max_model_len);
  if (contextWindow !== undefined) entry.context_window = contextWindow;
  return entry;
}

/** Read the cached discovery document; invalid or mismatched versions read empty. */
export function readCustomProviderModels(
  data: unknown,
): StoredCustomProviderModels {
  const providers: Record<string, CachedCustomProviderEntry> =
    Object.create(null);
  if (
    !isObject(data) ||
    data.version !== CUSTOM_PROVIDER_MODELS_VERSION ||
    !isObject(data.providers)
  )
    return { providers };
  for (const [name, raw] of Object.entries(data.providers)) {
    if (
      !validModelScopeKey(name) ||
      !isObject(raw) ||
      !Array.isArray(raw.models)
    )
      continue;
    const seen = new Set<string>();
    const models: ProviderModel[] = [];
    for (const item of raw.models) {
      if (models.length >= MAX_PROVIDER_MODELS) break;
      const parsed = parseCachedModel(name, item);
      if (!parsed || seen.has(parsed.id)) continue;
      seen.add(parsed.id);
      models.push(parsed);
    }
    if (!models.length) continue;
    const updated =
      typeof raw.updated_at === "number" && Number.isFinite(raw.updated_at)
        ? raw.updated_at
        : null;
    providers[name] = { updated_at: updated, models };
  }
  return { providers };
}

/** Merge discovered models (primary) with manual config (metadata override + extras + fallback). */
export function mergeCustomProviderModels(
  manual: readonly ProviderModel[],
  discovered: readonly ProviderModel[] | undefined,
  discoverEnabled: boolean,
): ProviderModel[] {
  if (!discoverEnabled || !discovered?.length)
    return manual.map((model) => ({ ...model }));
  const manualById = new Map(manual.map((model) => [model.id, model]));
  const seen = new Set<string>();
  const merged: ProviderModel[] = [];
  for (const item of discovered) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const override = manualById.get(item.id);
    if (!override) {
      merged.push({ ...item });
      continue;
    }
    merged.push({
      id: item.id,
      ...(override.label !== undefined
        ? { label: override.label }
        : item.label !== undefined
          ? { label: item.label }
          : {}),
      ...(override.context_window !== undefined
        ? { context_window: override.context_window }
        : item.context_window !== undefined
          ? { context_window: item.context_window }
          : {}),
      effort: override.effort ?? item.effort,
    });
  }
  for (const item of manual) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push({ ...item });
  }
  return merged;
}

async function readBoundedJson(response: Response): Promise<unknown> {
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
      if (size > MAX_DISCOVERY_BYTES) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return null;
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function parseRemoteModels(
  provider: string,
  payload: unknown,
  warn?: Warn,
): ProviderModel[] | null {
  const rows = Array.isArray(payload)
    ? payload
    : isObject(payload) && Array.isArray(payload.data)
      ? payload.data
      : isObject(payload) && Array.isArray(payload.models)
        ? payload.models
        : null;
  if (!rows) return null;
  const seen = new Set<string>();
  const models: ProviderModel[] = [];
  let truncated = false;
  for (const row of rows) {
    const parsed = parseCachedModel(provider, row);
    if (!parsed || seen.has(parsed.id)) continue;
    if (models.length >= MAX_PROVIDER_MODELS) {
      truncated = true;
      break;
    }
    seen.add(parsed.id);
    models.push(parsed);
  }
  if (truncated)
    warn?.("custom_provider_models_truncated", {
      provider,
      accepted: String(MAX_PROVIDER_MODELS),
    });
  return models.length ? models : null;
}

interface CustomProviderDiscoveryDeps {
  providers(): Record<string, ProviderSpec>;
  cached(): Record<string, CachedCustomProviderEntry>;
  save(providers: Record<string, CachedCustomProviderEntry>): Promise<void>;
  resolveToken(
    provider: string,
    spec: ProviderSpec,
  ): Promise<string | undefined>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  warn?: Warn;
}

function equalCached(
  a: Record<string, CachedCustomProviderEntry>,
  b: Record<string, CachedCustomProviderEntry>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(b, key)) return false;
    const left = a[key]!;
    const right = b[key]!;
    if (
      left.updated_at !== right.updated_at ||
      left.models.length !== right.models.length
    )
      return false;
    for (let i = 0; i < left.models.length; i++) {
      const m1 = left.models[i]!;
      const m2 = right.models[i]!;
      if (
        m1.id !== m2.id ||
        m1.label !== m2.label ||
        m1.context_window !== m2.context_window
      )
        return false;
    }
  }
  return true;
}

/** Probe GET {base_url}/models for each authenticated custom provider with
 * discovery enabled. Failures keep prior cached models and fall back to manual
 * config without blocking callers or leaking secrets/bodies. */
export async function discoverCustomProviderModels(
  deps: CustomProviderDiscoveryDeps,
): Promise<{ updated: number; errors: string[] }> {
  const specs = deps.providers();
  const previous = deps.cached();
  const next: Record<string, CachedCustomProviderEntry> = Object.create(null);
  const errors: string[] = [];
  let updated = 0;
  const send = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));

  for (const [name, spec] of Object.entries(specs)) {
    if (deps.signal?.aborted) break;
    if (spec.discover_models === false) continue;
    const prior = Object.hasOwn(previous, name) ? previous[name] : undefined;
    if (prior) next[name] = prior;

    let token: string | undefined;
    try {
      token = (await deps.resolveToken(name, spec))?.trim();
    } catch {
      token = undefined;
    }
    if (!token) continue;

    const url = `${spec.base_url.replace(/\/+$/u, "")}/models`;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    deps.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await send(url, {
        method: "GET",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        const message = `HTTP ${response.status}`;
        errors.push(`${name}: ${message}`);
        deps.warn?.("custom_provider_discovery_failed", {
          provider: name,
          reason: message,
        });
        continue;
      }
      const payload = await readBoundedJson(response);
      const models = parseRemoteModels(name, payload, deps.warn);
      if (!models) {
        const message = "empty or invalid /models response";
        errors.push(`${name}: ${message}`);
        deps.warn?.("custom_provider_discovery_failed", {
          provider: name,
          reason: message,
        });
        continue;
      }
      next[name] = { updated_at: now(), models };
      updated += 1;
    } catch {
      if (deps.signal?.aborted) break;
      const reason = timedOut ? "timeout" : "request failed";
      errors.push(`${name}: ${reason}`);
      deps.warn?.("custom_provider_discovery_failed", {
        provider: name,
        reason,
      });
    } finally {
      clearTimeout(timer);
      deps.signal?.removeEventListener("abort", onAbort);
    }
  }

  if (!deps.signal?.aborted && !equalCached(previous, next))
    await deps.save(next);
  return { updated, errors };
}
