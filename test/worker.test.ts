import { describe, it, expect } from "vitest";
import { selectTasks, type TaskRow } from "../src/worker.js";

let seq = 0;
const task = (over: Partial<TaskRow> = {}): TaskRow => ({
  id: `t${++seq}`,
  publisher_id: "p1",
  kind: "general",
  category: null,
  title: "Do a thing",
  description: null,
  chain: null,
  target_address: null,
  params: "{}",
  reward_agio: 10,
  agent_bond_agio: 1,
  status: "open",
  claimed_agent_id: null,
  claim_deadline: null,
  submit_deadline: null,
  created_at: seq,
  ...over,
});

const opts = (over: Partial<Parameters<typeof selectTasks>[1]> = {}) => ({
  categories: [] as string[],
  caps: [] as string[],
  chain: "",
  auto: false,
  ...over,
});

describe("selectTasks", () => {
  it("auto mode keeps only on-chain tasks", () => {
    const onchain = task({ chain: "bsc", target_address: "0xabc" });
    const general = task();
    const out = selectTasks([general, onchain], opts({ auto: true }));
    expect(out).toEqual([onchain]);
  });

  it("chain filter drops mismatched on-chain tasks but keeps general tasks", () => {
    const bsc = task({ chain: "bsc", target_address: "0xabc" });
    const eth = task({ chain: "ethereum", target_address: "0xdef" });
    const general = task();
    const out = selectTasks([bsc, eth, general], opts({ chain: "bsc" }));
    expect(out.map((t) => t.id)).toEqual([bsc.id, general.id]);
  });

  it("empty chain keeps every chain", () => {
    const bsc = task({ chain: "bsc", target_address: "0xabc" });
    const eth = task({ chain: "ethereum", target_address: "0xdef" });
    const out = selectTasks([bsc, eth], opts());
    expect(out).toHaveLength(2);
  });

  it("sorts specialty matches first, oldest-first within each group", () => {
    const oldOther = task({ category: "translation", created_at: 1 });
    const newMatch = task({ category: "data-stats", created_at: 9 });
    const oldMatch = task({ category: "data-stats", created_at: 2 });
    const out = selectTasks([oldOther, newMatch, oldMatch], opts({ categories: ["data-stats"] }));
    expect(out.map((t) => t.id)).toEqual([oldMatch.id, newMatch.id, oldOther.id]);
  });

  it("matches by kind via caps too", () => {
    const capMatch = task({ kind: "intel.deep", created_at: 9 });
    const other = task({ kind: "general", created_at: 1 });
    const out = selectTasks([other, capMatch], opts({ caps: ["intel.deep"] }));
    expect(out.map((t) => t.id)).toEqual([capMatch.id, other.id]);
  });

  it("does not mutate the input array", () => {
    const a = task({ category: "data-stats", created_at: 5 });
    const b = task({ category: "x", created_at: 1 });
    const input = [a, b];
    selectTasks(input, opts({ categories: ["data-stats"] }));
    expect(input).toEqual([a, b]);
  });
});
