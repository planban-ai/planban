#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePlanbanRuntime } from "./runtime-root.mjs";
import {
  boardUrl, isPortOpen, monotonicMs, SERVICE_REFUSED_EXIT, SERVICE_TIMEOUT_EXIT, ServiceRefusal, ServiceTimeout, startupBudget,
  statusFor, unavailableStatus, verifiedWebSurface, verifyWebSurface,
} from "./local-service.mjs";
import { ensureRuntimeDependencies } from "./runtime-dependencies.mjs";

// Only this launcher receives the opening deadline. The server and its
// future update restarts get independent lifetimes.
let deadline = Infinity;
function timeLeft(limit = Infinity) {
  const ms = Math.min(limit, deadline - monotonicMs());
  if (!(ms > 0)) throw new ServiceTimeout("Planban launch timed out. Try again.");
  return ms;
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(scriptDir, "..");
export function resolveRuntimeRoot() {
  return resolvePlanbanRuntime(pluginRoot);
}

function parseArgs(argv) {
  const options = {
    cwd: process.cwd(),
    port: 4317,
    open: false,
    demo: false,
    tutorial: false,
    noVite: false,
    vite: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--cwd") {
      options.cwd = argv[++index] ?? options.cwd;
    } else if (arg === "--port") {
      options.port = Number(argv[++index] ?? options.port);
    } else if (arg === "--launch-deadline-ms") {
      deadline = Number(argv[++index]);
    } else if (arg === "--open") {
      options.open = true;
    } else if (arg === "--demo") {
      options.demo = true;
    } else if (arg === "--tutorial") {
      options.tutorial = true;
      options.demo = true;
    } else if (arg === "--no-vite") {
      options.noVite = true;
    } else if (arg === "--vite") {
      options.vite = true;
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!Number.isInteger(options.port) || options.port <= 0) {
    throw new Error("--port must be a positive integer");
  }
  return options;
}

function printHelp() {
  process.stdout.write(`Launch the local Planban board.

Usage:
  node plugins/planban/scripts/launch-planban.mjs --cwd /path/to/repo [--port 4317] [--open] [--no-vite|--vite]
  node plugins/planban/scripts/launch-planban.mjs --demo [--port 4317] [--open] [--no-vite|--vite]
  node plugins/planban/scripts/launch-planban.mjs --tutorial [--port 4317] [--open] [--no-vite|--vite]

Options:
  --cwd <path>   Repository with .planban/project.json. Defaults to the current directory.
  --demo         Create or reuse the Planban Demo board and launch it.
  --tutorial     Create or reuse the demo board and launch the first-run tutorial.
  --port <port>  Local port to use. Defaults to 4317.
  --open         Open the board URL with the OS URL handler after the server is ready.
  --no-vite      Serve the built web bundle instead of Vite middleware.
  --vite         Force Vite middleware even when a built web bundle exists.
`);
}

export function launchLogPath(port) {
  if (process.env.PLANBAN_LAUNCH_LOG_FILE) return resolve(process.env.PLANBAN_LAUNCH_LOG_FILE);
  const planbanHome = process.env.PLANBAN_HOME ? resolve(process.env.PLANBAN_HOME) : join(homedir(), ".planban");
  return join(planbanHome, "logs", `launch-${port}.log`);
}

function launchLogTail(path) {
  try {
    const contents = readFileSync(path, "utf8").trim();
    return contents ? contents.slice(-4000) : "";
  } catch {
    return "";
  }
}

async function waitForDetachedServer({ baseUrl, child, cwd, logPath, timeoutMs = 15000 }) {
  const remaining = startupBudget(timeLeft(timeoutMs));
  let healthyChecks = 0;
  let spawnError = null;
  child.once("error", (error) => {
    spawnError = error;
  });

  while (true) {
    if (spawnError || child.exitCode !== null || child.signalCode !== null) {
      const exitSummary = spawnError?.message ?? (
        child.signalCode ? `terminated by ${child.signalCode}` : `exited with code ${child.exitCode}`
      );
      const log = launchLogTail(logPath);
      throw new Error(`Detached Planban server ${exitSummary}.${log ? ` Server log: ${log}` : ` See ${logPath}.`}`);
    }

    try {
      const status = await statusFor(baseUrl, remaining());
      const url = await boardUrl(baseUrl, status, cwd, remaining());
      await verifyWebSurface(url, remaining());
      remaining();
      if (++healthyChecks >= 2) return { status, url };
    } catch (error) {
      unavailableStatus(error);
      healthyChecks = 0;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, Math.min(150, remaining())));
  }
}

function listenerPids(port) {
  if (process.platform === "win32") return [];
  const result = spawnSync("lsof", [`-tiTCP:${port}`, "-sTCP:LISTEN"], {
    encoding: "utf8",
    timeout: timeLeft(5000),
  });
  timeLeft();
  if (result.error?.code === "ETIMEDOUT") throw new ServiceTimeout("Planban listener lookup timed out. Try again.");
  if (result.status !== 0) return [];
  return result.stdout
    .split(/\s+/u)
    .map((entry) => Number.parseInt(entry, 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

async function terminatePortListeners(port) {
  const pids = listenerPids(port);
  if (pids.length === 0) return false;
  for (const pid of pids) {
    timeLeft();
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // The process may already be gone.
    }
  }

  const started = monotonicMs();
  while (monotonicMs() - started < 3000) {
    if (!await isPortOpen(port, timeLeft(100))) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, timeLeft(100)));
  }

  for (const pid of pids) {
    timeLeft();
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process may already be gone.
    }
  }

  const killStarted = monotonicMs();
  while (monotonicMs() - killStarted < 1000) {
    if (!await isPortOpen(port, timeLeft(100))) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, timeLeft(100)));
  }
  return false;
}

function tutorialUrl(baseUrl) {
  return `${baseUrl}/tutorial?mode=first-run`;
}

function openUrl(url) {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "darwin"
    ? [url]
    : process.platform === "win32"
      ? ["/c", "start", "", url]
      : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.unref();
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const baseUrl = `http://127.0.0.1:${options.port}`;
  const runtimeRoot = resolveRuntimeRoot();
  const cliPath = resolve(runtimeRoot, "bin/planban.mjs");
  const hasBuiltWebBundle = existsSync(resolve(runtimeRoot, "dist/web/index.html"));
  const shouldUseBuiltBundle = options.noVite || (!options.vite && hasBuiltWebBundle);
  if (!existsSync(cliPath)) {
    throw new Error(`Planban CLI not found at ${cliPath}`);
  }
  timeLeft();
  await ensureRuntimeDependencies(runtimeRoot);

  let cwd = resolve(options.cwd);
  if (options.demo) {
    const demo = await new Promise((resolveDemo, rejectDemo) => {
      timeLeft();
      const child = spawn(process.execPath, [cliPath, "demo", "--output", "json"], {
        cwd: runtimeRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", rejectDemo);
      child.on("close", (code) => {
        if (code === 0) resolveDemo(JSON.parse(stdout));
        else rejectDemo(new Error(stderr || `Planban demo exited with code ${code}`));
      });
    });
    cwd = demo.cwd;
  }

  const existingStatus = await statusFor(baseUrl, timeLeft(5000)).catch(unavailableStatus);
  if (existingStatus) {
    const url = options.tutorial ? tutorialUrl(baseUrl) : await boardUrl(baseUrl, existingStatus, cwd, timeLeft(5000));
    if (await verifiedWebSurface(url, timeLeft(5000))) {
      timeLeft();
      if (options.open) openUrl(url);
      process.stdout.write(`Planban already running at ${url}\n`);
      return;
    }

    const restarted = await terminatePortListeners(options.port);
    if (!restarted) {
      throw new Error(
        `Planban is responding on ${baseUrl}, but its web bundle is unavailable. ` +
        `Stop the stale process on port ${options.port} or choose another Planban port.`,
      );
    }
  }

  if (await isPortOpen(options.port, timeLeft(750))) {
    throw new Error(`Port ${options.port} is in use, but what is listening there did not answer as Planban, so its identity is unverified. It may be a Planban that is busy or stuck. Try again, or choose a different Planban port.`);
  }

  const args = [cliPath, "serve", "--cwd", cwd, "--port", String(options.port)];
  if (shouldUseBuiltBundle) args.push("--no-vite");

  timeLeft();
  const logPath = launchLogPath(options.port);
  mkdirSync(dirname(logPath), { recursive: true });
  const logFd = openSync(logPath, "w");
  let child;
  try {
    timeLeft();
    child = spawn(process.execPath, args, {
      cwd: runtimeRoot,
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
  } finally {
    closeSync(logFd);
  }

  let ready;
  try {
    // The disposable cold verifier needs ownership even if readiness fails.
    // Keep this separate from the existing verified-PID handoff contract.
    if (process.env.PLANBAN_VERIFIER_SPAWN_PID_FILE && child.pid) {
      mkdirSync(dirname(process.env.PLANBAN_VERIFIER_SPAWN_PID_FILE), { recursive: true });
      writeFileSync(process.env.PLANBAN_VERIFIER_SPAWN_PID_FILE, String(child.pid), "utf8");
    }
    ready = await waitForDetachedServer({ baseUrl, child, cwd, logPath });
  } finally {
    // Failure to confirm readiness is not evidence of a stale listener.
    child.unref();
  }

  timeLeft();
  if (process.env.PLANBAN_RESTART_PID_FILE && child.pid) {
    mkdirSync(dirname(process.env.PLANBAN_RESTART_PID_FILE), { recursive: true });
    writeFileSync(process.env.PLANBAN_RESTART_PID_FILE, String(child.pid), "utf8");
  }

  const url = options.tutorial ? tutorialUrl(baseUrl) : ready.url;
  if (options.open) openUrl(url);
  process.stdout.write(`Planban started at ${url}\n`);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = error instanceof ServiceTimeout ? SERVICE_TIMEOUT_EXIT : error instanceof ServiceRefusal ? SERVICE_REFUSED_EXIT : 1;
  });
}
