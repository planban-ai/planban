import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  httpTimeout = 0, portOpen = false, indexFailure = false,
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
      if (!failures) res.write(" ");
      await new Promise<void>(resolve => timers.push(setTimeout(resolve, delay)));
    }
    if (path === status && failures > 0) {
      failures--;
      if (close) return res.destroy();
      return res.writeHead(503).end();
    }
    if (path === stall) {
      if (httpTimeout) return res.writeHead(httpTimeout).end();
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
        presentUrl: async ({ url, urlVerified }) => { console.log("present", url, urlVerified); return {}; },
      });
    `, cwd, String(port)] : mcp ? ["plugins/planban/scripts/start-planban-mcp.mjs"] :
      ["plugins/planban/scripts/launch-planban.mjs", "--cwd", cwd, "--port", String(port)];
    const child = spawn(process.execPath, ["--import", "./tests/fixtures/launcher-processes.mjs", ...args], {
      env: { ...process.env, TEST_PORT_OPEN: portOpen ? "1" : "", PLANBAN_HOME: join(cwd, "home"), PLANBAN_REPO_ROOT: process.cwd() },
      timeout: startup ? 20000 : 12000,
    });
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
  for (const httpTimeout of [408, 504]) {
    test(`HTTP ${httpTimeout} does not replace a listener`, async () => {
      const { output } = await launch("reuse", health, { httpTimeout });
      assert.doesNotMatch(output, /lookup|stop/iu);
      assert.match(output, /timed out.*try again/iu);
    });
  }
});
