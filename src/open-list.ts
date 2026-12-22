// The open task list, put back after a compaction. The list is dsh's own `todo_write` list and the
// session's events are its only source: it is read at the moment it is needed, never kept anywhere
// else. A summary paraphrases the list or loses it, and dsh does not repeat it.

import { isDeepStrictEqual } from "node:util";

import { isRec, stringOf } from "./decode.js";
import type { JsonValue, Session, SessionEvent } from "./dsh.js";

/** The hook callback the plugin registers with Claude Code (`compactHooks`). */
export const LIST_HOOK = "omc-open-list";

/** How long Claude Code waits for the answer, in seconds: long enough for a dsh restart under a
 *  CLI that outlives it, and after it the CLI carries on without the list. */
const LIST_HOOK_TIMEOUT = 60;

/** The `initialize` request's hooks: after every compaction, whoever asked for it, Claude Code asks
 *  the plugin what to add to the context before its next model call. A second `initialize` on the
 *  same process replaces the registration (probed on 2.1.353). */
export const compactHooks = {
  SessionStart: [{ matcher: "compact", hookCallbackIds: [LIST_HOOK], timeout: LIST_HOOK_TIMEOUT }],
} satisfies JsonValue;

/** The list opens with this. */
export const LIST_NOTE_HEAD =
  "[Oh My Claude] The conversation was compacted. These items of your task list are still open, word for word:";

const LIST_NOTE_TAIL =
  "The list itself is unchanged and finished items are left out here. Keep it current with todo_write; do not treat this note as a new request.";

/** The newest `todo/write` list in `events`, whole; empty when there is none. */
export function newestTodos(events: ReadonlyArray<SessionEvent>): Array<JsonValue> {
  const todos = events.findLast((e) => e.type === "todo/write")?.data.todos;

  return Array.isArray(todos) ? todos : [];
}

/** The note for a session's still-open items, or undefined when nothing is open. A subagent's log
 *  can open with its parent's events: a list from there is the parent's work, not its own. */
export function openListNote(session: Session): string | undefined {
  const all = session.snapshotEvents();

  const events =
    session.header.origin === "subagent" ? all.filter((e) => session.isOwnSeq(e.seq)) : all;

  const open = newestTodos(events).flatMap((todo) => {
    const content = isRec(todo) ? stringOf(todo.content) : undefined;

    return isRec(todo) && content !== undefined && todo.status !== "completed"
      ? [`- [${stringOf(todo.status) ?? "pending"}] ${content}`]
      : [];
  });

  return open.length === 0 ? undefined : [LIST_NOTE_HEAD, ...open, "", LIST_NOTE_TAIL].join("\n");
}

/** Whether a user message in the log is this note. */
const isListNote = (e: SessionEvent): boolean =>
  e.type === "user/message" &&
  Array.isArray(e.data.content) &&
  e.data.content.some(
    (block) => isRec(block) && stringOf(block.text)?.startsWith(LIST_NOTE_HEAD) === true,
  );

/** Whether the write at `i` says something new. `persistTodos` appends the same list again for the
 *  panel, which no model reads; a model that writes one twice hears it once more, at worst. */
function isNews(events: ReadonlyArray<SessionEvent>, i: number): boolean {
  return !isDeepStrictEqual(events[i]?.data.todos, newestTodos(events.slice(0, i)));
}

/**
 * Whether the step about to run on `provider` reads a dsh compaction that no list has followed.
 * Claude Code's own context is told by the hook, so a summary made on the Claude route the step
 * runs on (`claude`: the routes the plugin mounts) owes nothing; a step on another route reads dsh's
 * copy, which has only the summary.
 */
export function listOwed(
  events: ReadonlyArray<SessionEvent>,
  provider: string | undefined,
  claude: ReadonlySet<string>,
): boolean {
  const last = events.findLast(
    (e, i) =>
      e.type === "compaction/summary" ||
      (e.type === "todo/write" && isNews(events, i)) ||
      isListNote(e),
  );

  if (last?.type !== "compaction/summary") {
    return false;
  }

  return provider === undefined || last.data.provider !== provider || !claude.has(provider);
}
