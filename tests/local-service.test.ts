import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

const status = "/api/status";
const list = "/api/boards";
const page = "/boards/sample";
const health = "/api/boards/sample/health";

type Mode = "mcp" | "reuse" | "startup" | "mcp-startup" | "codex";
async function launch(mode: Mode, stall: string, {
  manifest = true, delays = {} as Record<string, number[]>, failures = 0, close = false,
  restart = false, noTimer = false, clockShift = 0,
  short = false, malformed = false, lookupDelay = 0, httpStatus = 0, portOpen = false, indexFailure = false,
} = {}) {
  const mcp = mode.startsWith("mcp");
  const startup = mode.endsWith("startup");
  const cwd = mkdtempSync(join(tmpdir(), "local-service-"));
  mkdirSync(join(cwd, ".planban"));
  if (manifest) writeFileSync(join(cwd, ".planban/project.json"), JSON.stringify({ repoId: "sample" }));
  const paths: string[] = [];
  const timers: NodeJS.Timeout[] = [];
  const service = createServer(async (req, res) => {
    const path = req.url!;
    paths.push(path);
    const firstPage = path === page && paths.indexOf(page) === paths.length - 1;
    if ((startup && paths.length === 1) || (stall === "stale" && firstPage)) {
      res.writeHead(503).end();
      return;
    }
    const delay = delays[path]?.shift();
    if (delay) {
      if (!failures && !httpStatus) res.write(" ");
      await new Promise<void>(resolve => timers.push(setTimeout(resolve, delay)));
    }
    if (path === status && failures > 0) {
      failures--;
      if (close) return res.destroy();
      return res.writeHead(503).end();
    }
    if (malformed && path === list) return res.end("invalid-board-data");
    if (path === stall) {
      if (httpStatus) return res.writeHead(httpStatus).end();
      return res.write(" ");
    }
    if (path === status) return res.end('{"currentRepoId":"other"}');
    if (indexFailure && path === list && paths.indexOf(list) === paths.length - 1) return res.end('{"boards":[]}');
    if (indexFailure && path === "/boards" && paths.indexOf(path) === paths.length - 1) return res.writeHead(503).end();
    if (path === list) return res.end('{"boards":[{"repoId":"sample"}]}');
    if (path === "/boards" || path === "/boards/other") return res.end('<div id="root"></div>');
    if (path === "/api/boards/other/health") return res.end('{"ok":true}');
    if (path === page) return res.end('<div id="root"></div>');
    if (path === health) return res.end('{"ok":true}');
    res.writeHead(503).end();
  });
  await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
  const port = (service.address() as AddressInfo).port;
  try {
    const args = mode === "codex" ? ["--input-type=module", "-e", `
      import { openPlanbanBoardInCodexBrowser } from "./plugins/planban/scripts/codex-fast-open-planban.mjs";
      await openPlanbanBoardInCodexBrowser({
        cwd: process.argv[1], port: Number(process.argv[2]),
        ${noTimer ? "launchTimeoutMs: 0," : short ? "statusTimeoutMs: 800, launchTimeoutMs: 3500," : ""}
        presentUrl: async ({ url, urlVerified }) => { console.log("present", url, urlVerified); return {}; },
      }).catch(error => { console.error(error.message); process.exitCode = 1; });
    `, cwd, String(port)] : mcp ? ["plugins/planban/scripts/start-planban-mcp.mjs"] :
      ["plugins/planban/scripts/launch-planban.mjs", "--cwd", cwd, "--port", String(port)];
    const preload = ["--import", "./tests/fixtures/launcher-processes.mjs"];
    const child = spawn(process.execPath, [...preload, ...args], {
      stdio: restart ? ["pipe", "pipe", "pipe", "ipc"] : "pipe",
      env: {
        ...process.env, TEST_RESTART: restart ? "1" : "", TEST_CLOCK_SHIFT: String(clockShift),
        TEST_PORT_OPEN: portOpen ? "1" : "", TEST_LOOKUP_DELAY: String(lookupDelay),
        PLANBAN_HOME: join(cwd, "home"), PLANBAN_REPO_ROOT: process.cwd(),
      },
      timeout: 22000,
    });
    let server: { env: NodeJS.ProcessEnv; args: string[] } | undefined;
    child.on("message", message => { server = message as typeof server; });
    let output = "";
    child.stdout.on("data", chunk => output += chunk);
    child.stderr.on("data", chunk => output += chunk);
    child.stdin.end(mcp ? JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "planban_launch_board", arguments: { cwd, port } },
    }) + "\n" : "");
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.notEqual(code, null, `launcher hung: ${output}`);
    if (restart) {
      assert.match(output, /present .*sample true/u);
      assert.ok(server, "expected a server spawn");
      // Repeat the update handoff with the actual serve environment after
      // the original opening deadline. The helper can exit before its child.
      await new Promise(resolve => setTimeout(resolve, short ? 3500 : 15000));
      failures = 1;
      stall = "";
      paths.length = 0;
      const log = join(cwd, "restart.log");
      const helper = spawn(process.execPath, [...preload, "scripts/restart-planban-after-update.mjs",
        "--parent-pid", "456", "--cwd", cwd, "--port", String(port)], {
        env: { ...server.env, PLANBAN_RESTART_LOG_FILE: log, TEST_RESTART: "" },
        timeout: 22000,
      });
      await new Promise<void>((resolve, reject) => {
        helper.once("error", reject);
        helper.once("close", () => resolve());
      });
      const result = readFileSync(log, "utf8");
      assert.match(result, /spawn\s+Planban started at .*boards\/sample/u);
      assert.deepEqual(paths, [status, status, list, page, health, status, list, page, health]);
      assert.equal("PLANBAN_LAUNCH_DEADLINE_MS" in server.env, false);
      assert.equal(server.args.some(arg => arg.includes("deadline")), false);
    }
    return { code, output, paths };
  } finally {
    timers.forEach(clearTimeout);
    service.closeAllConnections();
    service.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("local service", { concurrency: 8 }, () => {
  for (const mode of ["mcp", "reuse", "startup", "mcp-startup"] as const) {
    for (const stall of [status, list, page, health]) {
      test(`${mode} times out safely on ${stall}`, async () => {
        const { code, output, paths } = await launch(mode, stall);
        assert.doesNotMatch(output, /lookup|stop|already running|started at/iu);
        assert.match(output, /timed out.*try again/iu);
        if (mode.startsWith("mcp")) assert.ok(JSON.parse(output.split("\n").find(line => line.startsWith("{"))!).error);
        else assert.equal(code, 124);
        assert.equal(paths.at(-1), stall);
        assert.equal(paths.filter(path => path === stall).length, mode.endsWith("startup") && stall === status ? 2 : 1);
      });
    }
    test(`${mode} verifies the requested board`, async () => {
      const { code, output, paths } = await launch(mode, "");
      assert.equal(code, 0, output);
      assert.match(output, /\/boards\/sample/u);
      assert.equal(paths.at(-1), health);
    });
  }
  test("replaces an old listener whose page returns 503", async () => {
    const { code, output } = await launch("reuse", "stale");
    if (process.platform === "win32") {
      assert.equal(code, 1);
      assert.match(output, /Stop the stale process/u);
      return;
    }
    assert.equal(code, 0, output);
    assert.match(output, /lookup lsof\s+stop 123 SIGTERM\s+spawn\s+Planban started at/u);
  });
});

describe("board selection and startup", { concurrency: 8 }, () => {
  test("Codex preserves a launcher timeout after a transient index failure", async () => {
    const { output, paths } = await launch("codex", "", { indexFailure: true, delays: { [list]: [0, 6000, 6000] } });
    assert.doesNotMatch(output, /present|lookup|stop/iu);
    assert.match(output, /board list timed out.*try again/iu);
    assert.deepEqual(paths, [status, list, "/boards", status, list]);
  });
  for (const manifest of [true, false]) {
    test(`Codex recovers the verified target after a busy port (manifest=${manifest})`, async () => {
      const { output, paths } = await launch("codex", "", { manifest, failures: 2, portOpen: true });
      assert.match(output, /present .*sample true/u);
      assert.deepEqual(paths, [status, status, status, list, page, health]);
    });
    test(`Codex recovery does not guess after a list timeout (manifest=${manifest})`, async () => {
      const { output, paths } = await launch("codex", list, { manifest, failures: 2, portOpen: true });
      assert.doesNotMatch(output, /present|lookup|stop/iu);
      assert.match(output, /board list timed out.*try again/iu);
      assert.deepEqual(paths, [status, status, status, list]);
    });
    for (const failures of [0, 1]) {
      test(`Codex stops on a slow list (manifest=${manifest}, initial failures=${failures})`, async () => {
        const { output, paths } = await launch("codex", "", { manifest, failures, delays: { [list]: [6000, 6000] } });
        assert.doesNotMatch(output, /present|lookup|stop/iu);
        assert.match(output, /board list timed out.*try again/iu);
        assert.deepEqual(paths, failures ? [status, status, list] : [status, list]);
      });
    }
  }
  for (const mode of ["startup", "mcp-startup"] as const) {
    for (const path of [status, list]) {
      test(`${mode} allows a slow ${path}`, async () => {
        const { output, paths } = await launch(mode, "", { delays: { [path]: [5400] } });
        assert.ok(output.includes("boards/sample"), output);
        assert.equal(paths.at(-1), health);
      });
    }
  }
  for (const path of [status, list]) {
    test(`startup allows a slow second ${path}`, async () => {
      const { output, paths } = await launch("startup", "", { delays: { [path]: [0, 5400] } });
      assert.match(output, /started at/u);
      assert.equal(paths.at(-1), health);
    });
  }
  for (const times of [[3900, 100], [4900, 100], [5200, 100], [7600, 100], [900, 5600], [2700, 2700]]) {
    test(`startup allows slow health checks ${times}`, async () => {
      const pages = times[0] === 2700 ? [2700, 2700] : [];
      const { output, paths } = await launch("startup", "", { delays: { [health]: times, [page]: pages } });
      assert.match(output, /started at/u);
      assert.equal(paths.filter(path => path === health).length, 2);
    });
  }
  test("one healthy pass does not reset the startup deadline", async () => {
    const { output, paths } = await launch("startup", "", { delays: { [health]: [11000, 5000] } });
    assert.equal(paths.filter(path => path === health).length, 2);
    assert.doesNotMatch(output, /lookup|stop|started at/iu);
    assert.match(output, /timed out.*try again/iu);
  });
  for (const close of [false, true]) {
    test(`a late healthy pass leaves the child running (close=${close})`, async () => {
      const { output } = await launch("startup", "", {
        failures: 4, close, delays: { [status]: [3470, 3470, 3470, 3470, 1300] },
      });
      assert.doesNotMatch(output, /lookup|stop|started at/iu);
      assert.match(output, /timed out.*try again/iu);
    });
  }
  for (const httpStatus of [408, 504]) {
    test(`HTTP ${httpStatus} does not replace a listener`, async () => {
      const { output } = await launch("reuse", health, { httpStatus });
      assert.doesNotMatch(output, /lookup|stop/iu);
      assert.match(output, /timed out.*try again/iu);
    });
  }
});

describe("launcher policy", { concurrency: 6 }, () => {
  for (const short of [true, false]) {
    for (const path of [status, page, health]) {
      test(`Codex recovers one slow ${path} read (short=${short})`, async () => {
        const { output, paths } = await launch("codex", "", { short, delays: { [path]: [short ? 1100 : 1600] } });
        assert.match(output, /present .*sample true/u);
        assert.doesNotMatch(output, /lookup|stop|spawn/iu);
        assert.equal(paths.at(-1), health);
      });
    }
    for (const httpStatus of [401, 429]) {
      test(`Codex refuses health ${httpStatus} before a restart (short=${short})`, async () => {
        const { output } = await launch("codex", health, { short, httpStatus, delays: { [health]: [0, 3900] } });
        assert.doesNotMatch(output, /lookup|stop|spawn|present/iu);
      });
    }
    for (const httpStatus of [401, 429, 503]) {
      test(`launcher finishes safely after delayed health ${httpStatus} (short=${short})`, async () => {
        const { output } = await launch("codex", health, { short, failures: 1, httpStatus, delays: { [health]: [3900] } });
        assert.match(output, /launcher closed/u);
        assert.doesNotMatch(output, /lookup|stop|spawn|present/iu);
        if (short) assert.match(output, /timed out.*try again/iu);
      });
    }
  }
  test("a slow status recheck leaves only the remaining budget for the list", async () => {
    const { output, paths } = await launch("codex", "", {
      short: true, delays: { [status]: [1100, 2300], [list]: [700] },
    });
    assert.match(output, /timed out/iu);
    assert.doesNotMatch(output, /lookup|stop|spawn|present|launcher closed/iu);
    assert.equal(paths.at(-1), list);
  });
  test("a timeout followed by a broken page cannot authorize replacement", async () => {
    const { output } = await launch("codex", page, { short: true, httpStatus: 503, delays: { [page]: [1100] } });
    assert.match(output, /timed out/iu);
    assert.doesNotMatch(output, /lookup|stop|spawn|present|launcher closed/iu);
  });
  test("the caller deadline leaves a slow new server running", async () => {
    const { output } = await launch("codex", health, { short: true, failures: 2 });
    assert.match(output, /spawn/u);
    assert.match(output, /launcher closed/u);
    assert.match(output, /timed out/iu);
    assert.doesNotMatch(output, /lookup|stop|present/iu);
  });
  if (process.platform !== "win32") {
    test("expiry during listener lookup prevents signalling", async () => {
      const { output } = await launch("codex", page, { short: true, failures: 1, httpStatus: 503, lookupDelay: 3600 });
      assert.match(output, /lookup lsof/u);
      assert.match(output, /launcher closed/u);
      assert.doesNotMatch(output, /stop|spawn|present/iu);
    });
    test("expiry during shutdown prevents escalation and restart", async () => {
      const { output } = await launch("codex", page, {
        short: true, failures: 1, httpStatus: 503, portOpen: true, delays: { [page]: [1100] },
      });
      assert.match(output, /stop 123 SIGTERM/u);
      assert.match(output, /launcher closed/u);
      assert.doesNotMatch(output, /SIGKILL|spawn|present/iu);
    });
  }
  test("a slow list cannot lead to a late replacement", async () => {
    const { output, paths } = await launch("codex", page, {
      short: true, failures: 1, httpStatus: 503, delays: { [list]: [3700] },
    });
    assert.match(output, /launcher closed/u);
    assert.doesNotMatch(output, /lookup|stop|spawn|present/iu);
    assert.equal(paths.at(-1), list);
  });
  for (const httpStatus of [401, 403, 404, 429, 503]) {
    test(`board health ${httpStatus} leaves the listener alone`, async () => {
      const { output } = await launch("reuse", health, { httpStatus });
      assert.doesNotMatch(output, /lookup|stop|spawn|running at/iu);
    });
  }
  for (const mode of ["reuse", "mcp", "codex", "launcher", "recovery"] as const) {
    for (const malformed of [true, false]) {
      test(`${mode} explains a failed list (malformed=${malformed})`, async () => {
        const recovery = mode === "recovery";
        const { output, paths } = await launch(mode === "recovery" || mode === "launcher" ? "codex" : mode, list, {
          malformed, httpStatus: 503, failures: recovery ? 2 : mode === "launcher" ? 1 : 0, portOpen: recovery,
        });
        const message = mode === "mcp" ? JSON.parse(output).error.message : output.trim().split("\n").at(-1);
        assert.equal(message, "Planban could not load the board list. Try again.");
        assert.doesNotMatch(output, /invalid-board-data|Unexpected token|HTTP 503|lookup|stop|present|running at/iu);
        assert.equal(paths.at(-1), list);
      });
    }
  }
});

describe("opening deadline", { concurrency: 5 }, () => {
  for (const short of [true, false]) {
    for (const replace of [false, true]) {
      if (replace && process.platform === "win32") continue;
      test(`update can restart after Codex opens (short=${short}, replace=${replace})`, async () => {
        await launch("codex", replace ? "stale" : "", { restart: true, short, failures: replace ? 1 : 2 });
      });
    }
  }
  test("a forward clock change cannot shorten the launch", async () => {
    const { output } = await launch("codex", "", { short: true, clockShift: 5000, failures: 2 });
    assert.match(output, /present .*sample true/u);
  });
  test("a backward clock change cannot extend the launch", async () => {
    const { output } = await launch("codex", page, {
      short: true, clockShift: -5000, failures: 1, delays: { [page]: [3900] }, httpStatus: 503,
    });
    assert.match(output, /timed out/iu);
    assert.match(output, /launcher closed/u);
    assert.doesNotMatch(output, /lookup|stop|spawn|present/iu);
  });
  test("disabling the Codex timer allows a cold open", async () => {
    const { output } = await launch("codex", "", { noTimer: true, failures: 2 });
    assert.match(output, /present .*sample true/u);
  });
});
