import { expect, test } from "@playwright/test";
import { createLobby, joinWithCode, signIn } from "./helpers";

test.describe("signed out", () => {
  test("landing page offers Spotify login", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("link", { name: "Log in with Spotify" })).toHaveAttribute("href", "/auth/login?next=%2F");
  });

  test("invite link asks to log in and returns to the invite", async ({ page }) => {
    await page.goto("/join/abcd2345wxyz");
    await expect(page.getByText("You're invited")).toBeVisible();
    await expect(page.getByRole("link", { name: "Log in with Spotify" })).toHaveAttribute(
      "href",
      "/auth/login?next=%2Fjoin%2Fabcd2345wxyz",
    );
  });

  test("lobby page redirects to login", async ({ page }) => {
    // The page streams, so Next performs this redirect in the browser rather
    // than with a 3xx. Stub the login route so we don't leave for Spotify.
    await page.route("**/auth/login**", (route) => route.fulfill({ body: "login stub" }));
    await page.goto("/lobby/00000000-0000-4000-8000-000000000000");
    await expect(page).toHaveURL(/\/auth\/login\?next=%2Flobby%2F00000000-0000-4000-8000-000000000000/);
  });

  test("login goes to Spotify via Supabase (no redirect loop)", async ({ page }, testInfo) => {
    const res = await page.request.get("/auth/login?next=%2Fjoin%2Fabc", { maxRedirects: 0 });
    expect(res.status()).toBe(307);
    const location = new URL(res.headers()["location"]);
    expect(location.origin).toBe(new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).origin);
    expect(location.pathname).toBe("/auth/v1/authorize");
    expect(location.searchParams.get("provider")).toBe("spotify");
    expect(location.searchParams.get("scopes")).toContain("user-modify-playback-state");
    expect(location.searchParams.get("redirect_to")).toBe(`${testInfo.project.use.baseURL}/auth/callback?next=%2Fjoin%2Fabc`);
  });

  test("first-time login explains the confirmation email", async ({ page }) => {
    await page.goto("/auth/callback?error=access_denied&error_code=provider_email_needs_verification&next=%2F");
    await expect(page.getByTestId("error")).toContainText("emailed a confirmation link");
  });

  test("health check (daily keep-alive cron) reports the database is reachable", async ({ request }) => {
    const res = await request.get("/api/health");
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test("logout is POST-only", async ({ page }) => {
    const res = await page.request.get("/auth/logout");
    expect(res.status()).toBe(405);
  });
});

test.describe("lobbies", () => {
  test("host creates a lobby; friend joins with the code; both see each other online", async ({ browser }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    const friend = await signIn(browser, testInfo, "friend");

    const { inviteCode } = await createLobby(host, "E2E Friday Jam");
    expect(inviteCode).toMatch(/^[23456789abcdefghjkmnpqrstuvwxyz]{12}$/);

    await joinWithCode(friend, inviteCode);
    await expect(friend.page.getByTestId("lobby-name")).toHaveText("E2E Friday Jam");

    for (const user of [host, friend]) {
      const members = user.page.getByTestId("member");
      await expect(members).toHaveCount(2);
      // Presence: both dots go green.
      await expect(user.page.locator('[data-testid="member"][data-online="true"]')).toHaveCount(2, { timeout: 20_000 });
    }

    // The lobby shows up on the friend's home page.
    await friend.page.goto("/");
    await expect(friend.page.getByTestId("lobby-list")).toContainText("E2E Friday Jam");

    await host.context.close();
    await friend.context.close();
  });

  test("wrong code shows an error", async ({ browser }, testInfo) => {
    const user = await signIn(browser, testInfo, "guesser");
    await joinWithCode(user, "zzzzzzzzzzzz");
    await expect(user.page.getByTestId("error")).toContainText("No lobby found");
    await user.context.close();
  });

  test("join attempts are rate limited after 10 wrong codes", async ({ browser }, testInfo) => {
    const user = await signIn(browser, testInfo, "bruteforce");
    await user.page.goto("/");
    const input = user.page.getByLabel("Join with an invite code or link");
    for (let i = 0; i < 10; i++) {
      await input.fill(`wrongcode${String(i).padStart(3, "a")}`);
      // Wait for each server action to finish. The error text from the previous
      // attempt is already on screen, so asserting on it alone would race ahead.
      await Promise.all([
        user.page.waitForResponse((r) => r.request().method() === "POST" && r.request().headers()["next-action"] !== undefined),
        user.page.getByRole("button", { name: "Join" }).click(),
      ]);
      await expect(user.page.getByTestId("error")).toContainText("No lobby found");
    }
    await input.fill("wrongcodexyz");
    await user.page.getByRole("button", { name: "Join" }).click();
    await expect(user.page.getByTestId("error")).toContainText("Too many wrong codes");
    await user.context.close();
  });

  test("non-member cannot see a lobby", async ({ browser }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    const stranger = await signIn(browser, testInfo, "stranger");
    const { lobbyUrl } = await createLobby(host, "E2E Private");

    await stranger.page.goto(lobbyUrl);
    await expect(stranger.page.getByTestId("no-access")).toBeVisible();
    await expect(stranger.page.getByText("E2E Private")).toHaveCount(0);

    await host.context.close();
    await stranger.context.close();
  });

  test("host removes a member: they're kicked out and can't rejoin", async ({ browser }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    const friend = await signIn(browser, testInfo, "friend");
    const { lobbyUrl, inviteCode } = await createLobby(host, "E2E Kick");
    await joinWithCode(friend, inviteCode);
    await expect(friend.page.getByTestId("lobby-name")).toHaveText("E2E Kick");
    await expect(friend.page.getByTestId("connection")).toHaveText("● Connected", { timeout: 20_000 });

    await host.page.reload();
    await expect(host.page.getByTestId("connection")).toHaveText("● Connected", { timeout: 20_000 });
    await host.page.getByRole("button", { name: /^Remove E2E friend/ }).click();
    await expect(host.page.getByTestId("member")).toHaveCount(1);

    // Kicked live via broadcast.
    await expect(friend.page).toHaveURL(/\/\?notice=removed/, { timeout: 20_000 });
    // Direct access is blocked by RLS.
    await friend.page.goto(lobbyUrl);
    await expect(friend.page.getByTestId("no-access")).toBeVisible();
    // Re-joining with the code is refused.
    await joinWithCode(friend, inviteCode);
    await expect(friend.page.getByTestId("error")).toContainText("removed you");

    await host.context.close();
    await friend.context.close();
  });

  test("resetting the invite code kills the old link", async ({ browser }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    const latecomer = await signIn(browser, testInfo, "late");
    const { inviteCode: oldCode } = await createLobby(host, "E2E Reset");

    await host.page.getByRole("button", { name: "Reset invite code" }).click();
    await expect(host.page.getByTestId("invite-code")).not.toHaveText(oldCode);
    const newCode = (await host.page.getByTestId("invite-code").textContent())!.trim();

    await joinWithCode(latecomer, oldCode);
    await expect(latecomer.page.getByTestId("error")).toContainText("No lobby found");
    await joinWithCode(latecomer, newCode);
    await expect(latecomer.page.getByTestId("lobby-name")).toHaveText("E2E Reset");

    await host.context.close();
    await latecomer.context.close();
  });

  test("member leaves; host can't leave but can delete", async ({ browser }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    const friend = await signIn(browser, testInfo, "friend");
    const { inviteCode } = await createLobby(host, "E2E Leave");
    await joinWithCode(friend, inviteCode);

    await friend.page.getByRole("button", { name: "Leave lobby" }).click();
    await expect(friend.page).toHaveURL(/\/\?notice=left/);

    await expect(host.page.getByRole("button", { name: "Leave lobby" })).toHaveCount(0);
    await host.page.getByRole("button", { name: "Delete lobby" }).click();
    await host.page.getByRole("button", { name: "Yes, delete it" }).click();
    await expect(host.page).toHaveURL(/\/\?notice=deleted/);
    await expect(host.page.getByText("No lobbies yet")).toBeVisible();

    await host.context.close();
    await friend.context.close();
  });

  test("non-Premium members get a badge", async ({ browser }, testInfo) => {
    const host = await signIn(browser, testInfo, "host");
    const free = await signIn(browser, testInfo, "free", { product: "free" });
    const { inviteCode } = await createLobby(host, "E2E Premium");
    await joinWithCode(free, inviteCode);
    await expect(free.page.getByTestId("member").filter({ hasText: "E2E free" })).toContainText("Needs Premium");
    await host.context.close();
    await free.context.close();
  });
});

test.describe("database security (RLS)", () => {
  const url = () => process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const key = () => process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
  test("anonymous clients read nothing", async ({ request }) => {
    for (const table of ["lobbies", "lobby_members", "profiles"]) {
      const res = await request.get(`${url()}/rest/v1/${table}?select=*`, { headers: { apikey: key() } });
      const body = await res.json();
      expect(Array.isArray(body) ? body : [], `${table} leaked to anon`).toHaveLength(0);
    }
  });

  test("server-only tables are not exposed", async ({ request }) => {
    for (const table of ["spotify_tokens", "join_attempts"]) {
      const res = await request.get(`${url()}/rest/v1/${table}?select=*`, { headers: { apikey: key() } });
      expect(res.ok(), `${table} readable by anon`).toBeFalsy();
    }
  });

  test("anonymous clients can't call lobby functions", async ({ request }) => {
    const res = await request.post(`${url()}/rest/v1/rpc/join_lobby`, {
      headers: { apikey: key(), "Content-Type": "application/json" },
      data: { code: "abcd2345wxyz" },
    });
    expect(res.ok()).toBeFalsy();
  });
});
