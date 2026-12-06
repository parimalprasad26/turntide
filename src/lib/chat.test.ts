import { describe, expect, it } from "vitest";
import { applyHistory, CHAT_HISTORY_LIMIT, mergeMessages, type ChatRow } from "./chat";

const msg = (n: number, extra: Partial<ChatRow> = {}): ChatRow => ({
  id: `m${n}`,
  user_id: "u",
  body: `hi ${n}`,
  created_at: new Date(1_800_000_000_000 + n * 1000).toISOString(),
  hidden_at: null,
  ...extra,
});
const ids = (list: ChatRow[]) => list.map((m) => m.id);

describe("mergeMessages", () => {
  it("sorts by time and ignores duplicates", () => {
    expect(ids(mergeMessages([msg(1), msg(3)], [msg(2), msg(3)]))).toEqual(["m1", "m2", "m3"]);
  });

  it("applies a delete, and a late copy can't undo it", () => {
    const deleted = msg(1, { body: "", hidden_at: "2027-01-01T00:00:00Z" });
    const list = mergeMessages([msg(1)], [deleted]);
    expect(list).toEqual([deleted]);
    expect(mergeMessages(list, [msg(1)])).toEqual([deleted]);
  });

  it("keeps only the newest messages", () => {
    const list = mergeMessages([], Array.from({ length: CHAT_HISTORY_LIMIT + 5 }, (_, i) => msg(i)));
    expect(list).toHaveLength(CHAT_HISTORY_LIMIT);
    expect(list[0].id).toBe("m5");
  });
});

describe("applyHistory", () => {
  it("drops messages the server no longer has, keeps ones that arrived while loading", () => {
    expect(ids(applyHistory([msg(1), msg(2), msg(4)], [msg(2), msg(3)]))).toEqual(["m2", "m3", "m4"]);
  });
});
