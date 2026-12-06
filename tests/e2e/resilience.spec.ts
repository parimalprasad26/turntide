import { expect, test } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { createLobby, fakeSpotify, joinWithCode, signIn } from "./helpers";

test.describe("installable app (PWA)", () => {
  test("manifest and icons are served", async ({ request }) => {
    const manifest = await (await request.get("/manifest.webmanifest")).json();
    expect(manifest).toMatchObject({ name: "Turntide", display: "standalone", start_url: "/" });
    for (const icon of manifest.icons as Array<{ src: string }>) {
      const res = await request.get(icon.src);
      expect(res.status(), icon.src).toBe(200);
      expect(res.headers()["content-type"]).toContain("image/png");
    }
    const apple = await request.get("/apple-icon");
    expect(apple.headers()["content-type"]).toContain("image/png");
  });

  test("pages declare the manifest and iPhone home-screen settings", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");
    await expect(page.locator('meta[name="apple-mobile-web-app-capable"], meta[name="mobile-web-app-capable"]').first()).toHaveAttribute("content", "yes");
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#0b0b0f");
  });
});

test.describe("errors and recovery", () => {
  test("a song that's blocked in the friend's country shows a message, then they rejoin on the next song", async ({ browser }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    const friend = await signIn(browser, testInfo, "friend");
    const { inviteCode } = await createLobby(host, "E2E Blocked");
    await joinWithCode(friend, inviteCode);
    await fakeSpotify(host, { trackUri: "spotify:track:BLOCKED", positionMs: 10_000, isPlaying: true });
    await host.page.getByRole("button", { name: "Go Live" }).click();
    await friend.page.getByRole("button", { name: /Listen along/ }).click({ timeout: 15_000 });

    const status = friend.page.getByTestId("follow-status");
    await expect(status).toHaveAttribute("data-phase", "unavailable", { timeout: 20_000 });
    await expect(status).toContainText("isn't available on your Spotify");
    await friend.page.waitForTimeout(5_000);
    const rejected = (await fakeSpotify(friend)).calls.commands.filter((c) => c.startsWith("play-rejected"));
    expect(rejected).toHaveLength(1); // no retry storm

    await fakeSpotify(host, { trackUri: "spotify:track:AAA", positionMs: 0, isPlaying: true });
    await expect(status).toHaveAttribute("data-phase", "in-sync", { timeout: 20_000 });

    await host.context.close();
    await friend.context.close();
  });

  test("an expired Spotify login tells the friend to log in again", async ({ browser }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    const friend = await signIn(browser, testInfo, "friend");
    const { inviteCode } = await createLobby(host, "E2E Expired");
    await joinWithCode(friend, inviteCode);
    await fakeSpotify(host, { trackUri: "spotify:track:AAA", positionMs: 0, isPlaying: true });
    await host.page.getByRole("button", { name: "Go Live" }).click();

    // Simulate a revoked/expired Spotify connection: the stored tokens are gone.
    const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } });
    const { data } = await admin.auth.admin.listUsers({ perPage: 200 });
    const friendUser = data.users.find((u) => u.email === `e2e-${friend.name}@turntide.test`)!;
    await admin.from("spotify_tokens").delete().eq("user_id", friendUser.id);

    await friend.page.getByRole("button", { name: /Listen along/ }).click({ timeout: 15_000 });
    await expect(friend.page.getByTestId("error")).toContainText("Spotify login has expired");

    await host.context.close();
    await friend.context.close();
  });

  test("going offline shows a banner that clears when back online", async ({ browser }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    await createLobby(host, "E2E Offline");
    await host.context.setOffline(true);
    await expect(host.page.getByText("You're offline.")).toBeVisible();
    await host.context.setOffline(false);
    await expect(host.page.getByText("You're offline.")).toHaveCount(0);
    await host.context.close();
  });
});
