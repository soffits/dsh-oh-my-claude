import type { CompactionService } from "./dsh.js";
/** dsh's own default: the newest 16% of the window stays verbatim (`dsh-compaction-basic`). */
export declare const DEFAULT_RETAIN_RATIO = 0.16;
/** How much of the transcript's end one retention reads: an SSH read buffers at most 8 MB. Not sized
 *  by the budget: the CLI's own records and attached files' base64 sit between the messages, in no
 *  proportion to their tokens, and a read that ends too early cuts the tail short. */
export declare const RETENTION_READ: number;
/** The tool that reads back what a compaction cut or left out (`compact-recall.ts`). */
export declare const RECALL_TOOL = "compact_recall";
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
export declare function retainBudget(settings: RetentionSettings | undefined, route: {
    provider: string;
    model: string;
} | undefined, window: number | undefined): number;
/** Tokens for a stretch of text, estimated without a tokenizer: a quarter token per ASCII
 *  character, one per other character, which keeps Chinese or Japanese text from reading as a
 *  quarter of its real cost. */
export declare function estimateTokens(text: string): number;
/**
 * Instructions for `/compact` on the transcript as it stands before the compaction: summarize only
 * what comes before the rows that will be kept. Undefined when nothing would be kept. The rows
 * actually kept are chosen again after the compaction (`widenPreserved`), by the same rule on the
 * same rows, so the two agree unless the transcript changed in between.
 */
export declare function compactInstructions(text: string, size: TailSize): string | undefined;
/**
 * What every summary carries about the people in the conversation. Claude Code's summary is
 * written in English and replaces the conversation itself, so without this the context after a
 * compaction holds the people's own words only as quotes inside English prose, and replies drift
 * into English for someone who writes in another language.
 */
export declare const PEOPLE_INSTRUCTIONS: string;
/**
 * What every summary keeps of the work itself. Claude Code's own instructions ask for a general
 * account; a compaction no one prepared (the automatic one, or one without a `keep`) otherwise
 * drops the reasons behind decisions, the approaches that already failed, and the line between
 * what was done and what was only proposed.
 */
export declare const WORK_INSTRUCTIONS: string;
/**
 * What every summary says about skills. A skill's text reaches Claude as the result of dsh's
 * `skill` tool, so it is summarized away like any other result, and Claude Code re-attaches only
 * the skills its own Skill tool loaded.
 */
export declare const SKILL_INSTRUCTIONS: string;
/** The whole `/compact` argument: the people, work and skills sections, then each further
 *  note there is, in order (the verbatim-tail note, what the model asked to keep). */
export declare const summaryInstructions: (...notes: Array<string | undefined>) => string;
/** The boundary row as the CLI wrote it; only the metadata is touched. */
/** The replacement for the compaction's boundary row, or why there is none. `start` and `end`
 *  are the boundary line's character range in the text it was found in, newline excluded. `line` has
 *  the shortened copies of kept rows before the boundary, a line each; `trimmed` is their number. */
export type BoundaryEdit = {
    kind: "edit";
    start: number;
    end: number;
    line: string;
    kept: number;
    tokens: number;
    trimmed: number;
} | {
    kind: "enough";
} | {
    kind: "skip";
    why: string;
};
/**
 * The last compaction's boundary row with its kept list widened to the newest rows, as many as
 * `size` allows (`retainedTail`), read from the transcript's tail after the compaction. The rows are
 * those that led up to the compaction (the boundary's `logicalParentUuid`), and the kept rows keep
 * their anchor: the summary row, which the CLI splices them after. Enough when the CLI already keeps
 * as much and within the cap; skipped when its own kept rows are not all inside the wider list (a shape this
 * does not know), or when there is no summary row to anchor to.
 */
export declare function widenPreserved(text: string, size: TailSize): BoundaryEdit;
/** The rows the last compaction was meant to keep and did not, oldest first, each as its line in the
 *  transcript, and how many tokens short of the amount the kept ones are. A row kept as a trimmed
 *  copy is one of them, whole. */
export type UnkeptTail = {
    rows: Array<string>;
    short: number;
};
/**
 * What of the newest `budget` tokens before the last compaction is not in the context after it. By
 * tokens alone: the row that crosses the budget counts in, and a compaction further back does not end
 * the stretch, since here nothing has to be a point the API accepts. Undefined when `text` holds no
 * compaction or not the row it followed.
 */
export declare function unkeptTail(text: string, budget: number): UnkeptTail | undefined;
