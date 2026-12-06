import { expect, test, type Browser, type TestInfo } from "@playwright/test";
import { createLobby, fakeSpotify, joinWithCode, signIn, type TestUser } from "./helpers";

async function lobbyWithFriend(browser: Browser, testInfo: TestInfo, name: string) {
  const host = await signIn(browser, testInfo, "host");
  const friend = await signIn(browser, testInfo, "friend");
  const { inviteCode } = await createLobby(host, name);
  await joinWithCode(friend, inviteCode);
  await expect(friend.page.getByTestId("lobby-name")).toHaveText(name);
  await expect(host.page.getByTestId("connection")).toHaveText("● Connected", { timeout: 20_000 });
  return { host, friend };
}

async function suggest(friend: TestUser, query: string, trackName: string) {
  await friend.page.getByLabel("Search for a song to suggest").fill(query);
  await friend.page.getByRole("button", { name: "Search", exact: true }).click();
  await friend.page.getByRole("button", { name: `Suggest ${trackName}`, exact: true }).click();
  // Wait for this suggestion to finish (success notice or error) before the
  // next one: on success the box is cleared, which would wipe text typed early.
  await expect(
    friend.page.getByTestId("notice").filter({ hasText: trackName }).or(friend.page.getByTestId("error")),
  ).toBeVisible();
}

test.describe("song suggestions", () => {
  test("friend suggests a song; host sees it live and adds it to their Spotify queue", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E Suggest");

    await suggest(friend, "hello", "Track HELLO");
    await expect(friend.page.getByTestId("notice")).toContainText("Suggested “Track HELLO”");

    // Host sees it without reloading (Realtime).
    const row = host.page.getByTestId("suggestion").filter({ hasText: "Track HELLO" });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row).toContainText("suggested by E2E friend");

    await row.getByRole("button", { name: "Add to queue" }).click();
    await expect(host.page.getByTestId("suggestion")).toHaveCount(0);
    expect((await fakeSpotify(host)).calls.commands).toContain("queue:spotify:track:HELLO");

    // The friend sees it was added.
    await expect(friend.page.getByTestId("recently-queued")).toContainText("Track HELLO", { timeout: 15_000 });

    await host.context.close();
    await friend.context.close();
  });

  test("host can dismiss; friend can withdraw their own", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E Dismiss");
    await suggest(friend, "one", "Track ONE");
    await suggest(friend, "two", "Track TWO");
    await expect(host.page.getByTestId("suggestion")).toHaveCount(2, { timeout: 15_000 });

    await host.page.getByTestId("suggestion").filter({ hasText: "Track ONE" }).getByRole("button", { name: "Dismiss" }).click();
    await expect(friend.page.getByTestId("suggestion").filter({ hasText: "Track ONE" })).toHaveCount(0, { timeout: 15_000 });

    await friend.page.getByTestId("suggestion").filter({ hasText: "Track TWO" }).getByRole("button", { name: "Withdraw" }).click();
    await expect(host.page.getByTestId("no-suggestions")).toBeVisible({ timeout: 15_000 });
    expect((await fakeSpotify(host)).calls.commands.filter((c) => c.startsWith("queue:"))).toHaveLength(0);

    await host.context.close();
    await friend.context.close();
  });

  test("adding to the queue while the host's Spotify is idle explains what to do and keeps the suggestion", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E Idle");
    await fakeSpotify(host, { deviceActive: false });
    await suggest(friend, "later", "Track LATER");
    const row = host.page.getByTestId("suggestion").filter({ hasText: "Track LATER" });
    await row.getByRole("button", { name: "Add to queue" }).click({ timeout: 15_000 });
    await expect(row.getByTestId("error")).toContainText("isn't playing on any device");
    await expect(row).toBeVisible();

    await host.context.close();
    await friend.context.close();
  });

  test("a friend can have at most 5 suggestions waiting, and can't suggest the same song twice", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E Limit");
    for (const q of ["aa", "bb", "cc", "dd", "ee"]) {
      await suggest(friend, q, `Track ${q.toUpperCase()}`);
      await expect(friend.page.getByTestId("notice")).toContainText(`Track ${q.toUpperCase()}`);
    }
    await suggest(friend, "ff", "Track FF");
    await expect(friend.page.getByTestId("error")).toContainText("5 suggestions waiting");

    // Withdraw one, then try a duplicate of a pending one.
    await friend.page.getByTestId("suggestion").filter({ hasText: "Track AA" }).getByRole("button", { name: "Withdraw" }).click();
    await expect(friend.page.getByTestId("suggestion")).toHaveCount(4);
    await suggest(friend, "bb", "Track BB");
    await expect(friend.page.getByTestId("error")).toContainText("already suggested");

    await host.context.close();
    await friend.context.close();
  });

  test("roles: only friends search, only the host decides", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E SuggestRoles");
    await expect(host.page.getByLabel("Search for a song to suggest")).toHaveCount(0);
    await suggest(friend, "mine", "Track MINE");
    const friendRow = friend.page.getByTestId("suggestion").filter({ hasText: "Track MINE" });
    await expect(friendRow).toBeVisible();
    await expect(friendRow.getByRole("button", { name: "Add to queue" })).toHaveCount(0);
    await expect(friendRow.getByRole("button", { name: "Dismiss" })).toHaveCount(0);

    await host.context.close();
    await friend.context.close();
  });

  test("anonymous clients can't read suggestions", async ({ request }) => {
    const res = await request.get(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/song_suggestions?select=*`, {
      headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY! },
    });
    const body = await res.json();
    expect(Array.isArray(body) ? body : []).toHaveLength(0);
  });
});

test.describe("playing next", () => {
  test("a queued suggestion shows up in everyone's Up next, credited to the friend", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E UpNext");
    await fakeSpotify(host, { trackUri: "spotify:track:AAA", positionMs: 0, isPlaying: true });
    await host.page.getByRole("button", { name: "Go Live" }).click();
    await expect(friend.page.getByTestId("live-badge")).toHaveText("● LIVE", { timeout: 15_000 });
    await expect(host.page.getByTestId("up-next-empty")).toBeVisible({ timeout: 15_000 });

    await suggest(friend, "next", "Track NEXT");
    await host.page.getByTestId("suggestion").filter({ hasText: "Track NEXT" }).getByRole("button", { name: "Add to queue" }).click({ timeout: 15_000 });

    for (const user of [host, friend]) {
      const item = user.page.getByTestId("up-next-item").filter({ hasText: "Track NEXT" });
      await expect(item).toBeVisible({ timeout: 15_000 });
      await expect(item).toContainText("suggested by E2E friend");
    }
    await host.context.close();
    await friend.context.close();
  });

  test("Up next isn't shown while the host isn't live", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E UpNextOffline");
    await expect(friend.page.getByTestId("not-live")).toBeVisible();
    await expect(friend.page.getByTestId("up-next")).toHaveCount(0);
    await expect(friend.page.getByTestId("up-next-empty")).toHaveCount(0);
    await host.context.close();
    await friend.context.close();
  });
});
