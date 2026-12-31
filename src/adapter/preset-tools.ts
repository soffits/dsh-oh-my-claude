// Tool settings per agent preset (`presets` in the plugin's config): which of Claude Code's own
// tools and of the bridge's own tools a session's CLI is offered follows the preset the session
// runs under, the way its dsh tools already do. Everything dsh registers reaches Claude through the
// agent's own tool list; these two kinds do not, so a preset that hands its sessions four tools
// would otherwise hand them four tools and a way to start other sessions.
import { OWN_TOOL_NAMES } from "../mcp-config.js";
import type { Config, PresetTools } from "./config.js";

/** The config keys a preset's entry can set, in the order the docs list them. */
export const PRESET_TOOL_KEYS = [
  "builtinTools",
  "bridgeTools",
  "toolLoading",
  "deferTools",
  "followToolSet",
] as const;

/** The part of the plugin's config a preset's entry replaces. */
type ToolKeys = Pick<Config, (typeof PRESET_TOOL_KEYS)[number]>;

/**
 * The config a session under `preset` runs on: `config` itself when the map has no entry for that
 * preset, when the entry sets nothing, or when the session has no preset; else a copy with the
 * entry's keys in place of the mount's. The same object comes back when nothing applies, so a
 * caller can tell the two apart by identity, as with `engineOverlay`.
 */
export function presetOverlay<T extends ToolKeys>(
  config: T,
  presets: Readonly<Record<string, PresetTools>>,
  preset: string | null | undefined,
): T {
  const entry = preset && Object.hasOwn(presets, preset) ? presets[preset] : undefined;

  if (!entry || PRESET_TOOL_KEYS.every((key) => entry[key] === undefined)) {
    return config;
  }

  const out = { ...config };
  // Written through the tool-keys view of the copy: the copy is a T, and T's own key types may be
  // narrower than the values an entry sets.
  const set: ToolKeys = out;

  if (entry.builtinTools !== undefined) {
    set.builtinTools = [...entry.builtinTools];
  }

  if (entry.bridgeTools !== undefined) {
    set.bridgeTools = [...entry.bridgeTools];
  }

  if (entry.toolLoading !== undefined) {
    set.toolLoading = entry.toolLoading;
  }

  if (entry.deferTools !== undefined) {
    set.deferTools = [...entry.deferTools];
  }

  if (entry.followToolSet !== undefined) {
    set.followToolSet = entry.followToolSet;
  }

  return out;
}

/**
 * The bridge's own tools a `bridgeTools` list leaves on: every one for `default`, else the names
 * in it that are the bridge's. A name the bridge does not have is dropped rather than refused, so
 * a list written for a newer plugin still starts an older one.
 */
export function bridgeToolsOn(names: ReadonlyArray<string>): ReadonlySet<string> {
  if (names.includes("default")) {
    return OWN_TOOL_NAMES;
  }

  return new Set(names.filter((name) => OWN_TOOL_NAMES.has(name)));
}
