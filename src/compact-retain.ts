// The newest part of a Claude session kept word for word through Claude Code's `/compact`.
//
// `/compact` summarizes the whole conversation and keeps only its last round. The transcript row
// it writes for the compaction, `compact_boundary`, lists the rows kept after the summary in
// `compactMetadata.preservedMessages`, and `--resume` splices exactly those rows back in right
// after the summary. Widening that list to the newest share of the conversation, on a CLI that is
// then started again with `--resume`, keeps that share verbatim. Nothing here writes: these
// functions read transcript text and answer the replacement row.
import z from "@deepseek-ai/schemastery";
import { isJsonValue, isRec } from "./decode.js";
import type { CompactionService, JsonValue } from "./dsh.js";

/** dsh's own default: the newest 16% of the window stays verbatim (`dsh-compaction-basic`). */
export const DEFAULT_RETAIN_RATIO = 0.16;

/** dsh 0.4's own cap on the newest messages a checkpoint quotes (`dsh-compaction-basic`). */
const DEFAULT_QUOTE_TOKENS = 32_768;

/** What one image or document block costs, roughly, since its base64 says nothing about tokens. */
const ATTACHED_FILE_TOKENS = 1600;

/** A `data` string longer than this is an attached file's base64, not text the model reads. */
const INLINE_DATA_CHARS = 1000;

/** How much of the transcript's end one retention reads: an SSH read buffers at most 8 MB. Not sized
 *  by the budget: the CLI's own records and attached files' base64 sit between the messages, in no
 *  proportion to their tokens, and a read that ends too early cuts the tail short. */
export const RETENTION_READ = 6 * 1024 * 1024;

/** The tool that reads back what a compaction cut or left out (`compact-recall.ts`). */
export const RECALL_TOOL = "compact_recall";

/** The least worth keeping of a trimmed tool result, in tokens. */
const TRIM_FLOOR = 400;

/** What the line that marks a cut costs, at most. */
const TRIM_LINE = 50;

/** How much of the first kept message the summary instructions quote to name the cut. */
const EXCERPT_CHARS = 100;

const Block = z.object({
  type: z.string().default(""),
  id: z.string().default(""),
  tool_use_id: z.string().default(""),
  text: z.string().default(""),
  name: z.string().default(""),
  /** A tool result's: text, or blocks. */
  content: z.union([z.string(), z.array(z.object({ text: z.string().default("") }))]).default(""),
});

const Uuids = z.object({
  anchorUuid: z.string().default(""),
  uuids: z.array(z.string()).default([]),
});

const RowSchema = z.object({
  type: z.string().default(""),
  subtype: z.string().default(""),
  uuid: z.string().default(""),
  parentUuid: z.union([z.string(), z.const(null)]).default(null),
  logicalParentUuid: z.union([z.string(), z.const(null)]).default(null),
  isSidechain: z.boolean().default(false),
  isCompactSummary: z.boolean().default(false),
  /** This module's own mark on the shortened copy of a row kept past the cap (`trimmedRows`). */
  trimmedCopy: z.boolean().default(false),
  message: z
    .object({
      id: z.string().default(""),
      content: z.union([z.string(), z.array(Block)]).default(""),
    })
    .default({ id: "", content: "" }),
  compactMetadata: z
    .object({
      preservedMessages: Uuids.required(false),
    })
    .required(false),
});

type Row = ReturnType<typeof RowSchema>;

/** One transcript row with where its line sits in the text it was read from. */
interface Line {
  row: Row;
  /** The line's first and one-past-last character in that text, newline excluded. */
  start: number;
  end: number;
  /** What the row costs in the model's context, estimated (`estimateTokens`). */
  tokens: number;
}

/** How much of the newest conversation to keep, in tokens. */
export interface TailSize {
  /** What to come closest to. */
  budget: number;
  /** What not to exceed; a newest round that does is kept with its tool results trimmed. */
  cap: number;
  /** Whether the session has `compact_recall`, for the line that marks a cut. */
  recall?: boolean;
}

/** Retention settings as dsh's compaction service holds them, global and per model. */
export type RetentionSettings = NonNullable<CompactionService["config"]>;

/**
 * The verbatim budget in tokens, resolved the way dsh resolves its own: an exact provider/model
 * policy's `retainTokens` or `retainRatio` first, then the global pair, then the 16% default. A
 * ratio is of the whole window; dsh takes it of the window less its own output reservation, which
 * this route does not have, since Claude Code picks its own output cap. Zero with no window.
 *
 * dsh 0.4 keeps that tail only under `retainTail`. Otherwise it quotes the newest messages inside
 * its checkpoint, up to the smaller of `quoteRatio` of the window and `quoteTokens`; a Claude
 * session keeps that much word for word instead.
 */
export function retainBudget(
  settings: RetentionSettings | undefined,
  route: { provider: string; model: string } | undefined,
  window: number | undefined,
): number {
  const policy = settings?.modelPolicies?.find(
    (p) => p.provider === route?.provider && p.model === route?.model,
  );

  if ((policy?.retainTail ?? settings?.retainTail) === false) {
    const cap = policy?.quoteTokens ?? settings?.quoteTokens ?? DEFAULT_QUOTE_TOKENS;
    const share = policy?.quoteRatio ?? settings?.quoteRatio ?? DEFAULT_RETAIN_RATIO;

    return window !== undefined && Number.isFinite(window) && window > 0
      ? Math.max(0, Math.floor(Math.min(cap, window * share)))
      : 0;
  }

  const own = policy?.retainTokens ?? policy?.retainRatio;
  const tokens = own === undefined ? settings?.retainTokens : policy?.retainTokens;

  if (tokens !== undefined) {
    return Math.max(0, Math.floor(tokens));
  }

  const ratio =
    (own === undefined ? settings?.retainRatio : policy?.retainRatio) ?? DEFAULT_RETAIN_RATIO;

  if (window === undefined || !Number.isFinite(window) || window <= 0) {
    return 0;
  }

  return Math.max(0, Math.floor(window * ratio));
}

/** Tokens for a stretch of text, estimated without a tokenizer: a quarter token per ASCII
 *  character, one per other character, which keeps Chinese or Japanese text from reading as a
 *  quarter of its real cost. */
export function estimateTokens(text: string): number {
  let ascii = 0;

  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) {
      ascii++;
    }
  }

  return Math.ceil(ascii / 4 + (text.length - ascii));
}

/** What the model reads of a row, priced: a message's content, or an attachment (a file the CLI
 *  attached, a reminder) as a whole. Signatures are dropped and attached files counted at one
 *  fixed cost each instead of by their base64. A `prompt_snapshot` costs nothing: it is the CLI's
 *  own record of its system prompt, which no message carries. */
function rowTokens(line: string): number {
  let files = 0;
  let parsed: unknown;

  try {
    parsed = JSON.parse(line);
  } catch {
    return 0;
  }

  if (!isRec(parsed)) {
    return 0;
  }

  if (isRec(parsed.attachment) && parsed.attachment.type === "prompt_snapshot") {
    return 0;
  }

  const content: unknown =
    (isRec(parsed.message) ? parsed.message.content : undefined) ?? parsed.attachment ?? "";

  if (!isJsonValue(content)) {
    return 0;
  }

  const text = JSON.stringify(content, (key: string, value: JsonValue) => {
    if (key === "signature") {
      return undefined;
    }

    if (key === "data" && JSON.stringify(value).length > INLINE_DATA_CHARS) {
      files++;

      return "";
    }

    return value;
  });

  return estimateTokens(text) + files * ATTACHED_FILE_TOKENS;
}

/** Every row in `text` that parses, with its place. A first line cut by a read offset fails to
 *  parse and is skipped like any other non-row line. */
function rowsOf(text: string): Array<Line> {
  const out: Array<Line> = [];
  let start = 0;

  while (start < text.length) {
    const nl = text.indexOf("\n", start);
    const end = nl < 0 ? text.length : nl;
    const line = text.slice(start, end);

    if (line.trim() !== "") {
      try {
        const parsed: unknown = JSON.parse(line);

        if (isRec(parsed)) {
          out.push({ row: RowSchema(parsed), start, end, tokens: rowTokens(line) });
        }
      } catch {
        // not a row
      }
    }

    start = end + 1;
  }

  return out;
}

/** The blocks of a row's message, empty for a plain string. */
const blocksOf = (row: Row) => (Array.isArray(row.message.content) ? row.message.content : []);

/** The conversation ending at `leaf`, oldest first, walked back through `parentUuid` until a row
 *  with no parent or one outside the text that was read. A later copy of a row wins, as in the
 *  CLI's own loader. `past`: goes on at an earlier compaction, whose row names what came before it. */
function chainTo(lines: Array<Line>, leaf: string, past = false): Array<Line> {
  const byUuid = new Map<string, Line>();

  for (const l of lines) {
    if (l.row.uuid !== "") {
      byUuid.set(l.row.uuid, l);
    }
  }

  const chain: Array<Line> = [];
  const seen = new Set<string>();
  let at: string | null = leaf;

  while (at !== null && !seen.has(at)) {
    seen.add(at);
    const l = byUuid.get(at);

    if (!l) {
      break;
    }

    chain.push(l);
    at = l.row.parentUuid ?? (past ? l.row.logicalParentUuid : null);
  }

  return withParallelCalls(chain.toReversed(), byUuid, seen);
}

/** The ids of a row's blocks of one kind: the calls it makes, or the calls it answers. */
const toolIds = (row: Row, type: "tool_use" | "tool_result"): Array<string> =>
  blocksOf(row).flatMap((b) =>
    b.type === type ? [type === "tool_use" ? b.id : b.tool_use_id] : [],
  );

/**
 * `chain` with the rows of parallel tool calls the walk back missed. Claude Code writes one message's
 * calls as rows of their own and each result as a child of its own call, so the conversation goes on
 * from one of the results and the others hang beside it. Each message's missing rows, calls before
 * results, go in after the last of its rows on the chain, as the CLI's own loader puts them back.
 * Each call goes in once and only with its result: a second copy of either (a rewritten row) or a
 * call left open would have the API refuse every request made from the kept rows.
 */
function withParallelCalls(
  chain: Array<Line>,
  byUuid: Map<string, Line>,
  onChain: Set<string>,
): Array<Line> {
  const lastOf = new Map<string, Line>();
  const called = new Map<string, string>(); // call id → the message that makes it
  const answered = new Set<string>();

  for (const l of chain) {
    const { id } = l.row.message;

    if (l.row.type === "assistant" && id !== "") {
      lastOf.set(id, l);
      toolIds(l.row, "tool_use").forEach((call) => called.set(call, id));
    }

    toolIds(l.row, "tool_result").forEach((call) => answered.add(call));
  }

  const aside = [...byUuid.values()].filter((l) => !onChain.has(l.row.uuid) && !l.row.isSidechain);
  const results = new Map<string, Line>();

  for (const l of aside) {
    for (const call of toolIds(l.row, "tool_result")) {
      if (!answered.has(call) && !results.has(call)) {
        results.set(call, l);
      }
    }
  }

  const missing = new Map<string, { calls: Array<Line>; results: Set<Line> }>();

  const missingOf = (id: string) => {
    const group = missing.get(id) ?? { calls: [], results: new Set<Line>() };
    missing.set(id, group);

    return group;
  };

  for (const l of aside) {
    const { type, message } = l.row;
    const ids = toolIds(l.row, "tool_use");

    if (
      type === "assistant" &&
      lastOf.has(message.id) &&
      ids.length > 0 &&
      ids.every((call) => !called.has(call) && results.has(call))
    ) {
      ids.forEach((call) => called.set(call, message.id));
      missingOf(message.id).calls.push(l);
    }
  }

  for (const [call, l] of results) {
    const id = called.get(call);

    if (id !== undefined) {
      missingOf(id).results.add(l);
    }
  }

  return chain.flatMap((l) => {
    const { id } = l.row.message;
    const group = lastOf.get(id) === l ? missing.get(id) : undefined;

    return group ? [l, ...group.calls, ...group.results] : [l];
  });
}

/** How many of `chars` from the front fit `room` tokens, priced as the JSON a row's cost is taken of. */
function fitting(chars: ReadonlyArray<string>, room: number): number {
  let cost = 0;

  const over = chars.findIndex((c) => {
    cost += c < "\u0080" ? (JSON.stringify(c).length - 2) / 4 : c.length;

    return cost > room;
  });

  return over < 0 ? chars.length : over;
}

/** `text` cut to about `room` tokens: its start and its end, and between them how much is gone. */
function trimmedText(text: string, room: number, recall: boolean): string {
  const chars = Array.from(text);
  const half = (room - TRIM_LINE) / 2;
  const head = chars.slice(0, fitting(chars, half)).join("");
  const end = chars.slice(chars.length - fitting(chars.toReversed(), half)).join("");
  const gone = estimateTokens(text) - estimateTokens(head) - estimateTokens(end);
  const where = recall ? `${RECALL_TOOL} returns it whole` : "the transcript has it whole";

  return `${head}\n[… about ${gone} tokens cut here when the context was compacted; ${where} …]\n${end}`;
}

/** What `rows` cost together. */
const tokensOf = (rows: Array<Line>): number => rows.reduce((sum, l) => sum + l.tokens, 0);

/** The texts of a row's tool results, each priced. */
const resultTexts = (row: Row) =>
  blocksOf(row)
    .filter((b) => b.type === "tool_result")
    .flatMap((b) => (Array.isArray(b.content) ? b.content.map((c) => c.text) : [b.content]))
    .map((text) => ({ text, tokens: estimateTokens(JSON.stringify(text)) }));

/**
 * Shortened copies of the rows in `tail` whose tool results take it past `cap`, by row id: the
 * largest results go down to one common size, and everything else in a row stays. A copy keeps its
 * row's id, so written further down the transcript it is the one Claude Code loads. Undefined when
 * the results are not what makes it too large.
 */
function trimmedRows(
  tail: Array<Line>,
  text: string,
  { cap, recall = false }: TailSize,
): Map<string, string> | undefined {
  const results = tail.flatMap((l) => resultTexts(l.row));
  const sizes = results.map((r) => r.tokens).toSorted((x, y) => x - y);
  let room = cap - tokensOf(tail) + sizes.reduce((sum, n) => sum + n, 0);
  let level = 0;

  for (const [i, size] of sizes.entries()) {
    level = Math.floor(room / (sizes.length - i));

    if (size > level) {
      break;
    }

    room -= size;
  }

  if (level < TRIM_FLOOR) {
    return undefined;
  }

  const cut = new Map<JsonValue, string>(
    results.flatMap((r) =>
      r.tokens > level ? [[r.text, trimmedText(r.text, level, recall)] as const] : [],
    ),
  );

  // Written from the row's own text, so every field this module does not read stays as it was.
  return new Map(
    tail.flatMap((l) => {
      if (!resultTexts(l.row).some((r) => cut.has(r.text))) {
        return [];
      }

      const row: unknown = JSON.parse(text.slice(l.start, l.end));

      const copy = JSON.stringify(
        { ...(isRec(row) && row), trimmedCopy: true },
        (_key: string, value: JsonValue) => cut.get(value) ?? value,
      );

      return [[l.row.uuid, copy] as const];
    }),
  );
}

/**
 * The newest rows of `chain` to keep, starting at a point the API accepts after a summary: a user
 * prompt (no tool result in it) or the first row of an assistant message, with every earlier tool
 * call already answered, so no tool call is split from its result and no message from its other
 * rows. Never the whole conversation since the last summary: at least one assistant row stays before
 * the cut for the summary to cover. Progress rows are left out, as the CLI leaves them out of what
 * it keeps.
 *
 * The point that keeps closest to the budget wins, over it or under, the larger of two as close,
 * and none past the cap. At least the newest round is kept: past the cap, with its tool results
 * trimmed (`copies`, `trimmedRows`). Empty when that is not enough, or there is no such point.
 * `text` is what the chain was read from.
 */
function retainedTail(
  chain: Array<Line>,
  text: string,
  size: TailSize,
): { rows: Array<Line>; copies: Map<string, string> } {
  let floor = 0;
  chain.forEach((l, i) => {
    if (l.row.isCompactSummary || l.row.subtype === "compact_boundary") {
      floor = i + 1;
    }
  });
  const cuts = new Set<number>();
  const open = new Set<string>();
  let lastMessage = "";
  let replied = false;

  for (let i = floor; i < chain.length; i++) {
    const row = chain[i]?.row;

    if (!row) {
      continue;
    }

    const blocks = blocksOf(row);

    if (open.size === 0 && replied) {
      const prompt = row.type === "user" && !blocks.some((b) => b.type === "tool_result");

      const reply =
        row.type === "assistant" && row.message.id !== "" && row.message.id !== lastMessage;

      if (prompt || reply) {
        cuts.add(i);
      }
    }

    if (row.type === "assistant") {
      replied = true;
      lastMessage = row.message.id;

      for (const b of blocks) {
        if (b.type === "tool_use" && b.id !== "") {
          open.add(b.id);
        }
      }
    } else if (row.type === "user") {
      for (const b of blocks) {
        if (b.type === "tool_result") {
          open.delete(b.tool_use_id);
        }
      }
    }
  }

  const from = (at: number) => chain.slice(at).filter((l) => l.row.type !== "progress");
  let total = 0;
  let under = -1; // the last cut within the budget
  let kept = 0; // what it keeps

  for (let i = chain.length - 1; i >= floor; i--) {
    const l = chain[i];

    if (l && l.row.type !== "progress") {
      total += l.tokens;
    }

    if (!cuts.has(i)) {
      continue;
    }

    if (total <= size.budget) {
      under = i;
      kept = total;
      continue;
    }

    // The first cut past the budget: anything older only keeps more.
    if (under >= 0 && (total > size.cap || total - size.budget > size.budget - kept)) {
      break;
    }

    const rows = from(i);
    const copies = total > size.cap ? trimmedRows(rows, text, size) : new Map<string, string>();

    return copies ? { rows, copies } : { rows: [], copies: new Map() };
  }

  return { rows: under < 0 ? [] : from(under), copies: new Map() };
}

/** The first `EXCERPT_CHARS` of a row's text on one line, or "" for a row with none. */
function excerptOf(row: Row): string {
  const content = row.message.content;

  const text = Array.isArray(content)
    ? (content.find((b) => b.type === "text" && b.text !== "")?.text ?? "")
    : content;

  const flat = text.replaceAll(/\s+/g, " ").trim();

  return flat.length > EXCERPT_CHARS ? `${flat.slice(0, EXCERPT_CHARS)}…` : flat;
}

/** How the summary instructions name the first kept row. */
function describeCut(row: Row, kept: number): string {
  const excerpt = excerptOf(row);

  if (row.type === "user" && excerpt !== "") {
    return `the user message that begins "${excerpt}"`;
  }

  if (row.type === "assistant" && excerpt !== "") {
    return `your reply that begins "${excerpt}"`;
  }

  const tool = blocksOf(row).find((b) => b.type === "tool_use")?.name;

  if (row.type === "assistant" && tool) {
    return `your ${tool} call`;
  }

  return `the last ${kept} messages`;
}

/**
 * Instructions for `/compact` on the transcript as it stands before the compaction: summarize only
 * what comes before the rows that will be kept. Undefined when nothing would be kept. The rows
 * actually kept are chosen again after the compaction (`widenPreserved`), by the same rule on the
 * same rows, so the two agree unless the transcript changed in between.
 */
export function compactInstructions(text: string, size: TailSize): string | undefined {
  if (size.budget <= 0) {
    return undefined;
  }

  const lines = rowsOf(text);

  const leaf = lines.findLast(
    (l) =>
      l.row.uuid !== "" &&
      !l.row.isSidechain &&
      ["user", "assistant", "attachment", "system"].includes(l.row.type),
  );

  if (!leaf) {
    return undefined;
  }

  const { rows: tail } = retainedTail(chainTo(lines, leaf.row.uuid), text, size);
  const first = tail[0];

  if (!first) {
    return undefined;
  }

  return (
    `The newest part of this conversation, from ${describeCut(first.row, tail.length)} to the ` +
    "end, stays in the context word for word right after your summary. Summarize only what comes " +
    "before it, and do not repeat what comes after it."
  );
}

/**
 * What every summary carries about the people in the conversation. Claude Code's summary is
 * written in English and replaces the conversation itself, so without this the context after a
 * compaction holds the people's own words only as quotes inside English prose, and replies drift
 * into English for someone who writes in another language.
 */
export const PEOPLE_INSTRUCTIONS =
  "Open the summary with a short section on the people who write in this conversation (not " +
  "agents, tools or scheduled prompts): for each, their name, the language they write in, and " +
  "their newest message quoted word for word, and a line that replies to them are written in " +
  "that language. Write the rest of the summary in the language of the newest of those " +
  "messages, keeping names, paths, commands and code as they are.";

/**
 * What every summary keeps of the work itself. Claude Code's own instructions ask for a general
 * account; a compaction no one prepared (the automatic one, or one without a `keep`) otherwise
 * drops the reasons behind decisions, the approaches that already failed, and the line between
 * what was done and what was only proposed.
 */
export const WORK_INSTRUCTIONS =
  "In the summary keep decisions with their reasons, exact numbers, names, ids and paths, " +
  "approaches that failed and why, and work still pending or running; mark what was done apart " +
  "from what was only proposed.";

/**
 * What every summary says about skills. A skill's text reaches Claude as the result of dsh's
 * `skill` tool, so it is summarized away like any other result, and Claude Code re-attaches only
 * the skills its own Skill tool loaded.
 */
export const SKILL_INSTRUCTIONS =
  "The summary does not carry the text of loaded skills, and a paraphrase of a skill is not the " +
  "skill. Name every skill loaded in this conversation, those an earlier summary listed included, " +
  "with the work it covers, and say to load it again before continuing that work.";

/** The whole `/compact` argument: the people, work and skills sections, then each further
 *  note there is, in order (the verbatim-tail note, what the model asked to keep). */
export const summaryInstructions = (...notes: Array<string | undefined>): string =>
  [PEOPLE_INSTRUCTIONS, WORK_INSTRUCTIONS, SKILL_INSTRUCTIONS, ...notes].filter(Boolean).join(" ");

/** The boundary row as the CLI wrote it; only the metadata is touched. */

/** The replacement for the compaction's boundary row, or why there is none. `start` and `end`
 *  are the boundary line's character range in the text it was found in, newline excluded. `line` has
 *  the shortened copies of kept rows before the boundary, a line each; `trimmed` is their number. */
export type BoundaryEdit =
  | {
      kind: "edit";
      start: number;
      end: number;
      line: string;
      kept: number;
      tokens: number;
      trimmed: number;
    }
  | { kind: "skip"; why: string };

/**
 * The last compaction's boundary row with its kept list widened to the newest rows, as many as
 * `size` allows (`retainedTail`), read from the transcript's tail after the compaction. The rows are
 * those that led up to the compaction (the boundary's `logicalParentUuid`), and the kept rows keep
 * their anchor: the summary row, which the CLI splices them after. Skipped when the CLI already keeps
 * as much and within the cap, when its own kept rows are not all inside the wider list (a shape this
 * does not know), or when there is no summary row to anchor to.
 */
export function widenPreserved(text: string, size: TailSize): BoundaryEdit {
  if (size.budget <= 0) {
    return { kind: "skip", why: "no verbatim budget" };
  }

  const lines = rowsOf(text);
  const boundary = lines.findLast((l) => l.row.subtype === "compact_boundary");

  if (!boundary) {
    return { kind: "skip", why: "no compaction in the transcript's tail" };
  }

  const meta = boundary.row.compactMetadata;
  const leaf = boundary.row.logicalParentUuid;

  if (!meta || leaf === null) {
    return { kind: "skip", why: "the boundary names no prior row" };
  }

  const anchor =
    meta.preservedMessages?.anchorUuid ||
    lines.find((l) => l.row.isCompactSummary && l.row.parentUuid === boundary.row.uuid)?.row.uuid;

  if (!anchor) {
    return { kind: "skip", why: "no summary row to keep the rows after" };
  }

  const { rows: tail, copies } = retainedTail(chainTo(lines, leaf), text, size);
  const uuids = tail.map((l) => l.row.uuid);
  const cliKept = meta.preservedMessages?.uuids ?? [];

  if (uuids.length <= cliKept.length && copies.size === 0) {
    return { kind: "skip", why: "Claude Code keeps as much" };
  }

  const wide = new Set(uuids);

  if (!cliKept.every((u) => wide.has(u))) {
    return { kind: "skip", why: "Claude Code kept rows outside the newest stretch" };
  }

  // The row is rewritten from its own text, so every field this module does not read stays as
  // the CLI wrote it.
  const raw: unknown = JSON.parse(text.slice(boundary.start, boundary.end));

  if (!isRec(raw)) {
    return { kind: "skip", why: "the boundary row is not an object" };
  }

  const cliMetadata = isRec(raw.compactMetadata) ? raw.compactMetadata : undefined;

  const compactMetadata = {
    ...cliMetadata,
    // `allUuids` also lists rows the CLI held in memory but never wrote; these are all on disk.
    preservedMessages: { anchorUuid: anchor, uuids, allUuids: uuids },
    preservedSegment: { headUuid: uuids[0], anchorUuid: anchor, tailUuid: uuids.at(-1) },
  };

  return {
    kind: "edit",
    start: boundary.start,
    end: boundary.end,
    line: [...copies.values(), JSON.stringify({ ...raw, compactMetadata })].join("\n"),
    kept: uuids.length,
    tokens: tail.reduce((sum, l) => {
      const copy = copies.get(l.row.uuid);

      return sum + (copy === undefined ? l.tokens : rowTokens(copy));
    }, 0),
    trimmed: copies.size,
  };
}

/** The rows the last compaction was meant to keep and did not, oldest first, each as its line in the
 *  transcript, and how many tokens short of the amount the kept ones are. A row kept as a trimmed
 *  copy is one of them, whole. */
export type UnkeptTail = { rows: Array<string>; short: number };

/**
 * What of the newest `budget` tokens before the last compaction is not in the context after it. By
 * tokens alone: the row that crosses the budget counts in, and a compaction further back does not end
 * the stretch, since here nothing has to be a point the API accepts. Undefined when `text` holds no
 * compaction or not the row it followed.
 */
export function unkeptTail(text: string, budget: number): UnkeptTail | undefined {
  const lines = rowsOf(text);
  const boundary = lines.findLast((l) => l.row.subtype === "compact_boundary")?.row;

  const chain = boundary?.logicalParentUuid ? chainTo(lines, boundary.logicalParentUuid, true) : [];

  if (chain.length === 0) {
    return undefined;
  }

  const kept = new Set(boundary?.compactMetadata?.preservedMessages?.uuids);

  const whole = new Map(
    lines.flatMap((l) => (l.row.trimmedCopy ? [] : [[l.row.uuid, l] as const])),
  );

  const rows: Array<string> = [];
  let total = 0;
  let held = 0;

  for (const l of chain.toReversed()) {
    const { row } = l;

    if (row.type === "progress" || row.isCompactSummary || row.subtype === "compact_boundary") {
      continue;
    }

    const isKept = kept.has(row.uuid);

    if (isKept) {
      held += l.tokens;
    }

    if (isKept ? row.trimmedCopy : total < budget) {
      const { start, end } = whole.get(row.uuid) ?? l;
      rows.push(text.slice(start, end));
    }

    total += l.tokens;
  }

  return { rows: rows.toReversed(), short: Math.max(0, Math.min(budget, total) - held) };
}
