import type { JsonValue } from "./dsh.js";
/** How full one session's context is, in tokens. `auto` is where automatic compaction fires,
 *  undefined when the session has none. */
export type ContextFill = {
    used: number;
    window: number;
    auto?: number;
};
/** The tool's name as dsh registers it; Claude Code sees it as `mcp__dsh__compact`. */
export declare const COMPACT_TOOL = "compact";
/** How much of the newest conversation a compaction the model asks for keeps word for word. */
export declare const TAIL_LEVELS: readonly ["short", "normal", "full"];
export type TailLevel = (typeof TAIL_LEVELS)[number];
/** What the model asked for: the text to put back after the summary, and how much to keep. */
export type CompactRequest = {
    keep: string;
    tail: TailLevel;
};
/** The `compact` tool as dsh's tool registry takes it. `run` gets the calling agent and the
 *  request, its text trimmed, and answers what the model reads back. */
export declare function compactTool<A>(run: (agent: A, request: CompactRequest) => Promise<string>, subagentNow?: boolean): {
    name: string;
    description: string;
    parameters: {
        type: string;
        properties: {
            keep: {
                type: string;
                description: string;
            };
            tail: {
                type: string;
                enum: ("full" | "normal" | "short")[];
                description: string;
            };
        };
        additionalProperties: boolean;
    };
    output: {
        schema: {
            type: string;
        };
        render: (_args: Record<string, JsonValue>, value: JsonValue) => {
            type: string;
            text: string;
        }[];
    };
    execute(args: Record<string, JsonValue>, exec: {
        agent?: A;
    }): Promise<string>;
};
/** A token count as people read it: 412k, 1M, 1.05M. */
export declare function tokensText(n: number): string;
/** One line on how full the context is, where automatic compaction fires and how far off it is.
 *  The distance is in tokens: a share of the window says little about how much work still fits. */
export declare function fillText(fill: ContextFill): string;
/** What the tool answers once the compaction is set to run: the fill, and, when the newest `tail`
 *  tokens will stay word for word, the most it can free, so a compaction that would free little
 *  shows it. */
export declare const scheduledText: (fill: ContextFill | undefined, tail?: number) => string;
/** What a subagent's call answers: it cannot pick the moment, so its text waits for the automatic
 *  compaction. */
export declare const storedText: (fill: ContextFill | undefined, keep: string) => string;
/** What a subagent's call answers when it compacts at its next step: the compaction follows this
 *  answer, so the model is told to expect the summary, not to wrap up. */
export declare const rolloverText: (fill: ContextFill | undefined, tail?: number) => string;
/** The prompt that carries a session's work on once its context was compacted in its turn, at its
 *  own `ask` or not, or its `/compact` could not run (`why`). Its kept text comes
 *  first, since the compaction was made at its request, then what the compaction could not keep
 *  (`lost`). */
export declare const rolloverPrompt: (ask: {
    keep: string;
} | undefined, why?: string, lost?: string) => string;
/** The notice level a session has just reached, by rank from the lowest (0): the highest of
 *  `levels` (shares of the way to automatic compaction) that the fill is at or past now and was
 *  below at the last measure. Undefined when none was crossed, the session has no automatic
 *  compaction, or no level is on. A last measure that is not known (the first one, or one lost to
 *  a restart) counts as below every level, so a session past a level hears it once more rather
 *  than not at all. */
export declare function noticeLevel(levels: ReadonlyArray<number>, fill: ContextFill, before: number | undefined): number | undefined;
/**
 * The line a top-level session gets at the end of a turn that crossed a notice level. The first
 * level asks for nothing new in the work, only for a compaction at the next closed point: a model
 * told it is short of room tends to wrap up early, which costs more than the compaction saves.
 * Any later level says the automatic one is close and asks for the compaction within the turn.
 */
export declare function fillNotice(fill: ContextFill, level: number, before?: number): string;
/** The line a subagent gets in the middle of its task when it crosses the first notice level. */
export declare const workerNotice: (fill: ContextFill, now?: boolean) => string;
/** What replaces a transcript's `.jsonl` in the name of its keep file. */
export declare const KEEP_FILE_SUFFIX = ".compact-keep";
/** The file beside a session's transcript that holds its stored `keep` for Claude Code's hooks. */
export declare const keepFileOf: (transcript: string) => string;
/** The note put back after the summary opens with this, then the model's own text unchanged. */
export declare const KEEP_NOTE_HEAD = "[Oh My Claude] Before this compaction you wrote what had to survive it. Here it is, word for word:\n\n";
/** And closes with this: the summary is not all there is. */
export declare const KEEP_NOTE_TAIL: string;
/** The note put back after the summary, carrying the model's own text unchanged. */
export declare const keepNote: (keep: string) => string;
/** The note a session gets when the compaction it asked for did not run. */
export declare const notRunNote: (why: string) => string;
/** What the summary is told before the text the model wants kept. */
export declare const KEEP_INSTRUCTIONS_HEAD: string;
/** What Claude Code's `/compact` is told about the text the model wants kept. On one line, since
 *  it rides in the command's argument; the note after the summary keeps its own layout. */
export declare const keepInstructions: (keep: string) => string | undefined;
