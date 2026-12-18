/**
 * Transcript lines for the v2 items that have no visible form before Stage 15.11 (see `translateHistoryV2`):
 *
 * - a `synthetic` message whose `metadata.source` is `"subagent"`: a subagent's result, shown as one compact line;
 * - a `location-switched` message (live: `session.moved`): the session's directory changed, shown as a system line.
 *
 * Pure. The live translator (`src/backend/v2-events.ts`) and the resync translator (`src/backend/v2-queries.ts`)
 * both call these, so the two paths print the same text.
 */

/** The `metadata.source` value that marks a subagent's result among synthetic messages. */
export const SUBAGENT_SOURCE = "subagent";

// The first line of a subagent's text is cut to this many characters, so the transcript line stays compact.
const FIRST_LINE_MAX = 120;
// A child session id is shown with this many leading characters, as app.tsx does for the stall message.
const CHILD_ID_SHOWN = 12;

/** True when a synthetic message's metadata marks it as a subagent's result. */
export function isSubagentSynthetic(metadata: Record<string, unknown> | undefined): boolean {
  return metadata?.source === SUBAGENT_SOURCE;
}

/**
 * The first line of a subagent's text that carries content. The `<subagent …>` wrapper lines are skipped, since the
 * tool result wraps the child's text in them (capture §4.9). Empty when the text has no such line.
 */
export function firstContentLine(text: string): string {
  const line = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "" && !/^<\/?subagent\b/.test(l)) ?? "";
  return line.length > FIRST_LINE_MAX ? line.slice(0, FIRST_LINE_MAX) + "…" : line;
}

/** A `<background-result …>` wrapper, parsed (Stage 15.12). `body` is the text between the wrapper's tags. */
export type BackgroundResult = { description?: string; state?: string; body: string };

/**
 * Reads the `<background-result kind="subagent" sessionID="…" state="…" description="…">` wrapper that a background
 * subagent's result carries in its inbox item (Stage 15.12). Returns `undefined` when the text has no such wrapper.
 * Attribute values are read as written, up to the closing quote.
 *
 * @param text The inbox item's `payload.text`, or a synthetic message's text.
 */
export function parseBackgroundResult(text: string): BackgroundResult | undefined {
  const open = /<background-result\b([^>]*)>/.exec(text);
  if (open === null) return undefined;
  const rest = text.slice(open.index + open[0].length);
  const close = rest.indexOf("</background-result>");
  return {
    description: attributeValue(open[1], "description"),
    state: attributeValue(open[1], "state"),
    body: close === -1 ? rest : rest.slice(0, close),
  };
}

/** The value of one `name="…"` attribute in a tag's attribute text, or `undefined` when it is absent. */
function attributeValue(attributes: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(attributes);
  return match === null ? undefined : match[1];
}

/**
 * The line of a background result (Stage 15.12): `▷ subagent <agent> <state> — <description>: <first line>`. The
 * state is read from the metadata first, then from the wrapper. Parts that are absent are left out, and the whole
 * line is cut at `FIRST_LINE_MAX` characters plus an ellipsis.
 */
function backgroundResultLine(metadata: Record<string, unknown> | undefined, background: BackgroundResult): string {
  const state = stringField(metadata, "state") ?? stringField(metadata, "status") ?? background.state;
  const head = ["▷ subagent", stringField(metadata, "agent"), state]
    .filter((part): part is string => part !== undefined && part !== "")
    .join(" ");
  const description = background.description ?? "";
  const first = firstContentLine(background.body);
  let line = description === "" ? head : `${head} — ${description}`;
  if (first !== "") line += `: ${first}`;
  return line.length > FIRST_LINE_MAX ? line.slice(0, FIRST_LINE_MAX) + "…" : line;
}

/**
 * One transcript line for a subagent's synthetic message: `▷ subagent <agent> <child id> <state>: <first line>`.
 * Parts the metadata does not carry are left out. `metadata.state` is read first, then `metadata.status`.
 *
 * @param metadata The message's metadata (`source` is `"subagent"`).
 * @param text     The message's text.
 */
export function subagentMessageLine(metadata: Record<string, unknown> | undefined, text: string): string {
  const background = parseBackgroundResult(text);
  if (background !== undefined) return backgroundResultLine(metadata, background);
  const agent = stringField(metadata, "agent");
  const childID = stringField(metadata, "sessionID");
  const state = stringField(metadata, "state") ?? stringField(metadata, "status");
  const head = [
    "▷ subagent",
    agent,
    childID === undefined ? undefined : childID.length > CHILD_ID_SHOWN ? childID.slice(0, CHILD_ID_SHOWN) + "…" : childID,
    state,
  ].filter((part): part is string => part !== undefined && part !== "");
  const first = firstContentLine(text);
  return first === "" ? head.join(" ") : `${head.join(" ")}: ${first}`;
}

/**
 * One system line for a location switch: `▷ location switched to <dir>`, or `▷ location switched: <prev> → <dir>`
 * when the previous directory is known. A missing new directory reads `(unknown)`.
 *
 * @param directory The directory the session moved to.
 * @param previous  The directory it moved from, when known.
 */
export function locationSwitchedLine(directory: string | undefined, previous?: string): string {
  const to = directory ?? "(unknown)";
  return previous === undefined ? `▷ location switched to ${to}` : `▷ location switched: ${previous} → ${to}`;
}

function stringField(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}
