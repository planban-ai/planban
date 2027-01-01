import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { planbanProjectDir } from "./project-dir.mjs";

export class ServiceTimeout extends Error {}

// The same signal covers headers and body reads. A timeout tells us nothing
// about the listener's health, even when a body read throws a generic AbortError.
async function withDeadline(timeoutMs, message, check) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await check(signal);
  } catch (error) {
    if (signal.aborted) throw new ServiceTimeout(message);
    throw error;
  }
}

function fetchJson(url, message) {
  return withDeadline(5000, message, async (signal) => {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  });
}

export function statusFor(baseUrl) {
  return fetchJson(`${baseUrl}/api/status`,
    `The status check at ${baseUrl} timed out. The service's identity is unverified. It may be busy or stuck. Try again, or choose a different Planban port.`);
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

export async function boardUrl(baseUrl, status, cwd) {
  const targetRepoId = repoIdFromCwd(cwd);
  const statusRepoId = status.currentRepoId ?? status.repoId;

  if (targetRepoId && statusRepoId === targetRepoId) {
    return `${baseUrl}/boards/${encodeURIComponent(targetRepoId)}`;
  }

  const boards = await fetchJson(`${baseUrl}/api/boards`, "Loading the Planban board list timed out. Try again.")
    .catch(unavailableUnlessTimeout);
  const boardList = Array.isArray(boards?.boards) ? boards.boards : null;

  if (targetRepoId) {
    const hasTargetBoard = boardList?.some((board) => board.repoId === targetRepoId) ?? statusRepoId === targetRepoId;
    return hasTargetBoard ? `${baseUrl}/boards/${encodeURIComponent(targetRepoId)}` : `${baseUrl}/boards`;
  }

  if (boardList?.length === 1 && typeof boardList[0]?.repoId === "string") {
    return `${baseUrl}/boards/${encodeURIComponent(boardList[0].repoId)}`;
  }

  if (boardList && boardList.length !== 1) return `${baseUrl}/boards`;

  return statusRepoId ? `${baseUrl}/boards/${encodeURIComponent(statusRepoId)}` : `${baseUrl}/boards`;
}

export function verifyWebSurface(url, timeoutMs = 1500) {
  return withDeadline(timeoutMs, `Checking the Planban page and board health at ${url} timed out. Try again.`, async (signal) => {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.text();
    if (!body.includes('<div id="root"></div>')) throw new Error("response is not the Planban web surface");
    const parsedUrl = new URL(url);
    const boardMatch = parsedUrl.pathname.match(/^\/boards\/([^/]+)$/u);
    if (boardMatch) {
      const health = await fetch(`${parsedUrl.origin}/api/boards/${boardMatch[1]}/health`, { signal });
      if (!health.ok) throw new Error(`board health returned HTTP ${health.status}`);
      const payload = await health.json();
      if (payload?.ok !== true) throw new Error("board health response was invalid");
    }
  }).catch((error) => {
    if (error instanceof ServiceTimeout) throw error;
    throw new Error(`Planban service resolved ${url}, but URL verification failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}
