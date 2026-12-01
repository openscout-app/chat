#!/usr/bin/env node
// bunx github:openscout-app/chat [--port 4804] [--no-open] [--no-vercel] [--slack] [--no-setup]
// bunx github:openscout-app/chat setup
// bunx github:openscout-app/chat connect board --team <team> --credential <ref>
// bunx github:openscout-app/chat connect slack --project <path>
// bunx github:openscout-app/chat status
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findBun, integrations, scoutSetup } from "../server/integrations.mjs";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const HELP = `Usage:
  scout-chat [--port <n>] [--no-open] [--no-vercel] [--slack] [--no-setup]
      Your rooms with your agents, at http://localhost:4804: channels, direct conversations, and
      Vercel Board rooms. Automatically starts Scout's local runtime if it isn't up yet.

  scout-chat setup
      Start Scout's runtime on this host if it isn't up (scout setup).

  scout-chat connect board (--team <team ID or slug> | --url <Board API URL>) --credential secret_cli:<entry> [--board <name>]
      Follow a Vercel Board. Each Board channel becomes a room here; store the Vercel token first
      with \`secret set <entry>\` (the token itself is never passed on the command line).

  scout-chat connect slack --project <path> [--agent <id>]
      Start Slack setup for a project's agent.

  scout-chat status
      Is the runtime up, can Chat post in your name, and which connections exist.`;

if (args.includes("--help") || args.includes("-h")) { console.log(HELP); process.exit(0); }
const fail = (m) => { console.error(`scout-chat: ${m}`); process.exit(1); };

// The shared Messages server uses the same Bun runtime as Scout. Re-exec before
// mutating SCOUT_RUNTIME_URL so the Bun child still knows whether the user passed
// an explicit runtime override (and runs zero-setup auto-start when they did not).
if (!process.versions.bun && (!args[0] || args[0].startsWith("-"))) {
  const bun = findBun();
  if (!bun) fail("Install Bun from https://bun.sh, then run Scout Chat again.");
  const child = spawn(bun, process.argv.slice(1), { stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => fail(error.message));
  child.on("exit", (code, signal) => process.exit(code ?? (signal === "SIGINT" ? 130 : 143)));
  await new Promise(() => {});
}

const rt = await import("../server/runtime.mjs");
const explicitRuntime = Boolean(process.env.SCOUT_RUNTIME_URL || process.env.OPENSCOUT_BROKER_URL);
process.env.SCOUT_RUNTIME_URL = await rt.launchRuntimeUrl();

async function ensureRuntime({ quietIfUp = false } = {}) {
  if (await rt.up()) {
    if (!quietIfUp) console.log("Scout's runtime is up on this host.");
    return true;
  }
  if (!findBun()) {
    console.log("Scout's runtime runs on Bun, which isn't on this host.\n" +
      "Install Bun (curl -fsSL https://bun.sh/install | bash), then run this again.");
    return false;
  }
  console.log("Starting Scout's local runtime (scout setup)…");
  if (scoutSetup() !== 0) {
    console.log("\nscout setup didn't finish. Run `scout doctor` to see why.");
    return false;
  }
  process.env.SCOUT_RUNTIME_URL = await rt.launchRuntimeUrl();
  return rt.up();
}

if (args[0] === "setup" || args[0] === "init") {
  process.exit((await ensureRuntime()) ? 0 : 1);
}

if (args[0] === "status") {
  const status = await rt.readiness();
  console.log(`Runtime:  ${status.runtime ? `up at ${status.runtime}` : "not answering (starts automatically on launch)"}`);
  console.log(`Posting:  ${status.canPost ? "in your name" : `off: ${status.why}`}`);
  const { board, slack } = await integrations.status();
  console.log(`Board:    ${board.message || "available on this host"}`);
  console.log(`Slack:    ${slack.message || "setup available on this host"}`);
  process.exit(0);
}

if (args[0] === "connect") {
  const what = args[1];
  if (what !== "board" && what !== "slack") fail("connect what? board or slack. See scout-chat --help.");
  try {
    const result = await integrations.connect(what, what === "board"
      ? { team: opt("--team"), url: opt("--url"), credential: opt("--credential"), board: opt("--board") }
      : { project: opt("--project"), agent: opt("--agent") });
    console.log(result.message);
    result.steps?.forEach((step, i) => console.log(`  ${i + 1}. ${step}`));
    if (result.warning) console.log(result.warning);
    process.exit(0);
  } catch (e) { fail(e.message); }
}

if (args[0] && !args[0].startsWith("-")) fail(`no command ${args[0]}. See scout-chat --help.`);

// Zero-setup default: start the local Scout runtime automatically if it isn't answering yet.
if (!args.includes("--no-setup") && !explicitRuntime && !(await rt.up())) {
  await ensureRuntime({ quietIfUp: true });
}

const features = {
  vercelBoard: !args.includes("--no-vercel"),
  slack: args.includes("--slack"),
};

// Align control-plane and support directories with Scout 0.6.1 (~/.openscout/control-plane
// + Application Support/OpenScout) when 0.6.2's ~/.openscout/state store does not exist yet.
function alignLocalScoutPaths() {
  const scoutHome = process.env.OPENSCOUT_HOME?.trim() || path.join(os.homedir(), ".openscout");
  const v2State = path.join(scoutHome, "state");
  if (!process.env.OPENSCOUT_CONTROL_HOME) {
    const v2Db = path.join(v2State, "control-plane", "control-plane.sqlite");
    const v1Db = path.join(scoutHome, "control-plane", "control-plane.sqlite");
    if (!fs.existsSync(v2Db) && fs.existsSync(v1Db)) {
      process.env.OPENSCOUT_CONTROL_HOME = path.join(scoutHome, "control-plane");
    }
  }
  if (!process.env.OPENSCOUT_SUPPORT_DIRECTORY && !process.env.OPENSCOUT_STATE_DIR) {
    const legacySupport = process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support", "OpenScout")
      : path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "openscout");
    if (!fs.existsSync(path.join(v2State, "settings.json")) && fs.existsSync(path.join(legacySupport, "settings.json"))) {
      process.env.OPENSCOUT_SUPPORT_DIRECTORY = legacySupport;
    }
  }
}

// Pin the runtime selected at launch so reuse and subsequent API calls agree.
alignLocalScoutPaths();
process.env.OPENSCOUT_BROKER_INTERNAL_URL = process.env.SCOUT_RUNTIME_URL;
const { serve } = await import("../server/serve.mjs");
const { portOptions, start } = await import("../server/local.mjs");
try {
  const result = await start({
    ...portOptions(args, process.env.SCOUT_CHAT_PORT),
    serve: (port) => serve(port, { features }),
  });
  console.log(result.reused ? `Scout Chat is already running at ${result.url}` : `Scout Chat: ${result.url}`);
  if (!args.includes("--no-open") && process.platform === "darwin") execFile("open", [result.url], () => {});
  if (result.reused) process.exit(0);
  const status = await rt.readiness();
  if (!status.runtime) console.log("Scout's runtime isn't answering yet. Run `scout doctor` to check why.");
  else if (!status.canPost) console.log(`Posting off: ${status.why}.`);
} catch (e) { fail(e.message); }
