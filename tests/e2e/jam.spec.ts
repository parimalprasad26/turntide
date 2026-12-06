import { expect, test, type Browser, type TestInfo } from "@playwright/test";
import { createLobby, fakeSpotify, joinWithCode, signIn, type TestUser } from "./helpers";

// These drive the whole loop with a fake Spotify per user:
// host's fake player → /api/lobby/:id/host-state → Realtime → friend's browser
// → friend's fake player. Timings: leader polls 1.5 s, follower ticks 1.5 s,
// settle 2.5 s, so changes should land within ~6 s; we allow 15 s.
const FOLLOW_TIMEOUT = { timeout: 15_000, intervals: [500] };

async function liveLobby(browser: Browser, testInfo: TestInfo, lobbyName: string) {
  const host = await signIn(browser, testInfo, "host");
  const friend = await signIn(browser, testInfo, "friend");
  const { inviteCode, lobbyUrl } = await createLobby(host, lobbyName);
  await joinWithCode(friend, inviteCode);
  await expect(friend.page.getByTestId("lobby-name")).toHaveText(lobbyName);

  await fakeSpotify(host, { trackUri: "spotify:track:AAA", positionMs: 30_000, isPlaying: true });
  await host.page.getByRole("button", { name: "Go Live" }).click();
  await expect(host.page.getByTestId("live-badge")).toHaveText("● LIVE");
  await expect(friend.page.getByTestId("live-badge")).toHaveText("● LIVE", { timeout: 15_000 });
  await expect(friend.page.getByTestId("track-name")).toHaveText("Track AAA", { timeout: 15_000 });
  return { host, friend, lobbyUrl };
}

async function startListening(friend: TestUser) {
  await friend.page.getByRole("button", { name: /Listen along/ }).click();
  await expect(friend.page.getByTestId("follow-status")).toHaveAttribute("data-phase", "in-sync", { timeout: 20_000 });
}

async function drift(host: TestUser, friend: TestUser) {
  const [h, f] = await Promise.all([fakeSpotify(host), fakeSpotify(friend)]);
  return { h, f, driftMs: f.positionMs - h.positionMs };
}

test.describe("follow the host", () => {
  test("friend's Spotify follows the host: play, track change, pause, resume, seek", async ({ browser }, testInfo) => {
    const { host, friend } = await liveLobby(browser, testInfo, "E2E Follow");
    await startListening(friend);

    // Initial sync: same track, positions within the 1.5 s steady threshold.
    const d = await drift(host, friend);
    expect(d.f.trackUri).toBe("spotify:track:AAA");
    expect(Math.abs(d.driftMs)).toBeLessThan(1_500);

    // Host skips to another song.
    await fakeSpotify(host, { trackUri: "spotify:track:BBB", positionMs: 0, isPlaying: true });
    await expect.poll(async () => (await fakeSpotify(friend)).trackUri, FOLLOW_TIMEOUT).toBe("spotify:track:BBB");
    await expect(friend.page.getByTestId("track-name")).toHaveText("Track BBB");

    // Host pauses.
    await fakeSpotify(host, { isPlaying: false });
    await expect.poll(async () => (await fakeSpotify(friend)).isPlaying, FOLLOW_TIMEOUT).toBe(false);

    // Host resumes: fix 1 → plain resume (+seek), not a reload of the track.
    const playsBefore = (await fakeSpotify(friend)).calls.commands.filter((c) => c.startsWith("play:")).length;
    await fakeSpotify(host, { isPlaying: true });
    await expect.poll(async () => (await fakeSpotify(friend)).isPlaying, FOLLOW_TIMEOUT).toBe(true);
    const after = await fakeSpotify(friend);
    expect(after.calls.commands).toContain("resume");
    expect(after.calls.commands.filter((c) => c.startsWith("play:")).length).toBe(playsBefore);

    // Host seeks far ahead.
    await fakeSpotify(host, { positionMs: 120_000 });
    await expect
      .poll(async () => Math.abs((await drift(host, friend)).driftMs), FOLLOW_TIMEOUT)
      .toBeLessThan(1_500);

    await host.context.close();
    await friend.context.close();
  });

  test("a friend who picks their own song isn't overridden until they tap Rejoin", async ({ browser }, testInfo) => {
    const { host, friend } = await liveLobby(browser, testInfo, "E2E LeftSync");
    await startListening(friend);

    await fakeSpotify(friend, { trackUri: "spotify:track:MINE", positionMs: 0, isPlaying: true });
    await expect(friend.page.getByTestId("follow-status")).toHaveAttribute("data-phase", "left-sync", { timeout: 15_000 });
    await friend.page.waitForTimeout(5_000);
    expect((await fakeSpotify(friend)).trackUri).toBe("spotify:track:MINE");

    await friend.page.getByRole("button", { name: "Rejoin" }).click();
    await expect.poll(async () => (await fakeSpotify(friend)).trackUri, FOLLOW_TIMEOUT).toBe("spotify:track:AAA");

    await host.context.close();
    await friend.context.close();
  });

  test("regression: a friend who presses play while the host is paused isn't paused by the app", async ({ browser }, testInfo) => {
    const { host, friend } = await liveLobby(browser, testInfo, "E2E HostPaused");
    await fakeSpotify(host, { isPlaying: false });
    await expect(friend.page.getByTestId("host-playing")).toHaveText("Paused", { timeout: 15_000 });

    await friend.page.getByRole("button", { name: /Listen along/ }).click();
    await expect(friend.page.getByTestId("follow-status")).toHaveAttribute("data-phase", "waiting-for-host", { timeout: 15_000 });
    // Friend plays their own music in their Spotify app.
    await fakeSpotify(friend, { trackUri: "spotify:track:MINE", positionMs: 0, isPlaying: true });
    await friend.page.waitForTimeout(6_000);
    const f = await fakeSpotify(friend);
    expect(f.isPlaying).toBe(true);
    expect(f.calls.commands).not.toContain("pause");

    // When the host plays, the friend is brought into the jam.
    await fakeSpotify(host, { isPlaying: true });
    await expect.poll(async () => (await fakeSpotify(friend)).trackUri, FOLLOW_TIMEOUT).toBe("spotify:track:AAA");

    await host.context.close();
    await friend.context.close();
  });

  test("regression: on shared Wi-Fi, the friend picks their phone and music never plays on the host's laptop", async ({ browser }, testInfo) => {
    const { host, friend } = await liveLobby(browser, testInfo, "E2E SameWifi");
    const hostLaptop = { id: "host-macbook", name: "Host's MacBook", type: "Computer" };
    // The friend's account can see the host's laptop over Spotify Connect, and
    // happens to be pointed at it.
    await fakeSpotify(friend, { extraDevices: [hostLaptop], activeDeviceId: hostLaptop.id, deviceActive: true });

    await friend.page.getByRole("button", { name: /Listen along/ }).click();
    const picker = friend.page.getByTestId("device-picker");
    await expect(picker).toBeVisible();
    await expect(picker.getByText("Host's MacBook")).toBeVisible();
    await expect(picker.getByRole("radio", { name: /Test Phone/ })).toBeChecked(); // own phone preselected
    await picker.getByRole("button", { name: "Start listening" }).click();

    await expect(friend.page.getByTestId("follow-status")).toHaveAttribute("data-phase", "in-sync", { timeout: 20_000 });
    await expect(friend.page.getByTestId("follow-status")).toContainText("on Test Phone");
    const f = await fakeSpotify(friend);
    expect(f.activeDeviceId).toBe(`dev-${friend.spotifyToken}`);
    expect(f.calls.commands.some((c) => c.includes("host-macbook"))).toBe(false);

    await host.context.close();
    await friend.context.close();
  });

  test("ending the jam stops followers", async ({ browser }, testInfo) => {
    const { host, friend } = await liveLobby(browser, testInfo, "E2E End");
    await startListening(friend);

    await host.page.getByRole("button", { name: "End jam" }).click();
    await expect(host.page.getByTestId("live-badge")).toHaveText("Offline");
    await expect(friend.page.getByTestId("live-badge")).toHaveText("Offline", { timeout: 15_000 });
    await expect.poll(async () => (await fakeSpotify(friend)).isPlaying, FOLLOW_TIMEOUT).toBe(false);

    await host.context.close();
    await friend.context.close();
  });

  test("the host's Spotify is polled about once per second or less, however many members are watching", async ({ browser }, testInfo) => {
    const { host, friend } = await liveLobby(browser, testInfo, "E2E Polling");
    const friend2 = await signIn(browser, testInfo, "friend2");
    await joinWithCode(friend2, (await host.page.getByTestId("invite-code").textContent())!.trim());
    await expect(friend2.page.getByTestId("live-badge")).toHaveText("● LIVE", { timeout: 15_000 });
    await friend.page.waitForTimeout(3_000); // let leader election settle

    const before = (await fakeSpotify(host)).calls.getPlayer;
    await friend.page.waitForTimeout(9_000);
    const calls = (await fakeSpotify(host)).calls.getPlayer - before;
    // 3 open pages. Without the leader + server cache this would be ~3 per 1.5 s (18+).
    expect(calls).toBeLessThanOrEqual(9);
    expect(calls).toBeGreaterThanOrEqual(3); // but it is polling

    await Promise.all([host.context.close(), friend.context.close(), friend2.context.close()]);
  });

  test("non-Premium friends can't listen along", async ({ browser }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    const free = await signIn(browser, testInfo, "free", { product: "free" });
    const { inviteCode } = await createLobby(host, "E2E Free");
    await joinWithCode(free, inviteCode);
    await fakeSpotify(host, { trackUri: "spotify:track:AAA", positionMs: 0, isPlaying: true });
    await host.page.getByRole("button", { name: "Go Live" }).click();
    await expect(free.page.getByTestId("live-badge")).toHaveText("● LIVE", { timeout: 15_000 });
    await expect(free.page.getByText("Listening along needs Spotify Premium.")).toBeVisible();
    await expect(free.page.getByRole("button", { name: /Listen along/ })).toHaveCount(0);
    await host.context.close();
    await free.context.close();
  });

  test("only the host sees Go Live", async ({ browser }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    const friend = await signIn(browser, testInfo, "friend");
    const { inviteCode } = await createLobby(host, "E2E Roles");
    await joinWithCode(friend, inviteCode);
    await expect(host.page.getByRole("button", { name: "Go Live" })).toBeVisible();
    await expect(friend.page.getByTestId("not-live")).toBeVisible();
    await expect(friend.page.getByRole("button", { name: "Go Live" })).toHaveCount(0);
    await host.context.close();
    await friend.context.close();
  });
});

test.describe("follow-the-host security", () => {
  test("host-state API: signed-out → 401, non-member → 404", async ({ browser, request }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    const stranger = await signIn(browser, testInfo, "stranger");
    const { lobbyUrl } = await createLobby(host, "E2E Secret");
    const id = lobbyUrl.split("/lobby/")[1];

    expect((await request.get(`/api/lobby/${id}/host-state`)).status()).toBe(401);
    expect((await stranger.context.request.get(`/api/lobby/${id}/host-state`)).status()).toBe(404);
    expect((await host.context.request.get(`/api/lobby/${id}/host-state`)).status()).toBe(200);

    await host.context.close();
    await stranger.context.close();
  });

  test("token API needs a session, and fake Spotify needs a test token", async ({ request }) => {
    expect((await request.get("/api/spotify/token")).status()).toBe(401);
    expect((await request.get("/api/e2e-spotify/v1/me/player")).status()).toBe(401);
  });

  test("anonymous clients can't read host_state", async ({ request }) => {
    const res = await request.get(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/host_state?select=*`, {
      headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY! },
    });
    const body = await res.json();
    expect(Array.isArray(body) ? body : []).toHaveLength(0);
  });
});
