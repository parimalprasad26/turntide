import { expect, test, type Page } from "@playwright/test";
import { createLobby, fakeSpotify, joinWithCode, signIn } from "./helpers";

// Records every CSP violation the browser reports on this page.
async function watchCsp(page: Page) {
  await page.addInitScript(() => {
    (window as unknown as { __csp: string[] }).__csp = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      (window as unknown as { __csp: string[] }).__csp.push(`${e.violatedDirective} blocked ${e.blockedURI || "inline"}`);
    });
  });
}
const violations = (page: Page) => page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);

test.describe("security headers", () => {
  test("pages send a strict, per-request CSP and hardening headers", async ({ request }) => {
    const a = await request.get("/");
    const b = await request.get("/");
    const csp = a.headers()["content-security-policy"];
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toBe(b.headers()["content-security-policy"]); // fresh nonce each request
    const h = a.headers();
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["x-frame-options"]).toBe("DENY");
    expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(h["permissions-policy"]).toContain("camera=()");
    expect(h["x-powered-by"]).toBeUndefined();
  });

  test("API responses get the hardening headers too", async ({ request }) => {
    const h = (await request.get("/api/health")).headers();
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["x-frame-options"]).toBe("DENY");
  });

  test("the whole jam flow runs with zero CSP violations", async ({ browser }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    const friend = await signIn(browser, testInfo, "friend");
    await watchCsp(host.page);
    await watchCsp(friend.page);

    await host.page.goto("/");
    const { inviteCode } = await createLobby(host, "E2E CSP");
    await joinWithCode(friend, inviteCode);
    await fakeSpotify(host, { trackUri: "spotify:track:AAA", positionMs: 0, isPlaying: true });
    await host.page.getByRole("button", { name: "Go Live" }).click();
    await friend.page.getByRole("button", { name: /Listen along/ }).click({ timeout: 15_000 });
    await expect(friend.page.getByTestId("follow-status")).toHaveAttribute("data-phase", "in-sync", { timeout: 20_000 });
    await friend.page.getByLabel("Search for a song to add").fill("csp");
    await friend.page.getByRole("button", { name: "Search", exact: true }).click();
    await friend.page.getByRole("button", { name: "Add Track CSP", exact: true }).click();
    await expect(host.page.getByTestId("locked-in")).toContainText("Track CSP", { timeout: 15_000 });

    expect(await violations(host.page)).toEqual([]);
    expect(await violations(friend.page)).toEqual([]);
    await host.context.close();
    await friend.context.close();
  });
});

test.describe("data minimisation and safe errors", () => {
  const admin = () =>
    import("@supabase/supabase-js").then(({ createClient }) =>
      createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } }),
    );
  async function userId(name: string) {
    const { data } = await (await admin()).auth.admin.listUsers({ perPage: 1000 });
    return data.users.find((u) => u.email === `e2e-${name}@turntide.test`)?.id;
  }

  test("logging out deletes the stored Spotify tokens", async ({ browser }, testInfo) => {
    const user = await signIn(browser, testInfo, "logout");
    const id = await userId(user.name);
    const db = await admin();
    expect((await db.from("spotify_tokens").select("user_id").eq("user_id", id!)).data).toHaveLength(1);
    await user.page.goto("/");
    await user.page.getByRole("button", { name: "Log out" }).click();
    await expect(user.page.getByRole("link", { name: "Log in with Spotify" })).toBeVisible();
    expect((await db.from("spotify_tokens").select("user_id").eq("user_id", id!)).data).toHaveLength(0);
    await user.context.close();
  });

  test("a user can delete their account and all their data", async ({ browser }, testInfo) => {
    const user = await signIn(browser, testInfo, "deleteme");
    await createLobby(user, "E2E Delete Me");
    const id = await userId(user.name);
    await user.page.goto("/");
    await user.page.getByText("Delete my account and data").click();
    await user.page.getByLabel("Type DELETE to confirm").fill("DELETE");
    await user.page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(user.page.getByTestId("notice")).toContainText("Your account and all your data were deleted");
    const db = await admin();
    expect(await userId(user.name)).toBeUndefined();
    expect((await db.from("profiles").select("id").eq("id", id!)).data).toHaveLength(0);
    expect((await db.from("lobbies").select("id").eq("host_id", id!)).data).toHaveLength(0);
    await user.context.close();
  });

  test("unknown pages show a friendly 404 without internals", async ({ page }) => {
    const res = await page.goto("/definitely-not-a-page");
    expect(res?.status()).toBe(404);
    await expect(page.getByText("Page not found")).toBeVisible();
  });

  test("users can't call the server-only suggestion function directly", async ({ request }) => {
    const res = await request.post(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/rpc/suggest_song_for`, {
      headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, "Content-Type": "application/json" },
      data: { p_user: "00000000-0000-4000-8000-000000000000", target_lobby_id: "00000000-0000-4000-8000-000000000000", uri: "spotify:track:X", name: "fake", artist_names: "fake", art_url: "https://evil.example/pixel.png", duration: 1 },
    });
    expect(res.ok()).toBeFalsy();
  });
});
