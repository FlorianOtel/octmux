/**
 * v2 running cost: the session's own cost plus the cost of every descendant session (Stage 15.15, B5).
 *
 * The server keeps a `cost` on every session record, and that is the figure the Σ$ status-line value must match.
 * The walk is parentID-based, like the server's own tree: it lists the direct children of a session with the
 * `parentID` filter, then the children of each child, down to `COST_MAX_DEPTH` generations. A descendant is
 * counted wherever it lives, so a worker moved to another directory (for example a worktree) still counts.
 * Background workers are descendants like any other child, so they are counted even when no tool-call row
 * ever showed them.
 *
 * Calls: one `parentID` listing per session in the tree and one read of the root, each reused for
 * `COST_LIST_TTL_MS`. A refresh inside that window makes no server call.
 *
 * Failure rule: when a listing (or the root read) fails, the last total read for the session is returned, so the
 * figure stays put instead of dropping to a partial sum. With no earlier total, the result is `undefined` and the
 * caller falls back to its own estimate.
 */

/** One session as the walk reads it: its id, its parent, and its cost in USD. */
export type CostNode = { id: string; parentID?: string; cost: number };

/** How long one listing or root read is reused. Several refreshes in a few seconds share one call. */
export const COST_LIST_TTL_MS = 3_000;

/**
 * How many generations below the session the walk counts (children are generation 1). Each generation costs one
 * listing per session in it, so the bound also caps the calls per window.
 */
export const COST_MAX_DEPTH = 6;

/** A non-finite or negative cost counts as 0, as `addAssistantCostV2` skips it. */
function costOf(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

type Timed<T> = { at: number; value: T };

export class RunningCostWalk {
  private readonly childLists = new Map<string, Timed<CostNode[]>>();
  private readonly roots = new Map<string, Timed<CostNode>>();
  private readonly lastGood = new Map<string, number>();

  /**
   * @param listChildren Lists the direct children of a session by `parentID`, in any directory
   *                     (`undefined` on an error status or a thrown error).
   * @param getSession   Reads one session by id (`undefined` on an error status).
   * @param now          Current time in ms (injectable for tests).
   */
  constructor(
    private readonly listChildren: (parentID: string) => Promise<CostNode[] | undefined>,
    private readonly getSession: (sessionID: string) => Promise<CostNode | undefined>,
    private readonly now: () => number = Date.now,
  ) {}

  /** The total cost of `sessionID` and all its descendants, or the last total read for it when this read fails. */
  async total(sessionID: string): Promise<number | undefined> {
    try {
      const root = await this.rootOf(sessionID);
      if (root === undefined) return this.lastGood.get(sessionID);

      let sum = costOf(root.cost);
      // The visited set guards against a cycle in corrupt parent links: each session is counted once.
      const visited = new Set<string>([sessionID]);
      let generation = [sessionID];
      for (let depth = 0; depth < COST_MAX_DEPTH && generation.length > 0; depth += 1) {
        const listings = await Promise.all(generation.map((id) => this.childrenOf(id)));
        const next: string[] = [];
        for (const children of listings) {
          if (children === undefined) return this.lastGood.get(sessionID);
          for (const child of children) {
            if (visited.has(child.id)) continue;
            visited.add(child.id);
            sum += costOf(child.cost);
            next.push(child.id);
          }
        }
        generation = next;
      }

      this.lastGood.set(sessionID, sum);
      return sum;
    } catch {
      return this.lastGood.get(sessionID);
    }
  }

  /** The direct children of `parentID`, reused within COST_LIST_TTL_MS. A failed read is not cached. */
  private async childrenOf(parentID: string): Promise<CostNode[] | undefined> {
    const at = this.now();
    const cached = this.childLists.get(parentID);
    if (cached !== undefined && at - cached.at < COST_LIST_TTL_MS) return cached.value;
    let children: CostNode[] | undefined;
    try {
      children = await this.listChildren(parentID);
    } catch {
      children = undefined;
    }
    if (children === undefined) return undefined;
    this.childLists.set(parentID, { at, value: children });
    return children;
  }

  /** The root session's own node, reused within COST_LIST_TTL_MS. A failed read is not cached. */
  private async rootOf(sessionID: string): Promise<CostNode | undefined> {
    const at = this.now();
    const cached = this.roots.get(sessionID);
    if (cached !== undefined && at - cached.at < COST_LIST_TTL_MS) return cached.value;
    let node: CostNode | undefined;
    try {
      node = await this.getSession(sessionID);
    } catch {
      node = undefined;
    }
    if (node === undefined) return undefined;
    this.roots.set(sessionID, { at, value: node });
    return node;
  }
}
