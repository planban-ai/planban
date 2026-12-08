// Who last changed each card, kept beside the board so a card that has been
// quiet for a long time still shows its face after older history is trimmed
// (owner decision 15: on shared boards every card shows who last changed it).
//
// Two copies: one row per card (`cardChanges`, read one card at a time) and
// one packed summary per board (`cardFaces`), which the people list reads in
// a single small document instead of every card's row. Every write here
// keeps both in step.
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { PlanbanRoadmap } from "../../../../src/core/types";
import type { BoardRows } from "./history";
import { packJson, unpackJson } from "./codec";

export interface CardChange {
  userId: string;
  /** True when the person's agent made the change. */
  agent: boolean;
  clientName: string | null;
  at: string;
  summary: string;
}

type Faces = Record<string, CardChange>;

const faceOf = (row: CardChange): CardChange => ({ userId: row.userId, agent: row.agent, clientName: row.clientName, at: row.at, summary: row.summary });

async function summaryRow(ctx: QueryCtx, at: BoardRows) {
  return ctx.db.query("cardFaces").withIndex("by_board_generation", (q) => q.eq("boardId", at.boardId).eq("generation", at.generation)).unique();
}

/** Every card's latest change, built from the per-card rows: the slow way, used only when no summary is stored yet. */
async function facesFromRows(ctx: QueryCtx, at: BoardRows): Promise<Faces> {
  const faces: Faces = {};
  for (const row of await ctx.db.query("cardChanges").withIndex("by_board_generation_card", (q) => q.eq("boardId", at.boardId).eq("generation", at.generation)).collect()) {
    faces[row.cardId] = faceOf(row);
  }
  return faces;
}

/** Each card's latest change on a board: one stored document. */
export async function cardFaces(ctx: QueryCtx, at: BoardRows): Promise<Faces> {
  const row = await summaryRow(ctx, at);
  return row ? unpackJson<Faces>(row.cards) : facesFromRows(ctx, at);
}

/** Applies changes to the board's summary, building it from the rows the first time. Call after the rows are written. */
export async function updateSummary(ctx: MutationCtx, at: BoardRows, changes: Faces, options: { create?: boolean } = {}) {
  const row = await summaryRow(ctx, at);
  if (!row) {
    // Without a summary, readers use the rows, which are already right.
    if (options.create === false) return;
    // The rows already hold these changes.
    await ctx.db.insert("cardFaces", { ...at, cards: packJson(await facesFromRows(ctx, at)) });
    return;
  }
  await ctx.db.patch(row._id, { cards: packJson({ ...unpackJson<Faces>(row.cards), ...changes }) });
}

async function writeRows(ctx: MutationCtx, at: BoardRows, changes: Faces) {
  for (const [cardId, change] of Object.entries(changes)) {
    const row = await ctx.db.query("cardChanges").withIndex("by_board_generation_card", (q) => q.eq("boardId", at.boardId).eq("generation", at.generation).eq("cardId", cardId)).unique();
    if (row) await ctx.db.patch(row._id, change);
    else await ctx.db.insert("cardChanges", { ...at, cardId, ...change });
  }
}

/** Records a change to these cards. */
export async function noteCardChanges(ctx: MutationCtx, at: BoardRows, cardIds: Iterable<string>, change: CardChange) {
  const changes: Faces = {};
  for (const cardId of cardIds) changes[cardId] = faceOf(change);
  if (!Object.keys(changes).length) return;
  await writeRows(ctx, at, changes);
  await updateSummary(ctx, at, changes);
}

/** Builds or rebuilds a board's summary from its rows (the backfill, and after rows change in bulk). */
export async function rebuildCardFaces(ctx: MutationCtx, at: BoardRows) {
  const cards = packJson(await facesFromRows(ctx, at));
  const row = await summaryRow(ctx, at);
  if (row) await ctx.db.patch(row._id, { cards });
  else await ctx.db.insert("cardFaces", { ...at, cards });
}

/**
 * After Take Online: each card's latest change from the history it arrived
 * with. Versions made in Local Mode carry no account, so they are the
 * owner's (or the owner's agents'); cards with no history are the owner's.
 */
export async function seedCardChanges(ctx: MutationCtx, at: BoardRows, roadmap: PlanbanRoadmap, ownerId: string, now: string) {
  const pending = new Set(roadmap.roadmapItems.map((item) => item.id));
  const changes: Faces = {};
  for await (const row of ctx.db.query("history").withIndex("by_board_version", (q) => q.eq("boardId", at.boardId).eq("generation", at.generation)).order("desc")) {
    if (pending.size === 0) break;
    const entry = row.entry as { createdAt: string; actor: string; summary: string; affectedCards?: string[]; affectedDocs?: Array<{ cardId: string }>; attribution?: { userId: string; clientName: string; actor: string } };
    const change: CardChange = entry.attribution
      ? { userId: entry.attribution.userId, agent: entry.attribution.actor === "agent", clientName: entry.attribution.actor === "agent" ? entry.attribution.clientName : null, at: entry.createdAt, summary: entry.summary }
      : { userId: ownerId, agent: entry.actor === "agent", clientName: null, at: entry.createdAt, summary: entry.summary };
    for (const cardId of [...(entry.affectedCards ?? []), ...(entry.affectedDocs ?? []).map((doc) => doc.cardId)]) {
      if (pending.delete(cardId)) changes[cardId] = change;
    }
  }
  for (const cardId of pending) changes[cardId] = { userId: ownerId, agent: false, clientName: null, at: now, summary: "Took the board online" };
  if (!Object.keys(changes).length) return;
  await writeRows(ctx, at, changes);
  await updateSummary(ctx, at, changes);
}
