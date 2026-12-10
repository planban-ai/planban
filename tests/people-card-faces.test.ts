// The people list reads each card's latest change from one stored summary per
// board, not every card's row, and the summary always says what the rows say.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as storage from "../src/core/storage";
import { onlineLogin } from "../src/core/online/login";
import { onlineRequest } from "../src/core/online/client";
import { resetCopyChecks } from "../src/core/online/copyCheck";
import { takeOnline } from "../src/core/online/transfers";
import { internal } from "../online/service/convex/_generated/api";
import { unpackJson } from "../online/service/convex/model/codec";
import { randomBytes } from "node:crypto";
import { serviceBridge } from "./service-bridge";

let root: string;
let bridge: Awaited<ReturnType<typeof serviceBridge>>;
const savedHome = process.env.PLANBAN_HOME;

test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "planban-faces-"));
  process.env.PLANBAN_HOME = join(root, "home");
  bridge = await serviceBridge();
  resetCopyChecks();
});

test.afterEach(async () => {
  await bridge.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (savedHome === undefined) delete process.env.PLANBAN_HOME;
  else process.env.PLANBAN_HOME = savedHome;
});

type People = { cards: Record<string, { userId: string; agent: boolean; clientName: string | null; at: string; summary: string }> };
const people = () => onlineRequest<People>(bridge.url, "/api/v1/boards/roadmap/people");
const rowsOf = (table: string) => bridge.service.rows.filter((row) => row._table === table && row.boardId === "roadmap");

/** Each card's latest change as the per-card rows say it: what the people list returned before the summary. */
function fromRows() {
  const generation = bridge.service.rows.find((row) => row._table === "boards" && row.boardId === "roadmap").generation;
  return Object.fromEntries(rowsOf("cardChanges").filter((row) => row.generation === generation)
    .map((row) => [row.cardId, { userId: row.userId, agent: row.agent, clientName: row.clientName, at: row.at, summary: row.summary }]));
}

/** The tables a call reads. */
async function tablesRead<T>(run: () => Promise<T>) {
  const db = bridge.service.ctx.db;
  const query = db.query;
  const read: string[] = [];
  db.query = (table: string) => { read.push(table); return query(table); };
  try {
    return { result: await run(), read };
  } finally {
    db.query = query;
  }
}

async function sharedBoard() {
  const cwd = join(root, "project");
  await storage.initializeProject({ cwd, repoId: "roadmap", title: "Roadmap", updateAgents: false });
  for (const title of ["Alpha", "Beta", "Gamma"]) await storage.createCard({ cwd, title });
  await onlineLogin(bridge.url, { devUser: "ana" });
  await takeOnline(bridge.url, cwd);
  await bridge.service.ctx.db.insert("members", { boardId: "roadmap", userId: "ben", role: "editor" });
  return cwd;
}

test("the people list reads one summary row, not every card's row, and says what the rows say", async () => {
  const cwd = await sharedBoard();
  // Take Online seeded every card.
  assert.deepEqual(Object.keys((await people()).cards).sort(), ["alpha", "beta", "gamma"]);

  await storage.updateCard({ cwd, cardId: "alpha", summary: "Ana's agent", baseRevision: (await storage.loadState(cwd)).roadmap.revision, actor: "agent" });
  await storage.updateCard({ cwd, cardId: "beta", summary: "Ana's own", baseRevision: (await storage.loadState(cwd)).roadmap.revision });
  await storage.writeDoc({ cwd, cardId: "gamma", kind: "spec", markdown: "# A spec", expectedMtimeMs: (await storage.readDoc({ cwd, cardId: "gamma", kind: "spec" })).mtimeMs });

  const { result, read } = await tablesRead(people);
  assert.deepEqual(result.cards, fromRows());
  assert.equal(result.cards.alpha!.userId, "ana");
  assert.equal(result.cards.alpha!.agent, true);
  assert.equal(result.cards.beta!.agent, false);
  assert.equal(result.cards.beta!.summary, (await people()).cards.beta!.summary);
  assert.notEqual(result.cards.gamma!.summary, "Took the board online", "a document change counts");
  assert.ok(!read.includes("cardChanges"), `read ${read.join(", ")}`);
  assert.equal(read.filter((table) => table === "cardFaces").length, 1);
  assert.equal(rowsOf("cardFaces").length, 1, "one summary for the live board");
});

test("a board without a summary still lists the same, and the backfill builds it", async () => {
  const cwd = await sharedBoard();
  await storage.updateCard({ cwd, cardId: "alpha", summary: "Changed", baseRevision: (await storage.loadState(cwd)).roadmap.revision });
  const before = (await people()).cards;
  // As on the live service before this change: rows only.
  for (const row of rowsOf("cardFaces")) await bridge.service.ctx.db.delete(row._id);

  const { result: fallback, read } = await tablesRead(people);
  assert.deepEqual(fallback.cards, before);
  assert.ok(read.includes("cardChanges"), "without a summary it reads the rows");

  await bridge.service.call(internal.people.backfillCardFaces, {});
  await bridge.service.runJobs();
  assert.equal(rowsOf("cardFaces").length, 1);
  assert.deepEqual(unpackJson(rowsOf("cardFaces")[0].cards), fromRows());
  assert.deepEqual((await people()).cards, before);
  // Running it again changes nothing.
  await bridge.service.call(internal.people.backfillCardFaces, {});
  await bridge.service.runJobs();
  assert.equal(rowsOf("cardFaces").length, 1);

  // The next change after a missing summary builds it from the rows, then adds itself.
  for (const row of rowsOf("cardFaces")) await bridge.service.ctx.db.delete(row._id);
  await storage.updateCard({ cwd, cardId: "beta", summary: "Changed too", baseRevision: (await storage.loadState(cwd)).roadmap.revision });
  assert.deepEqual(unpackJson(rowsOf("cardFaces")[0].cards), fromRows());
  assert.deepEqual(Object.keys(fromRows()).sort(), ["alpha", "beta", "gamma"]);
});

test("a summary too large to store is dropped: edits still save and the list reads the rows", async () => {
  const cwd = await sharedBoard();
  const generation = bridge.service.rows.find((row) => row._table === "boards" && row.boardId === "roadmap").generation;
  // Long change texts that don't compress, on many cards: well over what one document should hold.
  for (let i = 0; i < 700; i += 1) {
    await bridge.service.ctx.db.insert("cardChanges", { boardId: "roadmap", generation, cardId: `old-${i}`, userId: "ana", agent: false, clientName: null, at: new Date().toISOString(), summary: randomBytes(1500).toString("base64") });
  }
  // Rows written directly aren't in the summary: drop it so the next change rebuilds it from them.
  for (const row of rowsOf("cardFaces")) await bridge.service.ctx.db.delete(row._id);
  await storage.updateCard({ cwd, cardId: "alpha", summary: "Still saves", baseRevision: (await storage.loadState(cwd)).roadmap.revision });
  assert.equal((await storage.loadState(cwd)).roadmap.roadmapItems.find((item) => item.id === "alpha")!.summary, "Still saves");
  assert.equal(rowsOf("cardFaces").length, 0);
  assert.deepEqual((await people()).cards, fromRows());
});

test("a board with one person doesn't read the summary: faces show only on shared boards", async () => {
  const cwd = join(root, "solo");
  await storage.initializeProject({ cwd, repoId: "roadmap", title: "Roadmap", updateAgents: false });
  await storage.createCard({ cwd, title: "Alpha" });
  await onlineLogin(bridge.url, { devUser: "ana" });
  await takeOnline(bridge.url, cwd);
  await storage.updateCard({ cwd, cardId: "alpha", summary: "Changed", baseRevision: (await storage.loadState(cwd)).roadmap.revision });

  const { result, read } = await tablesRead(() => onlineRequest<People & { shared: boolean; people: Array<{ userId: string }> }>(bridge.url, "/api/v1/boards/roadmap/people"));
  assert.equal(result.shared, false);
  assert.deepEqual(result.cards, {});
  assert.deepEqual(result.people.map((person) => person.userId), ["ana"]);
  assert.ok(!read.includes("cardFaces") && !read.includes("cardChanges"), `read ${read.join(", ")}`);
  // The summary is still kept, so faces appear as soon as someone joins.
  assert.equal(rowsOf("cardFaces").length, 1);
  await bridge.service.ctx.db.insert("members", { boardId: "roadmap", userId: "ben", role: "editor" });
  assert.deepEqual((await people()).cards, fromRows());
});
