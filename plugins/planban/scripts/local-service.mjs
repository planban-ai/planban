import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { hrtime } from "node:process";
import { planbanProjectDir } from "./project-dir.mjs";

// Only a broken web app allows listener replacement. A board can refuse
// access or fail to load even when the shared service is working.
class BrokenWebApp extends Error {}
export class ServiceRefusal extends Error {}
export class ServiceTimeout extends Error {}
// Preserve the timeout across the launcher subprocess boundary.
export const SERVICE_TIMEOUT_EXIT = 124;
export const SERVICE_REFUSED_EXIT = 2;

// The opener and its child share the system monotonic clock.
export const monotonicMs = () => Number(hrtime.bigint() / 1_000_000n);

export function startupBudget(timeoutMs = 15000) {
  const end = performance.now() + timeoutMs;
  return () => {
    const remaining = Math.ceil(end - performance.now());
    if (remaining <= 0) throw new ServiceTimeout("Planban startup timed out. Try again.");
    return remaining;
  };
}

// The same signal covers headers and body reads. A timeout tells us nothing
// about the listener's health, even when a body read throws a generic AbortError.
async function withDeadline(timeoutMs, message, check) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await check(async (url, kind) => {
      const response = await fetch(url, { signal });
      if (response.ok) return response;
      void response.body?.cancel().catch(() => {});
      if (response.status === 408 || response.status === 504) throw new ServiceTimeout(message);
      if (kind === "page" && response.status >= 500) throw new BrokenWebApp("Planban web app unavailable.");
      if (kind === "health" || response.status < 500) {
        throw new ServiceRefusal("Planban could not open the board. Check access and try again.");
      }
      throw new Error("Planban service unavailable.");
    });
  } catch (error) {
    if (signal.aborted) throw new ServiceTimeout(message);
    throw error;
  }
}

function fetchJson(url, message, timeoutMs) {
  return withDeadline(timeoutMs, message, async (request) => {
    const response = await request(url);
    return await response.json();
  });
}

export function statusFor(baseUrl, timeoutMs = 5000) {
  return fetchJson(`${baseUrl}/api/status`,
    `The status check at ${baseUrl} timed out. The service's identity is unverified. It may be busy or stuck. Try again, or choose a different Planban port.`, timeoutMs);
}

export function unavailableStatus(error) {
  if (error instanceof ServiceTimeout || error instanceof ServiceRefusal) throw error;
  return null;
}

// An unanswered port probe does not establish that the port is free.
export function isPortOpen(port, timeoutMs = 750) {
  return new Promise((resolveProbe, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (open) => {
      socket.removeAllListeners();
      socket.destroy();
      if (open === undefined) reject(new ServiceTimeout("Planban port check timed out. Try again."));
      else resolveProbe(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish());
    socket.once("error", () => finish(false));
  });
}

export function repoIdFromCwd(cwd) {
  try {
    const manifest = JSON.parse(readFileSync(resolve(planbanProjectDir(cwd), ".planban/project.json"), "utf8"));
    return typeof manifest.repoId === "string" && manifest.repoId.trim() ? manifest.repoId.trim() : null;
  } catch {
    return null;
  }
}

export async function boardUrl(baseUrl, status, cwd, timeoutMs = 5000) {
  const targetRepoId = repoIdFromCwd(cwd);
  const statusRepoId = status.currentRepoId ?? status.repoId;

  if (targetRepoId && statusRepoId === targetRepoId) {
    return `${baseUrl}/boards/${encodeURIComponent(targetRepoId)}`;
  }

  const result = await fetchJson(`${baseUrl}/api/boards`, "Loading the Planban board list timed out. Try again.", timeoutMs)
    .catch((error) => {
      if (error instanceof ServiceTimeout) throw error;
      return null;
    });
  const boards = result?.boards;
  if (!Array.isArray(boards) || boards.some(board => typeof board?.repoId !== "string" || !board.repoId.trim())) {
    throw new ServiceRefusal("Planban could not load the board list. Try again.");
  }
  const repoId = targetRepoId
    ? boards.find((board) => board.repoId === targetRepoId)?.repoId
    : boards.length === 1 ? boards[0]?.repoId : null;
  return typeof repoId === "string" && repoId ? `${baseUrl}/boards/${encodeURIComponent(repoId)}` : `${baseUrl}/boards`;
}

export async function verifiedWebSurface(url, timeoutMs = 1200) {
  try {
    await verifyWebSurface(url, timeoutMs);
    return true;
  } catch (error) {
    if (error instanceof BrokenWebApp) return false;
    throw error;
  }
}

export function verifyWebSurface(url, timeoutMs = 1500) {
  return withDeadline(timeoutMs, `Checking the Planban page and board health at ${url} timed out. Try again.`, async (request) => {
    const response = await request(url, "page");
    const body = await response.text();
    if (!body.includes('<div id="root"></div>')) throw new BrokenWebApp("Planban web app unavailable.");
    const parsedUrl = new URL(url);
    const boardMatch = parsedUrl.pathname.match(/^\/boards\/([^/]+)$/u);
    if (boardMatch) {
      const health = await request(`${parsedUrl.origin}/api/boards/${boardMatch[1]}/health`, "health");
      // Older services return the HTML shell for an unknown health route.
      const text = await health.text();
      if (text.trimStart().startsWith("<") && text.includes('<div id="root"></div>')) throw new BrokenWebApp("Planban needs a newer web app.");
      if (JSON.parse(text)?.ok !== true) throw new ServiceRefusal("Planban could not load this board. Try again.");
    }
  }).catch((error) => {
    if (error instanceof BrokenWebApp || error instanceof ServiceTimeout || error instanceof ServiceRefusal) throw error;
    throw new ServiceRefusal("Planban could not verify the board. Try again.");
  });
}
