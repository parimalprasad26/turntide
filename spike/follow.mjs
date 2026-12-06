// Follow loop: make the follower's Spotify mirror the host's, and measure how well it works.
//
//   npm run spike:follow -- --label normal --minutes 5
//
// Options:
//   --label      scenario name in the results file (normal, skip, seek, pause, locked, background)
//   --minutes    how long to run (default 5). Ctrl+C stops early and still prints the summary.
//   --interval   ms between checks (default 3000)
//   --threshold  ms of drift tolerated before seeking (default 1500)
//   --lead       starting guess for command latency in ms (default 400; it self-tunes)
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { getDevices, getPlayer, loadRole, pause, play, seek } from "./lib.mjs";
import { decideAction, summarize, updateLead } from "./sync-math.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith("--") ? [...acc, [a.slice(2), arr[i + 1]]] : acc), []),
);
const label = args.label ?? "normal";
const minutes = Number(args.minutes ?? 5);
const intervalMs = Number(args.interval ?? 3000);
const thresholdMs = Number(args.threshold ?? 1500);
let leadMs = Number(args.lead ?? 400);

const host = loadRole("host").profile;
const follower = loadRole("follower").profile;
if (host?.id && host.id === follower?.id) {
  console.error("Host and follower are the same Spotify account. One account can only play on one device at a time. Log in the follower with a different account.");
  process.exit(1);
}

const samples = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (ms) => (ms == null ? "   -   " : `${ms >= 0 ? "+" : ""}${ms}ms`.padStart(8));
let lastCommand = null; // { type, trackUri } so the next tick can tune the lead
let stopping = false;

async function tick() {
  const t = Date.now();
  const [h, f] = await Promise.all([getPlayer("host"), getPlayer("follower")]);
  const now = Date.now();
  const sample = { t: new Date(t).toISOString(), label, hostRttMs: h.rttMs, followerRttMs: f.rttMs, leadMs };
  sample.hostTrack = h.state?.trackName ?? "";
  sample.hostPlaying = h.state?.isPlaying ?? false;
  sample.followerDevice = f.state?.device?.name ?? "";
  sample.followerDeviceType = f.state?.device?.type ?? "";

  const decision = decideAction({ host: h.state, follower: f.state, now, thresholdMs, leadMs });
  sample.action = decision.type;
  sample.reason = decision.reason;
  if (typeof decision.driftMs === "number") sample.driftMs = decision.driftMs;

  // Self-tune the lead using the first drift reading after a play/seek on the same track.
  if (lastCommand && typeof decision.driftMs === "number" && f.state?.trackUri === lastCommand.trackUri) {
    leadMs = updateLead(leadMs, decision.driftMs);
    lastCommand = null;
  }

  let r = null;
  try {
    if (decision.type === "pause") r = await pause("follower");
    if (decision.type === "seek") r = await seek("follower", decision.positionMs);
    if (decision.type === "play") {
      let deviceId;
      if (!f.state) {
        // No active device: wake the first available one (e.g. the friend's phone with Spotify open).
        const devices = await getDevices("follower");
        const d = devices.find((x) => !x.is_restricted);
        deviceId = d?.id;
        sample.followerDevice = d ? `${d.name} (woken)` : "NONE";
        if (!d) sample.error = "no-device";
      }
      if (!sample.error) r = await play("follower", { uri: h.state.trackUri, positionMs: decision.positionMs, deviceId });
    }
  } catch (e) {
    sample.error = `exception:${e.message}`;
  }
  if (r) {
    sample.commandStatus = r.status;
    sample.commandRttMs = r.rttMs;
    if (r.status >= 300) sample.error = String(r.status);
    else if (decision.type !== "pause") lastCommand = { type: decision.type, trackUri: h.state.trackUri };
  }
  samples.push(sample);

  const icon = sample.error ? "❌" : decision.type === "none" ? (sample.driftMs != null ? "✅" : "· ") : "🔧";
  console.log(
    `${icon} ${new Date(t).toLocaleTimeString()}  drift ${fmt(sample.driftMs)}  ${decision.type.padEnd(5)} ${decision.reason.padEnd(16)}` +
      `lead ${String(leadMs).padStart(4)}ms  ${sample.hostTrack.slice(0, 28).padEnd(28)}  → ${sample.followerDevice}` +
      (sample.error ? `  [${sample.error}]` : ""),
  );
}

function report() {
  const s = summarize(samples, thresholdMs);
  const dir = join(dirname(fileURLToPath(import.meta.url)), "results");
  mkdirSync(dir, { recursive: true });
  const cols = ["t", "label", "hostTrack", "hostPlaying", "followerDevice", "followerDeviceType", "driftMs", "action", "reason", "leadMs", "commandStatus", "commandRttMs", "hostRttMs", "followerRttMs", "error"];
  const csv = [cols.join(","), ...samples.map((x) => cols.map((c) => JSON.stringify(x[c] ?? "")).join(","))].join("\n");
  const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${label}.csv`);
  writeFileSync(file, csv);

  console.log("\n──────── S0 summary ────────");
  console.log(`Scenario:           ${label}`);
  console.log(`Ticks:              ${s.ticks} (drift measured on ${s.driftSamples})`);
  console.log(`Median drift:       ${s.medianDriftMs ?? "-"} ms`);
  console.log(`p90 drift:          ${s.p90DriftMs ?? "-"} ms`);
  console.log(`Within ${thresholdMs} ms:     ${s.pctWithinThreshold ?? "-"}%`);
  console.log(`Commands sent:      ${JSON.stringify(s.commands)}`);
  console.log(`Errors:             ${JSON.stringify(s.errors)}`);
  console.log(`Final lead:         ${leadMs} ms`);
  console.log(`Verdict:            ${s.driftSamples === 0 ? "NO DATA (was the host playing?)" : s.go ? "✅ GO (≥90% within threshold)" : "❌ NO-GO"}`);
  console.log(`Raw data:           ${file}`);
}

process.on("SIGINT", () => {
  if (stopping) process.exit(1);
  stopping = true;
});

console.log(`Host: ${host?.name}   Follower: ${follower?.name}   Scenario: ${label}   ${minutes} min, every ${intervalMs} ms, threshold ${thresholdMs} ms`);
console.log("Start playing something on the host account. Ctrl+C to stop early.\n");

const end = Date.now() + minutes * 60_000;
while (!stopping && Date.now() < end) {
  const started = Date.now();
  try {
    await tick();
  } catch (e) {
    samples.push({ t: new Date().toISOString(), label, error: `exception:${e.message}` });
    console.log(`❌ ${e.message}`);
  }
  await sleep(Math.max(0, intervalMs - (Date.now() - started)));
}
report();
