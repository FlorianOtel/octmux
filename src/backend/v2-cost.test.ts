/**
 * Tests for the running-cost walk (src/backend/v2-cost.ts), Stage 15.15 B5. The sessions are synthetic.
 *
 * The fake server answers the `parentID` filter only, as the real endpoint does: a child is listed under its
 * parent whatever directory it lives in. Each row also carries a `directory`, so a test can put a descendant in
 * another directory than its root.
 */
import { describe, expect, test } from "bun:test";
import { COST_LIST_TTL_MS, COST_MAX_DEPTH, RunningCostWalk, type CostNode } from "./v2-cost.ts";

type Row = CostNode & { directory: string };

/** A walk over synthetic rows with call counters and an injectable clock. */
function serverOver(rows: Row[], clock: { now: number } = { now: 0 }) {
  const counts = { children: new Map<string, number>(), get: 0 };
  const strip = ({ directory: _directory, ...node }: Row): CostNode => node;
  const walk = new RunningCostWalk(
    async (parentID) => {
      counts.children.set(parentID, (counts.children.get(parentID) ?? 0) + 1);
      return rows.filter((r) => r.parentID === parentID).map(strip);
    },
    async (id) => {
      counts.get += 1;
      const row = rows.find((r) => r.id === id);
      return row === undefined ? undefined : strip(row);
    },
    () => clock.now,
  );
  return { walk, counts, clock };
}

const DIR = "/work/project";

// root -> child-a -> grand;  root -> child-b;  root -> background (never seen as a tool-call row)
const TREE: Row[] = [
  { id: "ses_root", cost: 1, directory: DIR },
  { id: "ses_child_a", parentID: "ses_root", cost: 0.5, directory: DIR },
  { id: "ses_grand", parentID: "ses_child_a", cost: 0.25, directory: DIR },
  { id: "ses_child_b", parentID: "ses_root", cost: 0.125, directory: DIR },
  { id: "ses_background", parentID: "ses_root", cost: 0.0625, directory: DIR },
];

describe("RunningCostWalk.total", () => {
  test("sums the session and its children and grandchildren", async () => {
    const { walk } = serverOver(TREE);
    expect(await walk.total("ses_root")).toBe(1.9375);
  });

  test("a grandchild in a different directory from the root is still counted", async () => {
    const { walk } = serverOver([
      { id: "ses_root", cost: 1, directory: "/work/project" },
      { id: "ses_worker", parentID: "ses_root", cost: 0.5, directory: "/work/project" },
      { id: "ses_moved", parentID: "ses_worker", cost: 0.25, directory: "/work/worktree-elsewhere" },
    ]);
    expect(await walk.total("ses_root")).toBe(1.75);
  });

  test("a child in a different directory from the root is still counted", async () => {
    const { walk } = serverOver([
      { id: "ses_root", cost: 2, directory: "/work/project" },
      { id: "ses_other_dir", parentID: "ses_root", cost: 0.75, directory: "/tmp/elsewhere" },
    ]);
    expect(await walk.total("ses_root")).toBe(2.75);
  });

  test("a background child with no tool-call row is counted", async () => {
    const { walk } = serverOver([
      { id: "ses_root", cost: 2, directory: DIR },
      { id: "ses_background", parentID: "ses_root", cost: 0.75, directory: DIR },
    ]);
    expect(await walk.total("ses_root")).toBe(2.75);
  });

  test("the total of a subtree starts at that session, not at the top of the tree", async () => {
    const { walk } = serverOver(TREE);
    expect(await walk.total("ses_child_a")).toBe(0.75);
  });

  test("a root that is not reachable by parent links is read by id, and its children still count", async () => {
    let reads = 0;
    const walk = new RunningCostWalk(
      async (parentID) => (parentID === "ses_gone" ? [{ id: "ses_child", parentID: "ses_gone", cost: 0.5 }] : []),
      async (id) => {
        reads += 1;
        return id === "ses_gone" ? { id: "ses_gone", cost: 0.25 } : undefined;
      },
    );
    expect(await walk.total("ses_gone")).toBe(0.75);
    expect(reads).toBe(1);
  });

  test("a non-finite or negative cost counts as 0", async () => {
    const { walk } = serverOver([
      { id: "ses_root", cost: 1, directory: DIR },
      { id: "ses_bad", parentID: "ses_root", cost: Number.NaN, directory: DIR },
      { id: "ses_neg", parentID: "ses_root", cost: -3, directory: DIR },
    ]);
    expect(await walk.total("ses_root")).toBe(1);
  });

  test("a parent link cycle terminates and counts each session once", async () => {
    const { walk } = serverOver([
      { id: "ses_a", parentID: "ses_b", cost: 1, directory: DIR },
      { id: "ses_b", parentID: "ses_a", cost: 2, directory: DIR },
    ]);
    expect(await walk.total("ses_a")).toBe(3);
  });

  test("the walk counts COST_MAX_DEPTH generations below the session and no deeper", async () => {
    // A chain of COST_MAX_DEPTH + 2 sessions, each costing 1, below the root (which costs 1).
    const chain: Row[] = [{ id: "ses_0", cost: 1, directory: DIR }];
    for (let i = 1; i <= COST_MAX_DEPTH + 2; i += 1) {
      chain.push({ id: `ses_${i}`, parentID: `ses_${i - 1}`, cost: 1, directory: DIR });
    }
    const { walk } = serverOver(chain);
    expect(await walk.total("ses_0")).toBe(1 + COST_MAX_DEPTH);
  });
});

describe("RunningCostWalk calls and caching", () => {
  test("one parentID listing per session serves every read within the TTL window", async () => {
    const { walk, counts, clock } = serverOver(TREE);
    await walk.total("ses_root");
    clock.now = COST_LIST_TTL_MS - 1;
    await walk.total("ses_root");
    await walk.total("ses_child_a");
    expect(counts.children.get("ses_root")).toBe(1);
    expect(counts.children.get("ses_child_a")).toBe(1);
    // One root read for ses_root and one for ses_child_a (it is read as a root in its own call).
    expect(counts.get).toBe(2);
  });

  test("the listings are read again once the TTL window has passed", async () => {
    const { walk, counts, clock } = serverOver(TREE);
    await walk.total("ses_root");
    clock.now = COST_LIST_TTL_MS;
    await walk.total("ses_root");
    expect(counts.children.get("ses_root")).toBe(2);
    expect(counts.get).toBe(2);
  });

  test("a failed child listing keeps the last total read for the session", async () => {
    const clock = { now: 0 };
    let failing = false;
    const walk = new RunningCostWalk(
      async (parentID) => {
        if (failing && parentID === "ses_child_a") throw new Error("listing down");
        return TREE.filter((r) => r.parentID === parentID).map(({ directory: _d, ...n }) => n);
      },
      async () => ({ id: "ses_root", cost: 1 }),
      () => clock.now,
    );
    expect(await walk.total("ses_root")).toBe(1.9375);
    failing = true;
    clock.now = COST_LIST_TTL_MS;
    expect(await walk.total("ses_root")).toBe(1.9375);
  });

  test("a listing that resolves undefined keeps the last total read for the session", async () => {
    const clock = { now: 0 };
    let unavailable = false;
    const walk = new RunningCostWalk(
      async (parentID) => {
        if (unavailable) return undefined;
        return TREE.filter((r) => r.parentID === parentID).map(({ directory: _d, ...n }) => n);
      },
      async () => ({ id: "ses_root", cost: 1 }),
      () => clock.now,
    );
    await walk.total("ses_root");
    unavailable = true;
    clock.now = COST_LIST_TTL_MS;
    expect(await walk.total("ses_root")).toBe(1.9375);
  });

  test("with no earlier total, a failed listing gives undefined", async () => {
    const walk = new RunningCostWalk(
      async () => {
        throw new Error("listing down");
      },
      async () => ({ id: "ses_root", cost: 1 }),
    );
    expect(await walk.total("ses_root")).toBeUndefined();
  });

  test("a failed read of the root with no earlier total gives undefined", async () => {
    const walk = new RunningCostWalk(
      async () => [],
      async () => undefined,
    );
    expect(await walk.total("ses_root")).toBeUndefined();
  });

  test("a failed listing is not cached: the next read asks again", async () => {
    const clock = { now: 0 };
    let calls = 0;
    const walk = new RunningCostWalk(
      async (parentID) => {
        if (parentID === "ses_root") {
          calls += 1;
          if (calls === 1) return undefined;
        }
        return TREE.filter((r) => r.parentID === parentID).map(({ directory: _d, ...n }) => n);
      },
      async () => ({ id: "ses_root", cost: 1 }),
      () => clock.now,
    );
    expect(await walk.total("ses_root")).toBeUndefined();
    expect(await walk.total("ses_root")).toBe(1.9375);
    expect(calls).toBe(2);
  });
});
