// The plugin's permission control in dsh's composer permission slot, held while the current
// session is Claude. Mounted from the entry when the config's `permissionControl` is `claude`.
import { AccessShield, AccessTrigger } from "./panel.js";
import { activeClaudeSession } from "./shared.js";
import type { ClientCtx } from "./shared.js";

/**
 * Puts the plugin's permission control in dsh's composer permission slot (a single cell) while the
 * current session is Claude and gives the slot back otherwise. Shadowing is per cell, not per
 * session, so a standing entry would also replace dsh's control in a non-Claude session; the entry
 * follows the model picker the way useActiveClaude does. On an older dsh that refuses a second
 * occupant of the cell the register throws, and the DOM-mutating AccessShield in
 * conversation.input.left takes its place. Returns the function that undoes it all; dsh's own
 * control is back once that has run.
 */
export function takeOverPermission(ctx: ClientCtx): () => void {
  let dispose: (() => void) | undefined;
  // The active session's model-directory store, so a model switch off a Claude mount re-reads.
  // Subscribed once per session, never re-subscribed from inside its own notification: a
  // listener that leaves and rejoins a Set while it is being iterated is visited again, and the
  // tab spins forever.
  let providerOff: (() => void) | undefined;
  let providerFor: string | undefined;

  const stopProvider = () => {
    try {
      providerOff?.();
    } catch {
      // A disposed context retires the bundle on its own.
    }

    providerOff = undefined;
    providerFor = undefined;
  };

  const sync = () => {
    const active = activeClaudeSession(ctx);

    if (active !== providerFor) {
      stopProvider();

      if (active) {
        providerFor = active;

        try {
          providerOff = ctx.modelDirectories.directoryFor(active).store.subscribe(sync);
        } catch {
          // Unbound in this tab; the list store below still reports the session identity.
        }
      }
    }

    if (active && !dispose) {
      try {
        dispose = ctx.slots.register(
          {
            name: "conversation.input.permission",
            id: "oh-my-claude-access",
            order: 30,
            priority: -1,
          },
          (props) => <AccessTrigger sessionId={props.sessionId ?? active} ctx={ctx} />,
        );
      } catch {
        // Older dsh refuses a second occupant of the cell; keep the old AccessShield.
        dispose = ctx.slots.register(
          { name: "conversation.input.left", id: "claude-access", order: 40 },
          (props) =>
            props.sessionId ? <AccessShield sessionId={props.sessionId} ctx={ctx} /> : null,
        );
      }
    } else if (!active && dispose) {
      dispose();
      dispose = undefined;
    }
  };

  const listOff = ctx.sessions.list.subscribe?.(sync);
  sync();

  return () => {
    listOff?.();
    stopProvider();
    dispose?.();
  };
}
