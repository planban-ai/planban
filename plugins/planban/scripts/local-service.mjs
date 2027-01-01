import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { planbanProjectDir } from "./project-dir.mjs";

export class ServiceTimeout extends Error {}
// Preserve the timeout across the launcher subprocess boundary.
export const SERVICE_TIMEOUT_EXIT = 124;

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
    return await check(async (url, label = "") => {
      const response = await fetch(url, { signal });
      if (response.ok) return response;
      void response.body?.cancel().catch(() => {});
      if (response.status === 408 || response.status === 504) throw new ServiceTimeout(message);
      throw new Error(`${label}HTTP ${response.status}`);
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

export function unavailableUnlessTimeout(error) {
  if (error instanceof ServiceTimeout) throw error;
  return null;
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

  const { boards } = await fetchJson(`${baseUrl}/api/boards`, "Loading the Planban board list timed out. Try again.", timeoutMs);
  if (!Array.isArray(boards)) throw new Error("Invalid Planban board list");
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
    if (error instanceof ServiceTimeout) throw error;
    return false;
  }
}

export function verifyWebSurface(url, timeoutMs = 1500) {
  return withDeadline(timeoutMs, `Checking the Planban page and board health at ${url} timed out. Try again.`, async (request) => {
    const response = await request(url);
    const body = await response.text();
    if (!body.includes('<div id="root"></div>')) throw new Error("response is not the Planban web surface");
    const parsedUrl = new URL(url);
    const boardMatch = parsedUrl.pathname.match(/^\/boards\/([^/]+)$/u);
    if (boardMatch) {
      const health = await request(`${parsedUrl.origin}/api/boards/${boardMatch[1]}/health`, "board health returned ");
      const payload = await health.json();
      if (payload?.ok !== true) throw new Error("board health response was invalid");
    }
  }).catch((error) => {
    if (error instanceof ServiceTimeout) throw error;
    throw new Error(`Planban service resolved ${url}, but URL verification failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}
