import type { ClaudeSettings } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const configured = config.homePath.trim();
  if (configured) return path.resolve(expandHomePath(configured, home));
  const inherited = environment?.CLAUDE_CONFIG_DIR?.trim();
  // Claude resolves an inherited relative config directory against its launch directory.
  if (inherited) return cwd ? path.resolve(cwd, inherited) : path.resolve(inherited);
  return path.resolve(home, ".claude");
});

export const resolveClaudePersonalSkillDirectory = Effect.fn("resolveClaudePersonalSkillDirectory")(
  function* (config: Pick<ClaudeSettings, "homePath">, environment: NodeJS.ProcessEnv) {
    const path = yield* Path.Path;
    const inherited = environment.CLAUDE_CONFIG_DIR?.trim();
    if (!config.homePath.trim() && inherited && !path.isAbsolute(inherited)) return null;
    return path.join(yield* resolveClaudeHomePath(config, environment), "skills");
  },
);
