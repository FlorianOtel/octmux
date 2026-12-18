/**
 * v2: the orchestra badge state read over the API, from the harness session's metadata.
 *
 * octmux is an OpenCode client and does not read OpenCode server files. oconona (the server-side
 * /brain and /duo setup) publishes its run state on the OpenCode session that runs the pipeline,
 * in that session's metadata. octmux reads it back with `GET /api/session/{id}`.
 *
 * Contract (oconona writes, octmux reads). Key `orchestra` in the session's `metadata`:
 *
 *   { "orchestra": {
 *     "version": 1,
 *     "mode": "brain" | "duo",
 *     "title": "<badge title, e.g. orchestra full - <task>>",
 *     "active": true | false,               // false once the run has ended
 *     "updatedAt": <epoch ms of this write>,
 *     "parserWarnings": [{ "code": "...", "message": "..." }],   // optional
 *     "outcome": "pass" | "fix-loop" | "block" | "abandoned",     // optional, on the final write
 *     "startedAt": <epoch ms of the run start>,                  // optional (Stage 15.15)
 *     "workers": [ WorkerInfo, ... ]                              // optional (Stage 15.15), see parseWorker
 *   } }
 *
 * - Transport is oconona's choice: `PATCH /api/session/{id}` over HTTP, or `ctx.session.update` inside
 *   the server from an OpenCode plugin. Both replace the session's whole `metadata` object; neither
 *   merges keys (PATCH verified live on OpenCode 2.0.28). The writer must read the current metadata
 *   and write it back with `orchestra` set, so other keys survive.
 * - The session is the harness session: the top-level session in which /brain or /duo was typed,
 *   which is the session octmux shows. A child session is created with a copy of its parent's
 *   metadata, so subagent sessions carry a stale `active: true`; octmux never reads the badge from a
 *   session with a `parentID` (`V2Backend.getOrchestraState`).
 * - octmux shows the badge while `active` is true. The final `active: false` write ends the badge, and
 *   its `outcome` and `parserWarnings` feed a one-line end-of-run notice (parser warnings are produced at
 *   cleanup, so they mostly arrive only in that final write).
 * - octmux ignores an entry whose `updatedAt` is more than 24 h old (stale-after-crash guard), an
 *   entry whose `active` is not a boolean, and an entry whose `mode` or `title` is malformed. Unknown
 *   fields and newer `version` values are tolerated.
 */

import type { OrchestraState, WorkerInfo } from "./types.ts";

/** The metadata key oconona writes. */
export const ORCHESTRA_METADATA_KEY = "orchestra";

/** An entry older than this is ignored, as v1 ignores a sidecar directory older than 24 h. */
export const ORCHESTRA_STALE_MS = 24 * 3600 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses the `orchestra` entry of a session's metadata into the run state, or `null` when no
 * well-formed, fresh entry is present. An inactive entry is returned with `active: false`.
 *
 * @param metadata The session's `metadata` object (`SessionInfo.metadata`), if any.
 * @param model    The model bound to the session, for the parent row label.
 * @param now      Current time in epoch ms (injectable for tests).
 */
export function parseOrchestraMetadata(
  metadata: unknown,
  model: { providerID: string; id: string } | undefined,
  now: number = Date.now(),
): OrchestraState | null {
  if (!isRecord(metadata)) return null;
  const entry = metadata[ORCHESTRA_METADATA_KEY];
  if (!isRecord(entry)) return null;
  if (typeof entry.active !== "boolean") return null;
  if (entry.mode !== "brain" && entry.mode !== "duo") return null;
  if (typeof entry.title !== "string") return null;
  if (typeof entry.updatedAt === "number" && now - entry.updatedAt > ORCHESTRA_STALE_MS) return null;

  const parserWarnings = Array.isArray(entry.parserWarnings)
    ? entry.parserWarnings
        .filter(isRecord)
        .filter((w) => typeof w.code === "string" && typeof w.message === "string")
        .map((w) => ({ code: w.code as string, message: w.message as string }))
    : [];
  const fallbackTitle = entry.mode === "duo" ? "orchestra light - duo" : "orchestra full - brain";
  const workers = Array.isArray(entry.workers)
    ? entry.workers.map(parseWorker).filter((w): w is WorkerInfo => w !== null)
    : undefined;

  return {
    active: entry.active,
    mode: entry.mode,
    title: (entry.title.trim() || fallbackTitle).slice(0, 48),
    parserWarnings,
    ...(model ? { model } : {}),
    ...(typeof entry.outcome === "string" && entry.outcome !== "" ? { outcome: entry.outcome } : {}),
    ...(isFiniteNumber(entry.startedAt) ? { startedAt: entry.startedAt } : {}),
    ...(workers !== undefined ? { workers } : {}),
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A count or amount: a finite number of 0 or more, otherwise 0. */
function nonNegative(value: unknown): number {
  return isFiniteNumber(value) && value >= 0 ? value : 0;
}

const WORKER_STATES: ReadonlyArray<WorkerInfo["state"]> = ["running", "completed", "failed"];

/**
 * Parses one entry of `metadata.orchestra.workers`, or `null` when the entry is malformed. An entry is malformed
 * when it is not an object, or when its `sessionID` is not a non-empty string, its `state` is not one of
 * running/completed/failed, or its `startedAt` is not a finite number. Such an entry is dropped, and the rest of
 * the list is kept. Every other field is defaulted rather than rejected: a missing `agent` reads as "", a missing
 * or malformed token or cost count as 0, a missing `model` as null, and `endedAt` as null.
 * `tokens.total` falls back to the sum of the four parts when absent.
 */
function parseWorker(value: unknown): WorkerInfo | null {
  if (!isRecord(value)) return null;
  const sessionID = value.sessionID;
  if (typeof sessionID !== "string" || sessionID === "") return null;
  const state = value.state;
  if (!WORKER_STATES.includes(state as WorkerInfo["state"])) return null;
  if (!isFiniteNumber(value.startedAt)) return null;

  const t = isRecord(value.tokens) ? value.tokens : {};
  const input = nonNegative(t.input);
  const output = nonNegative(t.output);
  const cacheRead = nonNegative(t.cacheRead);
  const cacheWrite = nonNegative(t.cacheWrite);
  const total = isFiniteNumber(t.total) && t.total >= 0 ? t.total : input + output + cacheRead + cacheWrite;

  const model =
    isRecord(value.model) && typeof value.model.providerID === "string" && typeof value.model.id === "string"
      ? { providerID: value.model.providerID, id: value.model.id }
      : null;
  const activity = typeof value.activity === "string" && value.activity.trim() !== "" ? value.activity.trim() : undefined;
  const context = isRecord(value.context) && isFiniteNumber(value.context.used) && value.context.used >= 0
    ? { used: value.context.used }
    : undefined;

  return {
    sessionID,
    parentID: typeof value.parentID === "string" ? value.parentID : "",
    agent: typeof value.agent === "string" ? value.agent : "",
    model,
    tokens: { input, output, cacheRead, cacheWrite, total },
    cost: nonNegative(value.cost),
    startedAt: value.startedAt,
    endedAt: isFiniteNumber(value.endedAt) ? value.endedAt : null,
    state: state as WorkerInfo["state"],
    ...(activity !== undefined ? { activity } : {}),
    ...(context !== undefined ? { context } : {}),
  };
}
