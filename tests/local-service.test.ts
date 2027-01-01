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

async function launch(mode: "mcp" | "reuse" | "startup", stall: string) {
  const cwd = mkdtempSync(join(tmpdir(), "local-service-"));
  mkdirSync(join(cwd, ".planban"));
  writeFileSync(join(cwd, ".planban/project.json"), JSON.stringify({ repoId: "sample" }));
  const paths: string[] = [];
  let delayed: NodeJS.Timeout | undefined;
  const service = createServer((req, res) => {
    const path = req.url!;
    paths.push(path);
    const firstPage = path === page && paths.indexOf(page) === paths.length - 1;
    if ((mode === "startup" && paths.length === 1) || (stall === "stale" && firstPage)) {
      res.writeHead(503).end();
      return;
    }
    if (path === stall && path !== list) return res.write(" ");
    if (path === status) return res.end('{"currentRepoId":"other"}');
    if (path === list) {
      const finish = () => res.end('{"boards":[{"repoId":"sample"}]}');
      if (stall === list) delayed = setTimeout(finish, 6000);
      else finish();
      return;
    }
    if (path === page) return res.end('<div id="root"></div>');
    if (path === health) return res.end('{"ok":true}');
    res.writeHead(503).end();
  });
  await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
  const port = (service.address() as AddressInfo).port;
  try {
    const args = mode === "mcp" ? ["plugins/planban/scripts/start-planban-mcp.mjs"] :
      ["plugins/planban/scripts/launch-planban.mjs", "--cwd", cwd, "--port", String(port)];
    const child = spawn(process.execPath, ["--import", "./tests/fixtures/launcher-processes.mjs", ...args], {
      env: { ...process.env, PLANBAN_HOME: join(cwd, "home"), PLANBAN_REPO_ROOT: process.cwd() },
      timeout: 12000,
    });
    let output = "";
    child.stdout.on("data", chunk => output += chunk);
    child.stderr.on("data", chunk => output += chunk);
    child.stdin.end(mode === "mcp" ? JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "planban_launch_board", arguments: { cwd, port } },
    }) + "\n" : "");
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.notEqual(code, null, `launcher hung: ${output}`);
    return { code, output, paths };
  } finally {
    clearTimeout(delayed);
    service.closeAllConnections();
    service.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("local service", { concurrency: 5 }, () => {
  for (const mode of ["mcp", "reuse", "startup"] as const) {
    for (const stall of [status, list, page, health]) {
      test(`${mode} times out safely on ${stall}`, async () => {
        const { code, output, paths } = await launch(mode, stall);
        assert.doesNotMatch(output, /lookup|stop|already running|started at/iu);
        assert.match(output, /timed out.*try again/iu);
        if (mode === "mcp") assert.ok(JSON.parse(output).error);
        else assert.equal(code, 1);
        assert.equal(paths.at(-1), stall);
        assert.equal(paths.filter(path => path === stall).length, mode === "startup" && stall === status ? 2 : 1);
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
