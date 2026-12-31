import type { UnkeptTail } from "./compact-retain.js";
import type { JsonValue, ToolSchema } from "./dsh.js";
/** The tool as the bridge lists it; Claude Code sees it as `mcp__dsh__compact_recall`. */
export declare const COMPACT_RECALL: ToolSchema;
/** The tool's answer: the page of `tail` the arguments ask for, or that there is none. Throws on
 *  arguments of the wrong kind. */
export declare function recallPage(tail: UnkeptTail, args: Record<string, JsonValue>): string;
/** The notice for a compaction that could not keep its tail, or undefined when what is missing is
 *  no more than a cut between messages costs. `tool`: whether the session has `compact_recall`. */
export declare function recallNotice(tail: UnkeptTail, budget: number, why: string, tool: boolean): string | undefined;
