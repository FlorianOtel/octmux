import * as path from "path";
import type { Backend } from "../backend/types.ts";
import type { OrchestraBadge, OrchestraRunEnded } from "../orchestra-watch.ts";

/**
 * Derive the project name shown in the status line from the configured server directory.
 * Returns the last path segment: "/home/u/proj" → "proj". Trailing slashes are ignored
 * (path.basename strips them). For "/" the result is "" (no segment).
 */
export function deriveProjectName(serverDirectory: string): string {
  return path.basename(serverDirectory);
}

/**
 * Operator guidance appended to error messages while an orchestra run is active.
 * Returns "" when no run is active (badge null), so plain errors stay unchanged.
 * A brain badge names `/brain-abandon`; a duo badge names `/duo-abandon`.
 */
export function abandonHint(badge: OrchestraBadge): string {
  if (badge === null) return "";
  const command = badge.mode === "duo" ? "/duo-abandon" : "/brain-abandon";
  return ` — run ${command} to clean up the session`;
}

/**
 * Format a token count as a human-readable string.
 * >= 1_000_000 → "1.2M" (1 decimal, drop trailing .0)
 * >= 1_000 → "12K" (1 decimal, drop trailing .0)
 * else → "500" (integer)
 */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return m % 1 === 0 ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return k % 1 === 0 ? `${k}K` : `${k.toFixed(1)}K`;
  }
  return String(n);
}

/**
 * Fetch the current git branch name via Bun.spawn.
 * Returns empty string if not in a git repo or on error.
 *
 * Called while Ink is mounted (startup and every turn end), so the child's
 * stderr must NOT be inherited: outside a git repo git writes "fatal: not a
 * git repository …" straight to the terminal, behind Ink's back, which
 * strands the live status row in scrollback. stdin is ignored, stdout is
 * captured for the branch name, and stderr is discarded.
 */
export async function fetchGitBranch(): Promise<string> {
  try {
    const proc = Bun.spawn(["git", "rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: process.cwd(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const exitCode = await proc.exited;
    if (exitCode !== 0) return "";
    const stdout = await new Response(proc.stdout).text();
    return stdout.trim();
  } catch {
    return "";
  }
}

/**
 * Fallback context window sizes for known models.
 */
export const MODEL_CONTEXT_FALLBACK: Record<string, number> = {
  "claude-sonnet-4-6": 1_000_000,
  "claude-sonnet-4-5": 200_000,
  "claude-haiku-4-5": 200_000,
  "claude-opus-4-7": 1_000_000,
  "claude-sonnet-4-6-20250514": 1_000_000,
  "claude-sonnet-4-5-20241022": 200_000,
  "claude-haiku-4-5-20241001": 200_000,
  "claude-opus-4-7-20250219": 1_000_000,
  "claude-fable-5": 1_000_000,
};

/**
 * Cache for context window lookups: ${providerID}/${modelID} → context window
 */
const contextWindowCache = new Map<string, number>();

/**
 * Get the context window size for a model.
 * 1. Calls backend.listProviders(), finds matching provider/model, reads limit.context
 * 2. Falls back to MODEL_CONTEXT_FALLBACK[modelID]
 * 3. Falls back to 200_000
 * Never throws; swallows errors silently.
 */
export async function getContextWindow(
  backend: Backend,
  providerID: string,
  modelID: string,
): Promise<number> {
  const cacheKey = `${providerID}/${modelID}`;
  if (contextWindowCache.has(cacheKey)) {
    return contextWindowCache.get(cacheKey)!;
  }

  try {
    const resp = await backend.listProviders();
    const provData = resp.data;
    if (provData) {
      // Pass 1: match provider ID first, then model by dict key OR mInfo.id field.
      // The dict key format may differ from sess.model.id (e.g. "moonshot/kimi-k2.7" vs "kimi-k2.7").
      for (const p of provData.all) {
        if (p.id === providerID) {
          for (const [mId, mInfo] of Object.entries(p.models)) {
            if (mId === modelID || mInfo.id === modelID) {
              const rawCtx = mInfo.limit?.context;
              if (rawCtx && typeof rawCtx === "number") {
                contextWindowCache.set(cacheKey, rawCtx);
                return rawCtx;
              }
            }
          }
        }
      }
      // Pass 2: provider ID mismatch — search all providers by model ID.
      // Covers cases where the routing provider (e.g. openrouter) differs from providerID.
      for (const p of provData.all) {
        for (const [mId, mInfo] of Object.entries(p.models)) {
          if (mId === modelID || mInfo.id === modelID) {
            const rawCtx = mInfo.limit?.context;
            if (rawCtx && typeof rawCtx === "number") {
              contextWindowCache.set(cacheKey, rawCtx);
              return rawCtx;
            }
          }
        }
      }
    }
  } catch {
    // Silently swallow errors
  }

  // Fallback to model ID map, then hard default
  const fallback = MODEL_CONTEXT_FALLBACK[modelID] ?? 200_000;
  contextWindowCache.set(cacheKey, fallback);
  return fallback;
}

/**
 * Cache for tool_call lookups: ${providerID}/${modelID} → boolean | undefined.
 * `undefined` cached entries mean "looked up, not discoverable" — we don't refetch.
 */
const toolCallCache = new Map<string, boolean | undefined>();

/**
 * Discover whether a model supports the Anthropic-style tool-use protocol.
 * Mirrors `getContextWindow`: two-pass provider/model match against
 * `backend.listProviders()`, swallows errors, never throws.
 * Returns `undefined` when the field is missing or the lookup fails — callers
 * should treat undefined as "don't warn" (uncertain, not negative).
 */
export async function getToolCallSupport(
  backend: Backend,
  providerID: string,
  modelID: string,
): Promise<boolean | undefined> {
  const cacheKey = `${providerID}/${modelID}`;
  if (toolCallCache.has(cacheKey)) {
    return toolCallCache.get(cacheKey);
  }

  try {
    const resp = await backend.listProviders();
    const provData = resp.data;
    if (provData) {
      for (const p of provData.all) {
        if (p.id === providerID) {
          for (const [mId, mInfo] of Object.entries(p.models)) {
            if (mId === modelID || mInfo.id === modelID) {
              const tc = (mInfo as { tool_call?: boolean }).tool_call;
              if (typeof tc === "boolean") {
                toolCallCache.set(cacheKey, tc);
                return tc;
              }
            }
          }
        }
      }
      for (const p of provData.all) {
        for (const [mId, mInfo] of Object.entries(p.models)) {
          if (mId === modelID || mInfo.id === modelID) {
            const tc = (mInfo as { tool_call?: boolean }).tool_call;
            if (typeof tc === "boolean") {
              toolCallCache.set(cacheKey, tc);
              return tc;
            }
          }
        }
      }
    }
  } catch {
    // Silently swallow errors
  }

  toolCallCache.set(cacheKey, undefined);
  return undefined;
}

/**
 * The model a prompt is sent with: the active model when one is set, otherwise the server default.
 * The startup seed can miss the default (OpenCode 2.6.4 answers a cold-start `model.default()` with
 * null), so the send path asks once more here. Null when the server has no default; the send then
 * goes out without a model, as before.
 */
export async function resolveSendModel(
  activeModel: { providerID: string; modelID: string } | null,
  backend: Backend,
): Promise<{ providerID: string; modelID: string } | null> {
  return activeModel ?? (await getDefaultModel(backend));
}

/**
 * Stage 15.9: the model a prompt or command is actually sent with, after the availability check.
 * An active model that is not in a connected provider is replaced by the server default (the
 * `unavailable` flag lets the caller print the fallback notice). With no active model, the server
 * default is used, as in `resolveSendModel`. Before this, the send paths set the fallback as the
 * active model but still sent the stale, unavailable one, which the server then rejected.
 */
export async function pickSendModel(
  activeModel: { providerID: string; modelID: string } | null,
  backend: Backend,
): Promise<{ model: { providerID: string; modelID: string } | null; unavailable: boolean }> {
  if (activeModel) {
    const valid = await validateModel(backend, activeModel.providerID, activeModel.modelID);
    if (valid) return { model: activeModel, unavailable: false };
    return { model: await getDefaultModel(backend), unavailable: true };
  }
  return { model: await getDefaultModel(backend), unavailable: false };
}

/**
 * Get the default model from the OC server config.
 * Calls backend.getDefaultModelConfig(), reads config.model (e.g. "sohoai/glm-5.1"),
 * and splits on the first "/" to extract providerID/modelID.
 * Returns { providerID, modelID } | null. Swallows errors silently.
 * If config.model has no "/" or is not set, returns null.
 */
export async function getDefaultModel(backend: Backend): Promise<{ providerID: string; modelID: string } | null> {
  try {
    const resp = await backend.getDefaultModelConfig();
    const cfg = resp.data;
    if (!cfg?.model) return null;

    const model = cfg.model;
    const slashIdx = model.indexOf("/");
    if (slashIdx < 0) {
      // No "/" — return null; this will fall back to session.model or last-resort ternary
      return null;
    }

    const providerID = model.substring(0, slashIdx);
    const modelID = model.substring(slashIdx + 1);
    return { providerID, modelID };
  } catch {
    // Silently swallow errors
    return null;
  }
}

/**
 * Pretty-print a model ID.
 * "claude-sonnet-4-6" → "Sonnet 4.6"
 * Unknown IDs returned as-is.
 */
export function prettyModelName(modelID: string): string {
  const mapping: Record<string, string> = {
    "claude-sonnet-4-6": "Sonnet 4.6",
    "claude-sonnet-4-5": "Sonnet 4.5",
    "claude-haiku-4-5": "Haiku 4.5",
    "claude-opus-4-7": "Opus 4.7",
    "claude-sonnet-4-6-20250514": "Sonnet 4.6",
    "claude-sonnet-4-5-20241022": "Sonnet 4.5",
    "claude-haiku-4-5-20241001": "Haiku 4.5",
    "claude-opus-4-7-20250219": "Opus 4.7",
    "claude-fable-5": "Fable 5",
  };
  return mapping[modelID] ?? modelID;
}

/**
 * Format a context window as a labeled string.
 * "1M context", "200K context", etc.
 */
export function contextLabel(contextWindow: number): string {
  return `${formatTokens(contextWindow)} context`;
}

/**
 * Validate that a model exists in connected providers.
 * Calls backend.listProviders() and checks if the provider+model is present
 * in the connected providers list.
 * Returns the model info if found, or null if not connected.
 *
 * This is used as defense-in-depth to prevent stale/foreign models (e.g. from a
 * mobile app in a shared session) from being sent to the server.
 */
export async function validateModel(
  backend: Backend,
  providerID: string,
  modelID: string,
): Promise<{ providerID: string; modelID: string } | null> {
  try {
    const resp = await backend.listProviders();
    const provData = resp.data;
    if (!provData) return null;

    // Check connected providers — iterate all providers and filter by connected IDs
    for (const p of provData.all) {
      if (!provData.connected.includes(p.id)) continue;
      // Find the model in this provider
      for (const [mId, mInfo] of Object.entries(p.models)) {
        if (mId === modelID || mInfo.id === modelID) {
          return { providerID: p.id, modelID: mId };
        }
      }
    }
  } catch {
    // Silently swallow errors
  }
  return null;
}

/**
 * The one-line notice printed when an orchestra run ends (v2: the harness session's final
 * `metadata.orchestra` write). Example: `orchestra brain run ended: pass · 2 parser warnings
 * (snapshot_missing, cost_source_none)`. At most three distinct warning codes are listed.
 */
export function formatRunEnded(ended: OrchestraRunEnded): string {
  let line = `orchestra ${ended.mode} run ended`;
  if (ended.outcome) line += `: ${ended.outcome}`;
  const n = ended.parserWarnings.length;
  if (n > 0) {
    const codes = [...new Set(ended.parserWarnings.map(w => w.code))];
    const shown = codes.slice(0, 3).join(", ") + (codes.length > 3 ? ", …" : "");
    line += ` · ${n} parser warning${n === 1 ? "" : "s"} (${shown})`;
  }
  return line;
}
