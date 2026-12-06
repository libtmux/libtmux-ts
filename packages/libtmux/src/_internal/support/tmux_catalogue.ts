import { CATALOGUE_UPDATES } from "../../_generated/tmux_catalogue.js";
import type {
  TmuxCatalogue,
  TmuxCatalogueEntry,
  TmuxHookEntry,
  TmuxOptionEntry,
} from "../../capabilities.js";
import { releaseAtLeast } from "../runtime/tmux_version.js";

type Changes<T> = Readonly<Record<string, T | null>>;

export interface CatalogueUpdate {
  readonly release: string;
  readonly revision: string;
  readonly commands: Changes<TmuxCatalogueEntry>;
  readonly options: Changes<TmuxOptionEntry>;
  readonly hooks: Changes<TmuxHookEntry>;
}

const catalogues = new Map<string, TmuxCatalogue>();

function applyChanges<T extends TmuxCatalogueEntry>(
  entries: Record<string, T>,
  changes: Changes<T>,
): void {
  for (const [name, change] of Object.entries(changes)) {
    if (change === null) {
      delete entries[name];
    } else {
      if ("scopes" in change) Object.freeze(change.scopes);
      if ("choices" in change) Object.freeze(change.choices);
      entries[name] = Object.freeze(change);
    }
  }
}

export function catalogueForVersion(version: string): TmuxCatalogue {
  const index = CATALOGUE_UPDATES.findLastIndex(({ release }) => releaseAtLeast(version, release));
  const release = CATALOGUE_UPDATES[index]?.release;
  if (release === undefined) throw new RangeError(`no tmux catalogue for ${version}`);
  const ready = catalogues.get(release);
  if (ready !== undefined) return ready;

  const commands = Object.create(null) as Record<string, TmuxCatalogueEntry>;
  const options = Object.create(null) as Record<string, TmuxOptionEntry>;
  const hooks = Object.create(null) as Record<string, TmuxHookEntry>;
  for (const update of CATALOGUE_UPDATES.slice(0, index + 1)) {
    applyChanges(commands, update.commands);
    applyChanges(options, update.options);
    applyChanges(hooks, update.hooks);
  }
  const catalogue = Object.freeze({
    release,
    commands: Object.freeze(commands),
    options: Object.freeze(options),
    hooks: Object.freeze(hooks),
  });
  catalogues.set(release, catalogue);
  return catalogue;
}
