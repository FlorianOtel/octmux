// Stage 15.13: `/send` — deliver a prompt to another OpenCode session on the same server.
//
// The OpenCode 2.6.4 server's `session.prompt` posts a user message into any session and starts a turn
// there (the same call an agent reaches as `opencode.session.prompt` inside `execute`). octmux tags the
// message with `metadata.sessionOrigin.sessionID` (the sending session), as the server does for
// agent-sent prompts, so the receiver can tell who sent it. The model does not see metadata.
//
// Usage: /send [--queue] <session> <text>
//   <session>  a full session id, a unique id prefix (at least 4 characters after "ses_"), or a session
//              title (case-insensitive, exact). Titles with spaces go in double quotes.
//   --queue    deliver after the target finishes its current work (delivery "queue"); the default is
//              the server's "steer" (before the target's next model call, even mid-work).

export type SendParse =
  | { handled: false }
  | { handled: true; error: string }
  | { handled: true; target: string; text: string; queue: boolean };

export const SEND_USAGE = "usage: /send [--queue] <session id | id prefix | \"title\"> <text>";

export function parseSendCommand(input: string): SendParse {
  const trimmed = input.trim();
  const m = trimmed.match(/^\/send(?:\s+([\s\S]*))?$/);
  if (!m) return { handled: false };
  let rest = (m[1] ?? "").trim();
  let queue = false;
  if (/^--queue(\s|$)/.test(rest)) {
    queue = true;
    rest = rest.slice("--queue".length).trim();
  }
  let target: string;
  if (rest.startsWith('"')) {
    const end = rest.indexOf('"', 1);
    if (end < 0) return { handled: true, error: SEND_USAGE };
    target = rest.slice(1, end);
    rest = rest.slice(end + 1).trim();
  } else {
    const sp = rest.search(/\s/);
    if (sp < 0) return { handled: true, error: SEND_USAGE };
    target = rest.slice(0, sp);
    rest = rest.slice(sp).trim();
  }
  if (target === "" || rest === "") return { handled: true, error: SEND_USAGE };
  return { handled: true, target, text: rest, queue };
}

export type SendCandidate = { id: string; title: string };

/**
 * Picks the target session among `sessions` (the ones the server lists for this directory):
 * exact id, then a unique id prefix, then a unique case-insensitive exact title. The current session
 * is never a valid target.
 */
export function resolveSendTarget(
  target: string,
  sessions: SendCandidate[],
  currentID: string,
): { ok: true; session: SendCandidate } | { ok: false; error: string } {
  const others = sessions.filter((s) => s.id !== currentID);
  if (target === currentID) return { ok: false, error: "cannot /send to the current session" };
  const exact = others.find((s) => s.id === target);
  if (exact) return { ok: true, session: exact };
  const minPrefix = target.startsWith("ses_") ? 8 : 4;
  if (target.length >= minPrefix) {
    const byPrefix = others.filter((s) => s.id.startsWith(target) || s.id.startsWith("ses_" + target));
    if (byPrefix.length === 1) return { ok: true, session: byPrefix[0]! };
    if (byPrefix.length > 1) {
      return { ok: false, error: `ambiguous session "${target}": ${byPrefix.map((s) => s.id.slice(0, 12)).join(", ")}` };
    }
  }
  const lower = target.toLowerCase();
  const byTitle = others.filter((s) => s.title.toLowerCase() === lower);
  if (byTitle.length === 1) return { ok: true, session: byTitle[0]! };
  if (byTitle.length > 1) {
    return { ok: false, error: `ambiguous title "${target}": ${byTitle.map((s) => s.id.slice(0, 12)).join(", ")}` };
  }
  return { ok: false, error: `no session matches "${target}" (use /sessions to list them)` };
}
