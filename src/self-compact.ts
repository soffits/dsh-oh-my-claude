// Compaction the model asks for itself: the `compact` tool, the note that carries what it wants
// kept past the summary, and the lines that tell it how full its context is. Automatic compaction
// fires on a token count wherever the work happens to be; a model that sees the count and can
// compact at a break of its own choosing avoids being cut off mid-task.

import z from "@deepseek-ai/schemastery";
import { stringOf } from "./decode.js";
import type { JsonValue } from "./dsh.js";

/** How full one session's context is, in tokens. `auto` is where automatic compaction fires,
 *  undefined when the session has none. */
export type ContextFill = { used: number; window: number; auto?: number };

/** The tool's name as dsh registers it; Claude Code sees it as `mcp__dsh__compact`. */
export const COMPACT_TOOL = "compact";

/** How much of the newest conversation a compaction the model asks for keeps word for word. */
export const TAIL_LEVELS = ["short", "normal", "full"] as const;

export type TailLevel = (typeof TAIL_LEVELS)[number];

/** What the model asked for: the text to put back after the summary, and how much to keep. */
export type CompactRequest = { keep: string; tail: TailLevel };

const DESCRIPTION =
  "Compact this conversation once the current turn ends. An older stretch is replaced by a " +
  "summary, the newest part stays word for word, and keep comes back word for word after it. " +
  "When to compact is yours to decide. Every step re-reads the whole context, so a long one " +
  "makes each step slower and dearer; a compaction loses what the summary leaves out, takes " +
  "about a minute, and frees little while the context is still small. A good moment is a closed " +
  "point after which the older context is no longer needed as it is: the task or sub-task is " +
  "finished and reported, nothing is half edited, no result you are waiting for is unread. The " +
  "context notices say how near the automatic compaction is; you need not wait for them. " +
  "Compacting does not reset tone or reply language. " +
  "Being near the limit is never a reason to shorten, hurry or hand off the work: " +
  "finish the unit properly, then compact. Make it the last tool call of the turn, right before " +
  "your reply, so keep is current. Answers how full the context is and about how much this " +
  "frees. In a subagent, which cannot pick the moment, it stores keep for the automatic " +
  "compaction instead.";

const DESCRIPTION_NOW = DESCRIPTION.replace(
  /Compact this conversation once the current turn ends\./,
  "Compact this conversation. In a top-level session it runs once the current turn ends; in a subagent it runs at your next step, and you carry on from the summary in the same task.",
)
  .replace(
    /Make it the last tool call of the turn, right before your reply, so keep is current\./,
    "In a top-level session make it the last tool call of the turn, right before your reply; in a subagent call it at a closed point inside the task, and put in keep what the next step needs.",
  )
  .replace(
    / In a subagent, which cannot pick the moment, it stores keep for the automatic compaction instead\./,
    "",
  );

const KEEP_PARAM =
  "What must survive exactly, in your own words, written as a hand-off to yourself: the " +
  "person's own words that still matter, quoted in their language; promises not yet kept; " +
  "decisions and why; what was tried and failed, so it is not tried again; exact names, ids, " +
  "paths and numbers you will need, including helpers and jobs still running; what is done as " +
  "opposed to only proposed; the next step. If you cannot say this in a few lines, the work is " +
  "not at a closed point yet: save progress to a file first. It is put back word for word right " +
  "after the summary.";

const TAIL_PARAM =
  "How much of the newest conversation stays word for word. normal (the default) suits most " +
  "breaks. short keeps only the last exchange or two: only when the subject is closed and keep " +
  "carries everything still needed. full keeps the most: when work is in flight and you still " +
  "need its recent output as it is.";

/** The tool's arguments; a `keep` that is not a string, or a `tail` that is not a level, fails the
 *  call. */
const CompactArgs = z.object({
  keep: z.string().default(""),
  tail: z.union(TAIL_LEVELS).default("normal"),
});

/** The `compact` tool as dsh's tool registry takes it. `run` gets the calling agent and the
 *  request, its text trimmed, and answers what the model reads back. */
export function compactTool<A>(
  run: (agent: A, request: CompactRequest) => Promise<string>,
  subagentNow = false,
) {
  return {
    name: COMPACT_TOOL,
    description: subagentNow ? DESCRIPTION_NOW : DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        keep: { type: "string", description: KEEP_PARAM },
        tail: { type: "string", enum: [...TAIL_LEVELS], description: TAIL_PARAM },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: "string" },
      render: (_args: Record<string, JsonValue>, value: JsonValue) => [
        { type: "text", text: stringOf(value) ?? JSON.stringify(value) },
      ],
    },
    async execute(args: Record<string, JsonValue>, exec: { agent?: A }): Promise<string> {
      if (exec.agent === undefined) {
        throw new Error(`${COMPACT_TOOL} needs a calling agent`);
      }

      const { keep, tail } = CompactArgs(args);

      return run(exec.agent, { keep: keep.trim(), tail });
    },
  };
}

/** A token count as people read it: 412k, 1M, 1.05M. */
export function tokensText(n: number): string {
  if (n >= 1_000_000) {
    return `${Number((n / 1_000_000).toFixed(2))}M`;
  }

  if (n >= 1000) {
    return `${Math.round(n / 1000)}k`;
  }

  return String(Math.round(n));
}

/** `part` as a whole percentage of `whole`. */
const pct = (part: number, whole: number) => Math.round((part / whole) * 100);

/** One line on how full the context is, where automatic compaction fires and how far off it is.
 *  The distance is in tokens: a share of the window says little about how much work still fits. */
export function fillText(fill: ContextFill): string {
  const used = `${tokensText(fill.used)} of ${tokensText(fill.window)} tokens (${pct(fill.used, fill.window)}%)`;

  if (fill.auto === undefined) {
    return `Context in use: ${used}; no automatic compaction.`;
  }

  const left = fill.auto - fill.used;
  const when = left > 0 ? `about ${tokensText(left)} tokens from now` : "due now";

  return `Context in use: ${used}; automatic compaction at ${pct(fill.auto, fill.window)}%, ${when}.`;
}

/** What the tool answers once the compaction is set to run: the fill, and, when the newest `tail`
 *  tokens will stay word for word, the most it can free, so a compaction that would free little
 *  shows it. */
export const scheduledText = (fill: ContextFill | undefined, tail?: number): string =>
  [
    "Compaction runs once this turn ends. Whatever you put in keep comes back word for word right after the summary.",
    fill && fillText(fill),
    fill &&
      tail !== undefined &&
      `This frees at most about ${tokensText(Math.max(0, fill.used - tail))} tokens: the newest ${tokensText(tail)} or so stays word for word.`,
  ]
    .filter(Boolean)
    .join(" ");

/** What a subagent's call answers: it cannot pick the moment, so its text waits for the automatic
 *  compaction. */
export const storedText = (fill: ContextFill | undefined, keep: string): string =>
  [
    keep === ""
      ? "Nothing stored: pass keep with what must survive. A subagent cannot choose when compaction runs; automatic compaction does that during the task."
      : "Stored. A subagent cannot choose when compaction runs, but if automatic compaction happens during this task, this text goes into the summary instructions and comes back word for word after it. Call again to replace it. Keep working; do not wrap up early.",
    fill && fillText(fill),
  ]
    .filter(Boolean)
    .join(" ");

/** What a subagent's call answers when it compacts at its next step: the compaction follows this
 *  answer, so the model is told to expect the summary, not to wrap up. */
export const rolloverText = (fill: ContextFill | undefined, tail?: number): string =>
  [
    "Compacting right after this call: the older conversation is replaced by a summary, and what you put in keep follows it word for word. Carry on with the task from there; do not wrap up early, and do not call compact again until a new context notice asks for it.",
    fill && fillText(fill),
    fill &&
      tail !== undefined &&
      `This frees at most about ${tokensText(Math.max(0, fill.used - tail))} tokens: the newest ${tokensText(tail)} or so stays word for word.`,
  ]
    .filter(Boolean)
    .join(" ");

/** The prompt that carries a session's work on once its context was compacted in its turn, at its
 *  own `ask` or not, or its `/compact` could not run (`why`). Its kept text comes
 *  first, since the compaction was made at its request, then what the compaction could not keep
 *  (`lost`). */
export const rolloverPrompt = (
  ask: { keep: string } | undefined,
  why?: string,
  lost?: string,
): string =>
  [
    why === undefined
      ? `[Oh My Claude] Your context was compacted${ask ? " at your request" : ""}, in the middle of your task. The summary above and the messages after it are what remains of the earlier conversation. Carry on from where you were; this is no new request, and no reason to report.`
      : `[Oh My Claude] You asked to compact your context, but it could not run (${why}). Carry on with your task as you were; this is no new request, and no reason to report.`,
    why === undefined && ask?.keep ? keepNote(ask.keep) : "",
    lost,
  ]
    .filter(Boolean)
    .join("\n\n");

/** The notice level a session has just reached, by rank from the lowest (0): the highest of
 *  `levels` (shares of the way to automatic compaction) that the fill is at or past now and was
 *  below at the last measure. Undefined when none was crossed, the session has no automatic
 *  compaction, or no level is on. A last measure that is not known (the first one, or one lost to
 *  a restart) counts as below every level, so a session past a level hears it once more rather
 *  than not at all. */
export function noticeLevel(
  levels: ReadonlyArray<number>,
  fill: ContextFill,
  before: number | undefined,
): number | undefined {
  const { auto } = fill;

  if (auto === undefined) {
    return undefined;
  }

  const crossed = levels
    .filter((share) => share > 0)
    .toSorted((x, y) => x - y)
    .map((share) => auto * share)
    .findLastIndex((at) => fill.used >= at && (before === undefined || before < at));

  return crossed < 0 ? undefined : crossed;
}

/** How many turns like the last one still fit before automatic compaction, from how much the last
 *  turn added; undefined when that is not known or nothing was added. */
function turnsLeft(fill: ContextFill, before: number | undefined): number | undefined {
  const grew = before === undefined ? 0 : fill.used - before;

  if (fill.auto === undefined || grew <= 0) {
    return undefined;
  }

  return Math.floor((fill.auto - fill.used) / grew);
}

/**
 * The line a top-level session gets at the end of a turn that crossed a notice level. The first
 * level asks for nothing new in the work, only for a compaction at the next closed point: a model
 * told it is short of room tends to wrap up early, which costs more than the compaction saves.
 * Any later level says the automatic one is close and asks for the compaction within the turn.
 */
export function fillNotice(fill: ContextFill, level: number, before?: number): string {
  if (level > 0) {
    return (
      `[Oh My Claude] ${fillText(fill)} It will most likely run inside your next long turn, with a ` +
      `summary you did not shape. Finish the unit you are in, then call ${COMPACT_TOOL} with keep ` +
      "before this turn ends."
    );
  }

  const turns = turnsLeft(fill, before);
  const pace = turns === undefined ? "" : ` That is roughly ${turns} more turns like the last one.`;

  return (
    `[Oh My Claude] ${fillText(fill)}${pace} Keep working as you were: this is no reason to ` +
    `shorten or hurry anything. At the next closed point, call ${COMPACT_TOOL} with what must ` +
    "survive, as the last tool call of that turn."
  );
}

/** The line a subagent gets in the middle of its task when it crosses the first notice level. */
export const workerNotice = (fill: ContextFill, now = false): string =>
  now
    ? `[Oh My Claude] ${fillText(fill)} At the next closed point in your task (a sub-task done, nothing half edited), call ${COMPACT_TOOL} with keep: it compacts at your next step and you carry on from the summary. Do not wrap up early.`
    : `[Oh My Claude] ${fillText(fill)} Automatic compaction will run inside this task, and you cannot choose the moment. Call ${COMPACT_TOOL} with keep now so the summary carries what you need, then keep working as you were: do not wrap up early.`;

/** What replaces a transcript's `.jsonl` in the name of its keep file. */
export const KEEP_FILE_SUFFIX = ".compact-keep";

/** The file beside a session's transcript that holds its stored `keep` for Claude Code's hooks. */
export const keepFileOf = (transcript: string): string =>
  `${transcript.replace(/\.jsonl$/, "")}${KEEP_FILE_SUFFIX}`;

/** The note put back after the summary opens with this, then the model's own text unchanged. */
export const KEEP_NOTE_HEAD =
  "[Oh My Claude] Before this compaction you wrote what had to survive it. Here it is, word for word:\n\n";

/** And closes with this: the summary is not all there is. */
export const KEEP_NOTE_TAIL =
  "\n\nThe conversation before the summary is still on disk in full; the summary names the " +
  "transcript. When exact wording or a detail the summary left out matters, look it up there " +
  "instead of guessing or asking again.";

/** The note put back after the summary, carrying the model's own text unchanged. */
export const keepNote = (keep: string): string => `${KEEP_NOTE_HEAD}${keep}${KEEP_NOTE_TAIL}`;

/** The note a session gets when the compaction it asked for did not run. */
export const notRunNote = (why: string): string =>
  `[Oh My Claude] The compaction you asked for did not run (${why}). The conversation is as it was; call ${COMPACT_TOOL} again at the next break if it is still needed.`;

/** What the summary is told before the text the model wants kept. */
export const KEEP_INSTRUCTIONS_HEAD =
  "The assistant wrote what must survive this compaction, quoted at the end of these " +
  "instructions. It is put back word for word right after your summary, so do not copy it, but " +
  "keep in the summary what is needed to act on it. The text:";

/** What Claude Code's `/compact` is told about the text the model wants kept. On one line, since
 *  it rides in the command's argument; the note after the summary keeps its own layout. */
export const keepInstructions = (keep: string): string | undefined =>
  keep === "" ? undefined : `${KEEP_INSTRUCTIONS_HEAD} ${keep.replaceAll(/\s+/g, " ")}`;
