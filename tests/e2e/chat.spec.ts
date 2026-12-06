import { expect, test, type Browser, type TestInfo } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { createServerClient } from "@supabase/ssr";
import { createLobby, joinWithCode, signIn, type TestUser } from "./helpers";

const admin = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } });

// The Data API as this signed-in user, bypassing the app (what an attacker would do).
async function apiAs(user: TestUser) {
  const cookies = await user.context.cookies();
  return createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    cookies: { getAll: () => cookies.map(({ name, value }) => ({ name, value })), setAll: () => {} },
  });
}

async function lobbyWithFriend(browser: Browser, testInfo: TestInfo, name: string) {
  const host = await signIn(browser, testInfo, "host");
  const friend = await signIn(browser, testInfo, "friend");
  const { inviteCode, lobbyUrl } = await createLobby(host, name);
  await joinWithCode(friend, inviteCode);
  await expect(friend.page.getByTestId("lobby-name")).toHaveText(name);
  for (const u of [host, friend]) {
    await expect(u.page.getByTestId("connection")).toHaveText("● Connected", { timeout: 20_000 });
    await expect(u.page.getByTestId("chat-empty")).toBeVisible({ timeout: 15_000 });
  }
  return { host, friend, lobbyId: lobbyUrl.split("/").pop()! };
}

async function say(user: TestUser, text: string) {
  await user.page.getByLabel("Message", { exact: true }).fill(text);
  await user.page.getByRole("button", { name: "Send", exact: true }).click();
}
const message = (user: TestUser, text: string) => user.page.getByTestId("chat-message").filter({ hasText: text });

test.describe("live chat", () => {
  test("messages go both ways live and survive a reload", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E Chat");
    await say(friend, "hello from friend");
    await expect(message(friend, "hello from friend")).toContainText("You");
    await expect(message(host, "hello from friend")).toContainText("E2E friend", { timeout: 15_000 });
    await say(host, "hello from host");
    await expect(message(friend, "hello from host")).toBeVisible({ timeout: 15_000 });
    await expect(friend.page.getByTestId("chat-message")).toHaveCount(2); // no duplicates

    await friend.page.reload();
    await expect(friend.page.getByTestId("chat-message")).toHaveCount(2, { timeout: 15_000 });
    await host.context.close();
    await friend.context.close();
  });

  test("shows who is typing, and stops when they send", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E Typing");
    await expect(host.page.getByTestId("member")).toHaveCount(2, { timeout: 15_000 });
    const input = friend.page.getByLabel("Message", { exact: true });
    // Keep typing until the host sees it.
    await expect(async () => {
      await input.pressSequentially("a");
      await expect(host.page.getByTestId("typing")).toContainText("is typing…", { timeout: 2_500 });
    }).toPass({ timeout: 20_000 });
    await friend.page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(host.page.getByTestId("typing")).toHaveText("", { timeout: 10_000 });
    await host.context.close();
    await friend.context.close();
  });

  test("HTML is shown as plain text, never run", async ({ browser }, testInfo) => {
    const { host, friend } = await lobbyWithFriend(browser, testInfo, "E2E ChatXss");
    const payload = `<img src=x onerror="window.__xss=1"><a href="javascript:alert(1)">x</a>`;
    await say(friend, payload);
    await expect(message(host, payload)).toBeVisible({ timeout: 15_000 });
    await expect(host.page.getByTestId("chat-log").locator("img, a")).toHaveCount(0);
    expect(await host.page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    await host.context.close();
    await friend.context.close();
  });

  test("deleting wipes the text: authors delete their own, the host deletes any", async ({ browser }, testInfo) => {
    const { host, friend, lobbyId } = await lobbyWithFriend(browser, testInfo, "E2E ChatDelete");
    await say(host, "host words");
    await expect(message(friend, "host words")).toBeVisible({ timeout: 15_000 });
    await expect(message(friend, "host words").getByRole("button")).toHaveCount(0);

    // Going around the UI doesn't help either.
    const api = await apiAs(friend);
    const { data: rows } = await api.from("chat_messages").select("id").eq("lobby_id", lobbyId);
    expect(rows).toHaveLength(1);
    expect((await api.rpc("delete_chat_message", { message_id: rows![0].id })).data).toEqual({ error: "forbidden" });

    await say(friend, "friend one");
    await message(friend, "friend one").getByRole("button", { name: "Delete your message" }).click();
    await expect(friend.page.getByText("Message deleted")).toHaveCount(1);
    await expect(host.page.getByText("Message deleted")).toHaveCount(1, { timeout: 15_000 });

    await say(friend, "friend two");
    await message(host, "friend two").getByRole("button", { name: /Delete message from/ }).click({ timeout: 15_000 });
    await expect(friend.page.getByText("Message deleted")).toHaveCount(2, { timeout: 15_000 });

    const { data } = await admin().from("chat_messages").select("body").eq("lobby_id", lobbyId);
    expect(data!.map((m) => m.body).sort()).toEqual(["", "", "host words"]);
    await host.context.close();
    await friend.context.close();
  });

  test("rate limit holds against parallel requests; bad messages are refused", async ({ browser }, testInfo) => {
    const { host, friend, lobbyId } = await lobbyWithFriend(browser, testInfo, "E2E ChatLimit");
    const api = await apiAs(friend);
    const send = async (text: string) => (await api.rpc("send_chat_message", { target_lobby_id: lobbyId, message: text })).data;

    for (const bad of ["", "   ", "​​", "x".repeat(501)]) expect(await send(bad)).toEqual({ error: "invalid_message" });
    expect((await send("a\n‮b")).message.body).toBe("a b"); // control and direction tricks removed
    expect((await send("👨‍👩‍👧 नमस्ते")).message.body).toBe("👨‍👩‍👧 नमस्ते");

    const results = await Promise.all(Array.from({ length: 15 }, (_, i) => send(`burst ${i}`)));
    expect(results.filter((r) => r.ok)).toHaveLength(8);
    expect(results.filter((r) => r.error === "chat_slow_down")).toHaveLength(7);

    // The UI explains it and keeps the text.
    await say(friend, "one too many");
    await expect(friend.page.getByTestId("error")).toContainText("very fast");
    await expect(friend.page.getByLabel("Message", { exact: true })).toHaveValue("one too many");
    await host.context.close();
    await friend.context.close();
  });

  test("outsiders, removed members and direct writes are blocked", async ({ browser }, testInfo) => {
    const { host, friend, lobbyId } = await lobbyWithFriend(browser, testInfo, "E2E ChatAccess");
    await say(host, "members only");
    await expect(message(friend, "members only")).toBeVisible({ timeout: 15_000 });
    const friendApi = await apiAs(friend);
    const { data: claims } = await friendApi.auth.getClaims();
    const friendId = claims!.claims.sub;

    // Even members can't write to the table or run the purge.
    expect((await friendApi.from("chat_messages").insert({ lobby_id: lobbyId, user_id: friendId, body: "forged" })).error).toBeTruthy();
    expect((await friendApi.from("chat_messages").update({ body: "edited" }).eq("lobby_id", lobbyId)).error).toBeTruthy();
    expect((await friendApi.rpc("purge_old_chat")).error).toBeTruthy();

    const { data: hostRow } = await admin().from("chat_messages").select("id").eq("lobby_id", lobbyId).single();
    const blocked = async (user: TestUser) => {
      const api = await apiAs(user);
      expect((await api.from("chat_messages").select("id").eq("lobby_id", lobbyId)).data).toEqual([]);
      expect((await api.rpc("send_chat_message", { target_lobby_id: lobbyId, message: "hi" })).data).toEqual({ error: "not_a_member" });
      expect((await api.rpc("delete_chat_message", { message_id: hostRow!.id })).data).toEqual({ error: "message_not_found" });
    };
    const outsider = await signIn(browser, testInfo, "outsider");
    await blocked(outsider);
    await admin().from("lobby_members").update({ removed_at: new Date().toISOString() }).eq("lobby_id", lobbyId).eq("user_id", friendId);
    await blocked(friend);

    const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!);
    expect((await anon.from("chat_messages").select("id")).error).toBeTruthy();
    expect((await anon.rpc("send_chat_message", { target_lobby_id: lobbyId, message: "hi" })).error).toBeTruthy();

    await host.context.close();
    await friend.context.close();
    await outsider.context.close();
  });

  test("messages older than 7 days are unreadable, then deleted by the daily job", async ({ browser, request }, testInfo) => {
    const { host, friend, lobbyId } = await lobbyWithFriend(browser, testInfo, "E2E ChatExpiry");
    const api = await apiAs(host);
    const hostId = (await api.auth.getClaims()).data!.claims.sub;
    const daysAgo = (d: number) => new Date(Date.now() - d * 24 * 3600 * 1000).toISOString();
    const { error } = await admin().from("chat_messages").insert([
      { lobby_id: lobbyId, user_id: hostId, body: "expired", created_at: daysAgo(7.1) },
      { lobby_id: lobbyId, user_id: hostId, body: "still here", created_at: daysAgo(6.9) },
    ]);
    expect(error).toBeNull();
    expect((await api.from("chat_messages").select("body").eq("lobby_id", lobbyId)).data).toEqual([{ body: "still here" }]);
    expect((await request.get("/api/health")).ok()).toBeTruthy();
    expect((await admin().from("chat_messages").select("body").eq("lobby_id", lobbyId)).data).toEqual([{ body: "still here" }]);
    await host.context.close();
    await friend.context.close();
  });
});
