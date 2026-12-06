import { expect, type Browser, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { createServerClient } from "@supabase/ssr";

export interface TestUser {
  name: string;
  spotifyToken: string;
  context: BrowserContext;
  page: Page;
}

// Unique, valid user names per test run: e2e-<role>-<project>-<random>.
export function userName(role: string, testInfo: TestInfo) {
  const project = testInfo.project.name === "chromium" ? "cr" : "ms";
  return `${role}-${project}-${process.env.E2E_RUN_ID ?? "x"}${Math.random().toString(36).slice(2, 6)}`;
}

// Signs a fresh user in through the test-only auth route (Spotify OAuth can't be automated).
export async function signIn(browser: Browser, testInfo: TestInfo, role: string, opts: { product?: "premium" | "free" } = {}): Promise<TestUser> {
  const context = await browser.newContext({ ...testInfo.project.use });
  const name = userName(role, testInfo);
  const res = await context.request.post("/api/e2e-auth", { data: { name, product: opts.product ?? "premium" } });
  expect(res.ok(), `e2e sign-in failed: ${await res.text()}`).toBeTruthy();
  const { spotifyToken } = await res.json();
  const page = await context.newPage();
  return { name, spotifyToken, context, page };
}

export async function createLobby(user: TestUser, lobbyName: string): Promise<{ lobbyUrl: string; inviteCode: string }> {
  await user.page.goto("/");
  await user.page.getByLabel("Create a lobby").fill(lobbyName);
  await user.page.getByRole("button", { name: "Create" }).click();
  await expect(user.page.getByTestId("lobby-name")).toHaveText(lobbyName);
  const inviteCode = (await user.page.getByTestId("invite-code").textContent())!.trim();
  return { lobbyUrl: user.page.url(), inviteCode };
}

export async function joinWithCode(user: TestUser, code: string) {
  await user.page.goto(`/join/${code}`);
  await user.page.getByRole("button", { name: "Join" }).click();
}

export interface FakePlayerState {
  deviceActive: boolean;
  activeDeviceId: string | null;
  extraDevices: Array<{ id: string; name: string; type: string }>;
  trackUri: string | null;
  positionMs: number;
  isPlaying: boolean;
  queue: string[];
  calls: { getPlayer: number; commands: string[] };
}

// Drive / inspect a user's fake Spotify player (test-only API).
export async function fakeSpotify(user: TestUser, state?: Partial<Omit<FakePlayerState, "calls">>): Promise<FakePlayerState> {
  const res = await user.context.request.post("/api/e2e-spotify/control", {
    data: { token: user.spotifyToken, action: state ? "set" : "get", state },
  });
  expect(res.ok()).toBeTruthy();
  return res.json();
}

// The Data API as this signed-in user, bypassing the app (what an attacker would do).
export async function apiAs(user: TestUser) {
  const cookies = await user.context.cookies();
  return createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    cookies: { getAll: () => cookies.map(({ name, value }) => ({ name, value })), setAll: () => {} },
  });
}
