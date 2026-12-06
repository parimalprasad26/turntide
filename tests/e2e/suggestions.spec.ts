import { expect, test, type Browser, type TestInfo } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { apiAs, createLobby, fakeSpotify, joinWithCode, signIn, type TestUser } from "./helpers";

async function lobbyWithFriend(browser: Browser, testInfo: TestInfo, name: string) {
  const host = await signIn(browser, testInfo, "host");
  const friend = await signIn(browser, testInfo, "friend");
  const { inviteCode, lobbyUrl } = await createLobby(host, name);
  await joinWithCode(friend, inviteCode);
  await expect(friend.page.getByTestId("lobby-name")).toHaveText(name);
  await expect(host.page.getByTestId("connection")).toHaveText("● Connected", { timeout: 20_000 });
  return { host, friend, inviteCode, lobbyId: lobbyUrl.split("/").pop()! };
}

async function add(user: TestUser, query: string) {
  const trackName = `Track ${query.toUpperCase()}`;
  await user.page.getByLabel("Search for a song to add").fill(query);
  await user.page.getByRole("button", { name: "Search", exact: true }).click();
  await user.page.getByRole("button", { name: `Add ${trackName}`, exact: true }).click();
  // Wait for this one to finish (success notice or error) before the next:
  // on success the box is cleared, which would wipe text typed early.
  await expect(user.page.getByTestId("notice").filter({ hasText: trackName }).or(user.page.getByTestId("error"))).toBeVisible();
}

const row = (user: TestUser, query: string) => user.page.getByTestId("suggestion").filter({ hasText: `Track ${query.toUpperCase()}` });
// The waiting songs, top to bottom.
const expectOrder = (user: TestUser, ...queries: string[]) =>
  expect(user.page.getByTestId("suggestion")).toContainText(
    queries.map((q) => `Track ${q.toUpperCase()}`),
    { timeout: 15_000 },
  );
const expectLockedIn = (user: TestUser, query: string) =>
  expect(user.page.getByTestId("locked-in")).toContainText(`Track ${query.toUpperCase()}`, { timeout: 20_000 });
const queuedSongs = async (host: TestUser) =>
  (await fakeSpotify(host)).calls.commands.filter((c) => c.startsWith("queue:")).map((c) => c.split(":").pop());
const play = (host: TestUser, id: string) => fakeSpotify(host, { trackUri: `spotify:track:${id}`, positionMs: 0, isPlaying: true });
async function goLive(host: TestUser) {
  await play(host, "AAA");
  await host.page.getByRole("button", { name: "Go Live" }).click();
  await expect(host.page.getByTestId("live-badge")).toHaveText("● LIVE");
}

test.describe("song rotation", () => {
  test("people alternate, and exactly one song at a time goes into the host's Spotify queue", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E Rotation");
    await add(friend, "f1");
    await add(friend, "f2");
    await add(friend, "f3");
    await add(host, "h1");
    for (const user of [host, friend]) await expectOrder(user, "f1", "h1", "f2", "f3");
    expect(await queuedSongs(host)).toEqual([]); // nothing is added before the jam starts

    await goLive(host);
    for (const user of [host, friend]) {
      await expectLockedIn(user, "f1");
      await expectOrder(user, "h1", "f2", "f3");
      const item = user.page.getByTestId("up-next-item").filter({ hasText: "Track F1" });
      await expect(item).toContainText("suggested by E2E friend", { timeout: 15_000 });
    }
    await host.page.waitForTimeout(5_000); // several more polls
    expect(await queuedSongs(host)).toEqual(["F1"]);

    // It starts playing → the next person's song is locked in.
    await play(host, "F1");
    await expectLockedIn(friend, "h1");
    expect(await queuedSongs(host)).toEqual(["F1", "H1"]);

    // The host skips past it to something else → it's done, the next one goes in.
    await expect(friend.page.getByTestId("up-next-item").filter({ hasText: "Track H1" })).toBeVisible({ timeout: 15_000 });
    await fakeSpotify(host, { trackUri: "spotify:track:BBB", positionMs: 0, queue: [] });
    await expectLockedIn(friend, "f2");
    expect(await queuedSongs(host)).toEqual(["F1", "H1", "F2"]);
    await host.context.close();
    await friend.context.close();
  });

  test("host can remove any waiting song or play it next; friends only withdraw their own", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E Veto");
    await add(host, "h1");
    await add(friend, "f1");
    await add(friend, "f2");
    await add(friend, "f3");
    await expectOrder(host, "h1", "f1", "f2", "f3");
    await expectOrder(friend, "h1", "f1", "f2", "f3");
    await expect(row(friend, "h1").getByRole("button")).toHaveCount(0);
    await expect(row(friend, "f1").getByRole("button")).toHaveText(["Withdraw"]);

    await row(host, "f3").getByRole("button", { name: "Play next" }).click();
    await expectOrder(friend, "f3", "h1", "f1", "f2");
    await row(host, "f1").getByRole("button", { name: "Remove" }).click();
    await expectOrder(friend, "f3", "h1", "f2");
    await row(friend, "f2").getByRole("button", { name: "Withdraw" }).click();
    await expectOrder(host, "f3", "h1");

    await goLive(host);
    await expectLockedIn(friend, "f3");
    await host.context.close();
    await friend.context.close();
  });

  test("nothing is added while the host is paused", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E PausedFeed");
    await goLive(host);
    await fakeSpotify(host, { isPlaying: false });
    await expect(friend.page.getByTestId("host-playing")).toHaveText("Paused", { timeout: 15_000 });
    await add(friend, "wait");
    await friend.page.waitForTimeout(4_000);
    expect(await queuedSongs(host)).toEqual([]);
    await fakeSpotify(host, { isPlaying: true });
    await expectLockedIn(friend, "wait");
    await host.context.close();
    await friend.context.close();
  });

  test("a song Spotify refuses doesn't block everyone else", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E Refused");
    await add(friend, "refused");
    await add(host, "good");
    await goLive(host);
    await expectLockedIn(friend, "good");
    await expect(row(friend, "refused")).toContainText("Spotify wouldn't queue this one", { timeout: 15_000 });
    expect(await queuedSongs(host)).toEqual(["GOOD"]);
    await host.context.close();
    await friend.context.close();
  });

  test("simultaneous requests never add two songs", async ({ browser }, testInfo) => {
    const { host, friend, lobbyId } = await lobbyWithFriend(browser, testInfo, "E2E FeedRace");
    for (const q of ["r1", "r2", "r3"]) await add(friend, q);
    await goLive(host);
    for (let i = 0; i < 3; i++) {
      await Promise.all(Array.from({ length: 8 }, () => friend.context.request.get(`/api/lobby/${lobbyId}/host-state`)));
      await friend.page.waitForTimeout(1_300); // past the server cache
    }
    await expectLockedIn(friend, "r1");
    expect(await queuedSongs(host)).toEqual(["R1"]);
    await host.context.close();
    await friend.context.close();
  });

  test("at most 5 songs waiting each, and no duplicates", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E Limit");
    for (const q of ["aa", "bb", "cc", "dd", "ee"]) {
      await add(friend, q);
      await expect(friend.page.getByTestId("notice")).toContainText(`Track ${q.toUpperCase()}`);
    }
    await add(friend, "ff");
    await expect(friend.page.getByTestId("error")).toContainText("5 songs waiting");
    await row(friend, "aa").getByRole("button", { name: "Withdraw" }).click();
    await expect(friend.page.getByTestId("suggestion")).toHaveCount(4);
    await add(friend, "bb");
    await expect(friend.page.getByTestId("error")).toContainText("already in the rotation");
    await host.context.close();
    await friend.context.close();
  });

  test("leaving the lobby takes your waiting songs out; deleting the lobby still works", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E LeaveSongs");
    await add(friend, "gone");
    await add(host, "stays");
    await expectOrder(host, "gone", "stays");
    await friend.page.getByRole("button", { name: "Leave lobby" }).click();
    await expect(friend.page.getByTestId("notice")).toBeVisible();
    await expectOrder(host, "stays");
    await host.page.getByRole("button", { name: "Delete lobby" }).click();
    await host.page.getByRole("button", { name: "Yes, delete it" }).click();
    await expect(host.page).toHaveURL(/notice=deleted/);
    await host.context.close();
    await friend.context.close();
  });

  test("Spotify's queue isn't shown while the host isn't live", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E UpNextOffline");
    await expect(friend.page.getByTestId("not-live")).toBeVisible();
    await expect(friend.page.getByTestId("up-next")).toHaveCount(0);
    await expect(friend.page.getByTestId("up-next-empty")).toHaveCount(0);
    await host.context.close();
    await friend.context.close();
  });

  test("going around the UI: only the host can reorder, and anonymous clients get nothing", async ({ browser }, testInfo) => {
    const { host, friend, lobbyId } = await lobbyWithFriend(browser, testInfo, "E2E RotationApi");
    await add(friend, "mine");
    const friendApi = await apiAs(friend);
    const { data } = await friendApi.from("song_suggestions").select("id").eq("lobby_id", lobbyId).single();
    expect((await friendApi.rpc("play_suggestion_next", { suggestion_id: data!.id })).data).toEqual({ error: "forbidden" });
    expect((await friendApi.rpc("decide_suggestion", { suggestion_id: data!.id, decision: "dismissed" })).data).toEqual({ error: "forbidden" });
    expect((await friendApi.from("song_suggestions").update({ boosted_at: new Date().toISOString() }).eq("id", data!.id)).error).toBeTruthy();

    const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!);
    expect((await anon.from("song_suggestions").select("id")).error).toBeTruthy();
    expect((await anon.rpc("play_suggestion_next", { suggestion_id: data!.id })).error).toBeTruthy();
    await host.context.close();
    await friend.context.close();
  });
});
