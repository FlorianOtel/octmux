/**
 * Plain subagent rows (Stage 15.11): one row per running subagent child, shown under the status line whether or not
 * the session has an orchestra badge. The orchestra badge keeps its own list (`OrchestraWatcher`, `badge.subagents`),
 * which is shown only for an orchestra run. These rows are fed by the same `subagent-*` events from the translator.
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

/** Adds a row for a newly detected child. A child already listed is kept as it is. */
export function addPlainRow(rows: PlainSubagentRow[], row: PlainSubagentRow): PlainSubagentRow[] {
  if (rows.some((r) => r.sessionID === row.sessionID)) return rows;
  return [...rows, row];
}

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
