// Log in one Spotify account as "host" or "follower".
//
//   npm run spike:login -- host
//   npm run spike:login -- follower
//
// Two ways to finish:
//  1. On this laptop: open the URL, approve, and the local server catches the redirect.
//  2. Friend on their own phone: send them the URL. After approving, their
//     browser shows a "can't connect to 127.0.0.1" page. That's expected.
//     They copy the full address from the address bar and send it back; paste it here.
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { authorizeUrl, exchangeCode, getMe, makePkce, saveTokens } from "./lib.mjs";

const role = process.argv[2];
if (!["host", "follower"].includes(role)) {
  console.error('Usage: npm run spike:login -- host|follower');
  process.exit(1);
}

const state = randomBytes(16).toString("hex");
const { verifier, challenge } = makePkce();
const url = authorizeUrl({ state, challenge });

let done = false;
async function finish(redirectedUrl) {
  if (done) return;
  let u;
  try {
    u = new URL(redirectedUrl.trim());
  } catch {
    console.error("That doesn't look like a URL. Paste the whole address from the browser bar.");
    return;
  }
  if (u.searchParams.get("error")) {
    console.error(`Spotify returned an error: ${u.searchParams.get("error")}`);
    process.exit(1);
  }
  if (u.searchParams.get("state") !== state) {
    console.error("State mismatch. This URL is from a different login attempt. Start again.");
    return;
  }
  done = true;
  try {
    const tok = await exchangeCode(u.searchParams.get("code"), verifier);
    saveTokens(role, tok);
    const me = await getMe(role);
    saveTokens(role, tok, { id: me.id, name: me.display_name, product: me.product });
    console.log(`\n✅ Logged in as ${role}: ${me.display_name} (${me.id}), plan: ${me.product}`);
    if (me.product !== "premium") console.warn("⚠️  This account is not Premium. Remote playback control will fail (403).");
  } catch (e) {
    console.error(`\n❌ ${e.message}`);
    console.error("If it says the user isn't registered, add their email under User Management in the Spotify dashboard.");
    process.exitCode = 1;
  }
  server.close();
  rl.close();
}

const server = createServer((req, res) => {
  if (!req.url.startsWith("/callback")) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end("<h2>Logged in. You can close this tab and go back to the terminal.</h2>");
  finish(`http://127.0.0.1:8888${req.url}`);
});
server.on("error", (e) => {
  if (e.code === "EADDRINUSE") console.warn("Port 8888 busy; only paste mode is available.");
  else throw e;
});
server.listen(8888, "127.0.0.1");

console.log(`\nLogging in as: ${role.toUpperCase()}\n`);
console.log("Open this URL (or send it to your friend):\n");
console.log(url);
console.log("\nWaiting for the redirect… or paste the full redirected URL here and press Enter:");

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => line.trim() && finish(line));
