import { expect, test } from "@playwright/test";

// /setup on the test deployment: local Supabase has email login ON and Spotify
// OFF, so setup is "incomplete" and details are shown to anyone.
test.describe("/setup page (self-host checklist)", () => {
  test("shows live checks and the exact values to paste", async ({ page }) => {
    await page.goto("/setup");
    await expect(page.getByRole("heading", { name: "Set up your Turntide" })).toBeVisible();
    await expect(page.getByTestId("check-env")).toHaveAttribute("data-status", "ok");
    await expect(page.getByTestId("check-schema")).toHaveAttribute("data-status", "ok");
    await expect(page.getByTestId("check-secret-key")).toHaveAttribute("data-status", "ok");
    // Test Supabase has Spotify off and email on, so these must be flagged.
    await expect(page.getByTestId("check-spotify-provider")).toHaveAttribute("data-status", "fail");
    await expect(page.getByTestId("check-email-off")).toHaveAttribute("data-status", "fail");
    await expect(page.getByTestId("check-email-off")).toContainText("turn it off");
    await expect(page.getByTestId("spotify-redirect-uri")).toHaveText(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/callback`);
    await expect(page.getByTestId("supabase-redirect-url")).toHaveText(/\/\*\*$/);
  });

  test("never reveals secret values", async ({ page }) => {
    await page.goto("/setup");
    const html = await page.content();
    for (const secret of [process.env.SUPABASE_SECRET_KEY!, process.env.TOKEN_ENC_KEY!, process.env.SPOTIFY_CLIENT_SECRET!]) {
      expect(html).not.toContain(secret);
    }
  });

  test("footer says Turntide isn't affiliated with Spotify", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("isn't affiliated with or endorsed by Spotify")).toBeVisible();
  });
});
