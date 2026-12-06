import { describe, expect, it } from "vitest";
import { orderRotation, sameTrack, type RotationSong } from "./rotation";

// "A1" = A's song; created in list order unless given.
const songs = (...ids: string[]): RotationSong[] => ids.map((id, i) => ({ id, userId: id[0], createdAt: 100 + i, boostedAt: null }));
const order = (list: RotationSong[], turns: Record<string, number> = {}) => orderRotation(list, new Map(Object.entries(turns))).map((s) => s.id);

describe("orderRotation", () => {
  it("alternates people however many songs one person adds", () => {
    expect(order(songs("A1", "A2", "A3", "B1", "C1", "B2"))).toEqual(["A1", "B1", "C1", "A2", "B2", "A3"]);
  });

  it("starts with whoever's turn was longest ago, even if their song is newer", () => {
    expect(order(songs("B1", "B2", "A1"), { A: 10, B: 20 })).toEqual(["A1", "B1", "B2"]);
  });

  it("puts a late joiner behind everyone already waiting", () => {
    expect(order(songs("A1", "B1", "C1"), { A: 50, B: 60 })).toEqual(["A1", "B1", "C1"]);
  });

  it("then gives the late joiner a turn before anyone goes again", () => {
    expect(order(songs("A1", "B1", "C1"), { A: 500, B: 60 })).toEqual(["B1", "C1", "A1"]);
  });

  it("plays boosted songs first (latest press on top) and counts them as a turn", () => {
    const list = songs("A1", "A2", "B1", "C1");
    list[1].boostedAt = 1000;
    expect(order(list)).toEqual(["A2", "B1", "C1", "A1"]);
    list[3].boostedAt = 2000;
    expect(order(list)).toEqual(["C1", "A2", "B1", "A1"]);
  });

  it("handles an empty rotation", () => {
    expect(order([])).toEqual([]);
  });
});

describe("sameTrack", () => {
  const t = { uri: "spotify:track:1", name: "Song", artists: "Artist" };
  it("matches by id, or by title and artists when Spotify swapped the id", () => {
    expect(sameTrack(t, { uri: "spotify:track:1", name: "Song (renamed)", artists: "" })).toBe(true);
    expect(sameTrack(t, { ...t, uri: "spotify:track:2" })).toBe(true);
    expect(sameTrack(t, { uri: "spotify:track:2", name: "Song", artists: "Cover Band" })).toBe(false);
  });
});
