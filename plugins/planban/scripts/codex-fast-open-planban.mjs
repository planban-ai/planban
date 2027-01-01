import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { resolvePlanbanRuntime } from "./runtime-root.mjs";
import {
  boardUrl, monotonicMs, SERVICE_REFUSED_EXIT, SERVICE_TIMEOUT_EXIT, ServiceRefusal, ServiceTimeout,
  statusFor, unavailableStatus, verifiedWebSurface,
} from "./local-service.mjs";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { openUrlInCodexBrowser } from "./codex-browser-adapter.mjs";

export { verifiedWebSurface };
export { openUrlInCodexBrowser } from "./codex-browser-adapter.mjs";

const realProcess = globalThis.process;
const scriptDir = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(scriptDir, "..");

export function resolveRuntimeRoot() {
  return resolvePlanbanRuntime(pluginRoot, realProcess?.env ?? {});
}

function nodeCommand(explicitNodePath = null) {
  if (explicitNodePath) return explicitNodePath;
  if (realProcess?.execPath) return realProcess.execPath;
  for (const candidate of [
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    "/usr/bin/node",
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return "node";
}

function processEnv() {
  return {
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    ...(realProcess?.env ?? {}),
  };
}

function runTimed(command, args, options = {}) {
  return new Promise((resolveRun) => {
    const started = performance.now();
    const deadline = monotonicMs() + options.timeoutMs;
    if (options.timeoutMs) args.push("--launch-deadline-ms", String(deadline));
    const child = spawn(command, args, {
      cwd: options.cwd ?? resolveRuntimeRoot(),
      env: { ...processEnv(), ...(options.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveRun({
        durationMs: performance.now() - started,
        stdout,
        stderr,
        ...result,
      });
    };

    const timer = options.timeoutMs
      ? setTimeout(() => {
        child.unref();
        child.stdout.unref();
        child.stderr.unref();
        finish({ ok: false, exitCode: SERVICE_TIMEOUT_EXIT, error: "Planban launch timed out. Try again." });
      }, Math.max(0, deadline - monotonicMs()))
      : null;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      finish({ ok: false, exitCode: null, error: error.message });
    });
    child.once("close", (code) => {
      finish({
        ok: code === 0,
        exitCode: code,
        error: code === 0 ? null : stderr.trim() || `${command} ${args.join(" ")} exited with code ${code}`,
      });
    });
  });
}

function extractFirstUrl(stdout) {
  const match = /https?:\/\/[^\s"'<>]+/u.exec(stdout);
  return match?.[0] ?? null;
}

async function runningPlanbanUrl({ cwd, port, tutorial, demo, read }) {
  if (demo) return null;
  const resolvedCwd = resolve(cwd ?? processEnv().PWD ?? ".");
  const baseUrl = `http://127.0.0.1:${port}`;
  const status = await read(ms => statusFor(baseUrl, ms).catch(unavailableStatus));
  if (!status) return null;
  return tutorial ? `${baseUrl}/tutorial?mode=first-run` : await read(ms => boardUrl(baseUrl, status, resolvedCwd, ms), false);
}

function launchFailureMessage(launch) {
  const details = [
    launch.error,
    launch.stderr?.trim() ? `stderr: ${launch.stderr.trim()}` : null,
    launch.stdout?.trim() ? `stdout: ${launch.stdout.trim()}` : null,
  ].filter(Boolean);
  return details.length > 0
    ? `Planban launcher failed: ${details.join("; ")}`
    : `Planban launcher exited with code ${launch.exitCode ?? "unknown"} without returning a URL`;
}

export async function resolvePlanbanBoard({
  cwd,
  port = 4317,
  noVite = false,
  tutorial = false,
  demo = false,
  nodePath = null,
  statusTimeoutMs = 1200,
  launchTimeoutMs = 15000,
}) {
  const started = performance.now();
  // Retry only the same status or web check. Once a check times out this
  // open is read-only, even if the next response looks like an old server.
  let slow = null;
  const timeLeft = (limit) => {
    if (!slow) return limit;
    const left = Math.floor(launchTimeoutMs - (performance.now() - started));
    if (left <= 0) throw slow;
    return Math.min(limit, left);
  };
  const read = async (check, retry = true) => {
    try {
      return await check(timeLeft(statusTimeoutMs));
    } catch (error) {
      if (!retry || !(error instanceof ServiceTimeout) || slow) throw error;
      slow = error;
      return await check(timeLeft(5000));
    }
  };
  const runningUrl = () => runningPlanbanUrl({ cwd, port, tutorial, demo, read });
  const verified = url => read(ms => verifiedWebSurface(url, ms));
  const existingUrl = await runningUrl();
  if (existingUrl && await verified(existingUrl)) {
    return {
      launch: {
        ok: true,
        boundary: "service-url",
        status: "ready",
        urlVerified: true,
        reused: true,
        exitCode: 0,
        error: null,
        stdout: `Planban already running at ${existingUrl}\n`,
        stderr: "",
        durationMs: performance.now() - started,
      },
      url: existingUrl,
    };
  }

  if (slow) throw slow;
  const runtimeRoot = resolveRuntimeRoot();
  const launchScriptCandidates = [
    resolve(runtimeRoot, "plugins/planban/scripts/launch-planban.mjs"),
    resolve(runtimeRoot, "scripts/launch-planban.mjs"),
  ];
  const launchScript = launchScriptCandidates.find((candidate) => existsSync(candidate));
  if (!launchScript) {
    throw new Error(`Could not find launch-planban.mjs under ${runtimeRoot}`);
  }
  const args = [launchScript, "--cwd", resolve(cwd ?? processEnv().PWD ?? "."), "--port", String(port)];
  if (noVite) args.push("--no-vite");
  if (demo) args.push("--demo");
  if (tutorial) args.push("--tutorial");

  const launch = await runTimed(nodeCommand(nodePath), args, {
    cwd: runtimeRoot,
    env: { PLANBAN_REPO_ROOT: runtimeRoot },
    timeoutMs: launchTimeoutMs,
  });
  if (launch.exitCode === SERVICE_TIMEOUT_EXIT) throw new ServiceTimeout(launch.error);
  if (launch.exitCode === SERVICE_REFUSED_EXIT) throw new ServiceRefusal(launch.error);
  const url = launch.ok ? extractFirstUrl(launch.stdout) : null;
  if (!launch.ok || !url) {
    const recoveredUrl = await runningUrl();
    if (recoveredUrl && await verified(recoveredUrl)) {
      return {
        launch: {
          ...launch,
          ok: true,
          boundary: "service-url",
          status: "ready",
          urlVerified: true,
          recovered: true,
        },
        url: recoveredUrl,
      };
    }
    throw new Error(launchFailureMessage(launch));
  }
  if (!await verified(url)) {
    throw new Error(`Planban resolved ${url}, but the board web surface did not pass health verification`);
  }
  return {
    launch: {
      ...launch,
      boundary: "service-url",
      status: "ready",
      urlVerified: true,
    },
    url,
  };
}

export async function openPlanbanBoardInCodexBrowser(options = {}) {
  const started = performance.now();
  const launchStarted = performance.now();
  const resolveBoard = options.resolveBoard ?? resolvePlanbanBoard;
  const presentUrl = options.presentUrl ?? openUrlInCodexBrowser;
  const { launch, url } = await resolveBoard(options);
  const launchMs = performance.now() - launchStarted;

  const opened = await presentUrl({ ...options, url, urlVerified: true, serviceReady: true });

  return {
    ...opened,
    ok: true,
    url,
    urlVerified: true,
    serviceReady: true,
    launch,
    timings: {
      totalMs: Math.round(performance.now() - started),
      launchMs: Math.round(launchMs),
      browserMs: opened.timings?.browserMs ?? null,
      launcherProcessMs: Math.round(launch.durationMs),
    },
  };
}

export async function printCodexFastOpenResult(options = {}) {
  const result = await openPlanbanBoardInCodexBrowser(options);
  return JSON.stringify(result, null, 2);
}

if (import.meta.url === `file://${realProcess?.argv?.[1]}`) {
  realProcess.stdout.write(`This module is intended to be imported from Codex's Node REPL Browser runtime.

Example:
  const mod = await import("${fileURLToPath(import.meta.url)}");
  await mod.openPlanbanBoardInCodexBrowser({ cwd: "/path/to/repo" });
`);
}
