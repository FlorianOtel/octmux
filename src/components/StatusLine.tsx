import { Text, Box } from "ink";
import { formatTokens, contextLabel, formatOrchestraRowDetail, type OrchestraRowFields } from "../utils/formatters.ts";
import type { OrchestraBadge } from "../orchestra-watch.ts";
import type { RagnartBadge } from "../ragnart-watch.ts";
import type { PlainSubagentRow } from "../subagent-rows.ts";

const SPINNER_GLYPHS = ['◐', '◓', '◑', '◒'] as const;
const ACTIVITY_FREEZE_MS = 120_000;
const ACTIVE_GREEN = '#1dde00';

/**
 * Helper: determine if lastActivityAt is within the active window.
 * Defaults to active (true) if lastActivityAt is undefined (backward compat).
 */
function isRecentlyActive(lastActivityAt: number | undefined): boolean {
  return lastActivityAt === undefined ? true : (Date.now() - lastActivityAt) <= ACTIVITY_FREEZE_MS;
}

export type StatusLineProps = {
  modelLabel: string;           // already prettified — "Sonnet 4.6 (1M context)"
  tokenUsage: { used: number; contextWindow: number } | null;
  projectName: string;
  gitBranch: string;            // "" if not in git repo
  isCompacting?: boolean;
  runningCost: number;
  orchestraBadge?: OrchestraBadge;
  /** Plain subagent rows (Stage 15.11). Shown only when there is no orchestra badge. */
  plainSubagents?: PlainSubagentRow[];
  ragnartBadge?: RagnartBadge;
  sseHealth?: "ok" | "reconnecting" | "silent";
  spinnerFrame: number;
};

/**
 * One subagent row: spinner, agent, model, and the description cut to 30 characters. Shared by the orchestra rows and
 * the plain rows, so both look the same.
 */
function subagentRow(
  subagent: { sessionID: string; agent: string; model: string; description?: string; lastActivityAt?: number },
  spinnerFrame: number,
) {
  const agentIsActive = isRecentlyActive(subagent.lastActivityAt);
  const spinnerGlyph = SPINNER_GLYPHS[agentIsActive ? spinnerFrame % 4 : 0];
  const descText = subagent.description
    ? (subagent.description.length > 30 ? subagent.description.slice(0, 30) + "…" : subagent.description)
    : "";

  return (
    <Text key={subagent.sessionID}>
      <Text color={ACTIVE_GREEN}>{spinnerGlyph} </Text>
      <Text color="#d3869b">{subagent.agent}</Text>
      {subagent.model ? <Text dimColor> [{subagent.model}]</Text> : null}
      {descText ? <Text color="#d3869b">{" " + descText}</Text> : null}
    </Text>
  );
}

/** Most orchestra rows drawn under the status line (the main row counts as one). The rest show as "+N more". */
const ORCHESTRA_ROW_CAP = 5;

/**
 * One orchestra row (Stage 15.15, B3): spinner, role padded to 16, then the dim detail text
 * `<provider/model> · <activity> · ctx … · <elapsed> · <tokens> tok` (see `formatOrchestraRowDetail`).
 */
function orchestraRow(key: string, role: string, spinnerActive: boolean, spinnerFrame: number, fields: OrchestraRowFields, now: number) {
  const spinnerGlyph = SPINNER_GLYPHS[spinnerActive ? spinnerFrame % 4 : 0];
  return (
    <Text key={key}>
      <Text color={ACTIVE_GREEN}>{spinnerGlyph} </Text>
      <Text color="#d3869b">{role.padEnd(16) + " "}</Text>
      <Text dimColor>{formatOrchestraRowDetail(fields, now)}</Text>
    </Text>
  );
}

/**
 * The orchestra rows of a badge, in order: the main row (role "main", the harness session), then the running workers.
 * The main row's context figures come from the status line's token usage. Each worker's context comes from its own
 * figures (`used`, `limit`), and its cost is never shown.
 */
function buildOrchestraRows(
  badge: NonNullable<OrchestraBadge>,
  tokenUsage: { used: number; contextWindow: number } | null,
  spinnerFrame: number,
  now: number,
) {
  const mainRow = orchestraRow("main", "main", isRecentlyActive(badge.lastActivityAt), spinnerFrame, {
    model: badge.model ?? null,
    activity: badge.main.activity,
    used: tokenUsage?.used,
    limit: tokenUsage?.contextWindow,
    startedAt: badge.main.startedAt,
    tokens: badge.main.tokens,
  }, now);
  const workerRows = badge.workers.map((worker) =>
    orchestraRow(worker.sessionID, worker.role, isRecentlyActive(worker.lastActivityAt), spinnerFrame, {
      model: worker.model,
      activity: worker.activity,
      used: worker.used,
      limit: worker.limit,
      startedAt: worker.startedAt,
      tokens: worker.tokens,
    }, now),
  );
  return [mainRow, ...workerRows];
}

/**
 * Orchestra-style status bar showing model, context bar, cost placeholder, project, and git branch.
 * Single <Text> line to maintain fixed height.
 */
export function StatusLine({
  modelLabel,
  tokenUsage,
  projectName,
  gitBranch,
  isCompacting,
  runningCost,
  orchestraBadge,
  plainSubagents = [],
  ragnartBadge,
  sseHealth,
  spinnerFrame,
}: StatusLineProps) {
  // Compute bar fill
  let filledCount = 0;
  let percentage = 0;
  let usedStr = "0K";
  let ctxStr: string;

  if (tokenUsage === null) {
    // No data yet; show empty bar
    filledCount = 0;
    percentage = 0;
    usedStr = "0K";
    ctxStr = "?";
  } else {
    const { used, contextWindow } = tokenUsage;
    percentage = Math.round((used / contextWindow) * 100);
    filledCount = Math.max(0, Math.min(20, Math.round((used / contextWindow) * 20)));
    usedStr = formatTokens(used);
    ctxStr = formatTokens(contextWindow);
  }

  // Build bar: 20 cells total
  let barColor: string | undefined;
  if (percentage >= 80) {
    barColor = "#cc241d"; // gruvbox red
  } else if (percentage >= 50) {
    barColor = "#d79921"; // gruvbox yellow
  } else if (percentage > 0) {
    barColor = "#98971a"; // gruvbox green
  }
  // else: no color at 0% (default dim)

  const bar = "▓".repeat(filledCount) + "░".repeat(20 - filledCount);

  // Build git branch suffix
  const gitSuffix = gitBranch ? ` | ⎇ ${gitBranch}` : "";

  // SSE health badge
  let sseHealthBadge: JSX.Element | null = null;
  if (sseHealth === "ok") {
    sseHealthBadge = <Text dimColor> | SSE ok</Text>;
  } else if (sseHealth === "reconnecting") {
    sseHealthBadge = <Text color="yellow"> | SSE reconnect…</Text>;
  } else if (sseHealth === "silent") {
    sseHealthBadge = <Text color="yellow"> | SSE silent</Text>;
  }

  const orchestraRowList = orchestraBadge ? buildOrchestraRows(orchestraBadge, tokenUsage, spinnerFrame, Date.now()) : [];

  // Full status line with downward-stacked orchestra rows
return (
     <Box flexDirection="column">
       {/* Main status row */}
       <Text>
         {`✦ ${modelLabel} | `}
         {`ctx `}
         <Text color={barColor}>{bar}</Text>
         {` ${percentage}% ${usedStr}/${ctxStr}`}
         {` | Σ$${runningCost.toFixed(2)} | ◆ ${projectName}${gitSuffix}`}
        {orchestraBadge && (
          <Text color="#d3869b">
            {` | ♪ ${orchestraBadge.title}`}
            {(orchestraBadge.parserWarnings?.length ?? 0) > 0 ? " !" : ""}
          </Text>
        )}
        {sseHealthBadge}
        {isCompacting && <Text color="yellow"> · compacting…</Text>}
      </Text>

      {/* Orchestra rows (Stage 15.15): the main row, then the running workers. Capped at five, then "+N more". */}
      {orchestraRowList.slice(0, ORCHESTRA_ROW_CAP)}
      {orchestraRowList.length > ORCHESTRA_ROW_CAP && (
        <Text color="#d3869b" dimColor>{`+${orchestraRowList.length - ORCHESTRA_ROW_CAP} more`}</Text>
      )}

      {/* Plain subagent rows (Stage 15.11): no orchestra badge, so the same rows without the mode row */}
      {!orchestraBadge && plainSubagents.slice(0, 5).map((subagent) => subagentRow(subagent, spinnerFrame))}
      {!orchestraBadge && plainSubagents.length > 5 && (
        <Text color="#d3869b" dimColor>{`+${plainSubagents.length - 5} more`}</Text>
      )}

      {/* RAGNART rows: one plain row per renderer line, below the orchestra rows */}
      {ragnartBadge?.lines.map((line, i) => (
        <Text key={`ragnart-${i}`}>{line}</Text>
      ))}
    </Box>
  );
}
