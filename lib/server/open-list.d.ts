import type { JsonValue, Session, SessionEvent } from "./dsh.js";
/** The hook callback the plugin registers with Claude Code (`compactHooks`). */
export declare const LIST_HOOK = "omc-open-list";
/** The `initialize` request's hooks: after every compaction, whoever asked for it, Claude Code asks
 *  the plugin what to add to the context before its next model call. A second `initialize` on the
 *  same process replaces the registration (probed on 2.1.353). */
export declare const compactHooks: {
    SessionStart: {
        matcher: string;
        hookCallbackIds: string[];
        timeout: number;
    }[];
};
/** The list opens with this. */
export declare const LIST_NOTE_HEAD = "[Oh My Claude] The conversation was compacted. These items of your task list are still open, word for word:";
/** The newest `todo/write` list in `events`, whole; empty when there is none. */
export declare function newestTodos(events: ReadonlyArray<SessionEvent>): Array<JsonValue>;
/** The note for a session's still-open items, or undefined when nothing is open. A subagent's log
 *  can open with its parent's events: a list from there is the parent's work, not its own. */
export declare function openListNote(session: Session): string | undefined;
/**
 * Whether the step about to run on `provider` reads a dsh compaction that no list has followed.
 * Claude Code's own context is told by the hook, so a summary made on the Claude route the step
 * runs on (`claude`: the routes the plugin mounts) owes nothing; a step on another route reads dsh's
 * copy, which has only the summary.
 */
export declare function listOwed(events: ReadonlyArray<SessionEvent>, provider: string | undefined, claude: ReadonlySet<string>): boolean;
