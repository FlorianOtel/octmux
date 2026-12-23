/**
 * Plain subagent rows (Stage 15.11): one row per running subagent child, shown under the status line whether or not
 * the session has an orchestra badge. The orchestra badge's rows come from `metadata.orchestra.workers` (`OrchestraWatcher`,
 * `badge.workers`, Stage 15.15), and are shown only for an orchestra run. This module does not depend on the watcher.
 *
 * Pure functions. Each returns the same array reference when nothing changes, so a React state setter bails out.
 */

export type PlainSubagentRow = {
  sessionID: string;
  agent: string;
  model: string;
  description?: string;
  lastActivityAt: number;
};

/**
 * Adds a row for a running child, or refreshes the agent and description of the row already listed (Stage 15.12). The
 * job frame repeats while the child runs, so a repeat keeps the row's place and activity time. Returns the same array
 * when the listed row already has these values.
 */
export function upsertPlainRow(rows: PlainSubagentRow[], row: PlainSubagentRow): PlainSubagentRow[] {
  const existing = rows.find((r) => r.sessionID === row.sessionID);
  if (existing === undefined) return [...rows, row];
  if (existing.agent === row.agent && existing.description === row.description) return rows;
  return rows.map((r) =>
    r.sessionID === row.sessionID ? { ...r, agent: row.agent, description: row.description } : r,
  );
}

/** Removes the row of an ended child. Returns the same array when no row matches. */
export function removePlainRow(rows: PlainSubagentRow[], sessionID: string): PlainSubagentRow[] {
  if (!rows.some((r) => r.sessionID === sessionID)) return rows;
  return rows.filter((r) => r.sessionID !== sessionID);
}

/** Bumps the activity time of one child's row. Returns the same array when no row matches. */
export function touchPlainRow(rows: PlainSubagentRow[], sessionID: string, ts: number): PlainSubagentRow[] {
  if (!rows.some((r) => r.sessionID === sessionID)) return rows;
  return rows.map((r) => (r.sessionID === sessionID ? { ...r, lastActivityAt: ts } : r));
}

/**
 * Records the start time of a child's oldest tool call still in flight (Stage 15.15.1). The map is shared by plain and
 * orchestra rows, keyed by child session id. An `undefined` start removes the entry. Returns the same map when nothing
 * changes.
 */
export function setToolStarted(
  map: Record<string, number>,
  sessionID: string,
  startedAt: number | undefined,
): Record<string, number> {
  if (startedAt === undefined) return clearToolStarted(map, sessionID);
  if (map[sessionID] === startedAt) return map;
  return { ...map, [sessionID]: startedAt };
}

/** Removes a child's tool-in-flight entry. Returns the same map when the child has no entry. */
export function clearToolStarted(map: Record<string, number>, sessionID: string): Record<string, number> {
  if (!(sessionID in map)) return map;
  // Copy, then delete the key, so the original map is left as it was.
  const next = { ...map };
  delete next[sessionID];
  return next;
}
