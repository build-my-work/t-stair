import { SkillManagedInstallation } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- lstat distinguishes a symlink from its destination.
import * as NodeFSP from "node:fs/promises";

import { isGitMetadataName } from "../workspace/WorkspacePaths.ts";
import {
  hashSkillFiles,
  INSTALL_RECORD,
  isSafePackagePath,
  marketplaceError,
  MAX_SKILL_BYTES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_FILES,
  type SkillPackageFile,
} from "./SkillPackages.ts";

const decodeReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(SkillManagedInstallation));
const encodeReceipt = Schema.encodeEffect(Schema.fromJsonString(SkillManagedInstallation));

const statEntry = Effect.fn("SkillMarketplace.statEntry")((file: string) =>
  Effect.tryPromise({
    try: () =>
      NodeFSP.lstat(file).catch((cause: unknown) => {
        if (
          typeof cause === "object" &&
          cause !== null &&
          "code" in cause &&
          cause.code === "ENOENT"
        ) {
          return null;
        }
        throw cause;
      }),
    catch: () => marketplaceError("Could not inspect a skill directory."),
  }),
);

export const resolveSkillDirectory = Effect.fn("SkillMarketplace.resolveDirectory")(function* (
  directory: string,
  checkout?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.isAbsolute(directory)) {
    return yield* marketplaceError("The agent did not resolve an absolute skill directory.");
  }
  const missing: string[] = [];
  let ancestor = path.normalize(directory);
  let info = yield* statEntry(ancestor);
  while (info === null) {
    missing.unshift(path.basename(ancestor));
    const parent = path.dirname(ancestor);
    if (parent === ancestor)
      return yield* marketplaceError("Skill directory has no accessible parent.");
    ancestor = parent;
    info = yield* statEntry(ancestor);
  }

  const resolved = path.join(yield* fs.realPath(ancestor), ...missing);
  if (checkout !== undefined) {
    const relative = path.relative(yield* fs.realPath(checkout), resolved);
    if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === "..") {
      return yield* marketplaceError("Project skills must stay inside the selected checkout.");
    }
  }
  if ((yield* fs.stat(ancestor)).type !== "Directory") {
    return yield* marketplaceError("The skill directory is blocked by a file.");
  }
  return resolved;
});

export const readSkillInstallations = Effect.fn("SkillMarketplace.readInstallations")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs
    .readDirectory(directory)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
  return yield* Effect.forEach(
    entries.filter((entry) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(entry)),
    (entry) => readSkillInstallation(path.join(directory, entry)),
    { concurrency: 8 },
  ).pipe(Effect.map((records) => records.flatMap((record) => (record ? [record] : []))));
});

const readSkillInstallation = Effect.fn("SkillMarketplace.readInstallation")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const info = yield* statEntry(directory);
  if (!info?.isDirectory()) return null;
  const receiptPath = path.join(directory, INSTALL_RECORD);
  const receiptInfo = yield* statEntry(receiptPath);
  if (!receiptInfo?.isFile() || receiptInfo.size > 16_384) return null;
  const decoded = decodeReceipt(yield* fs.readFileString(receiptPath));
  if (Option.isNone(decoded)) return null;
  const slug = path.basename(directory);
  if (decoded.value.slug !== slug) return null;
  return { ...decoded.value, path: path.join(directory, "SKILL.md") };
});

export const inspectSkillInstallation = Effect.fn("SkillMarketplace.inspectInstallation")(
  function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const info = yield* statEntry(directory);
    if (info === null) return null;
    if (!info.isDirectory()) {
      return yield* marketplaceError(
        "The destination is occupied by a file or symbolic link.",
        "conflict",
      );
    }
    const source = yield* statEntry(path.join(directory, "SKILL.md"));
    if (!source?.isFile()) {
      return yield* marketplaceError(
        "The destination already contains a different directory.",
        "conflict",
      );
    }
    const files: SkillPackageFile[] = [];
    const directories = [""];
    let size = 0;
    let entries = 0;
    for (const relative of directories) {
      const children = yield* fs.readDirectory(path.join(directory, relative));
      entries += children.length;
      if (entries > MAX_SKILL_FILES * 2) {
        return yield* marketplaceError(
          "The existing skill exceeds the package size limits.",
          "conflict",
        );
      }
      for (const name of children) {
        if (isGitMetadataName(name)) {
          return yield* marketplaceError("The existing skill contains Git metadata.", "conflict");
        }
        const entry = relative ? relative + "/" + name : name;
        if (!isSafePackagePath(entry)) {
          return yield* marketplaceError(
            "The existing skill contains an invalid path.",
            "conflict",
          );
        }
        const absolute = path.join(directory, entry);
        const stat = yield* statEntry(absolute);
        if (stat === null) {
          return yield* marketplaceError(
            "The existing skill changed. Preview it again.",
            "conflict",
          );
        }
        if (stat.isDirectory()) {
          directories.push(entry);
          continue;
        }
        if (entry !== INSTALL_RECORD) size += stat.size;
        if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES || size > MAX_SKILL_BYTES) {
          return yield* marketplaceError(
            "The existing skill contains an unsupported file.",
            "conflict",
          );
        }
        files.push({
          path: entry,
          contents: yield* fs.readFile(absolute),
          executable: (stat.mode & 0o111) !== 0,
        });
      }
    }
    const receipt = yield* readSkillInstallation(directory);
    return {
      fingerprint: hashSkillFiles(files),
      contentHash: hashSkillFiles(files.filter((file) => file.path !== INSTALL_RECORD)),
      receipt,
    };
  },
);

export interface SkillInstallEntry {
  readonly receipt: SkillManagedInstallation;
  readonly files: ReadonlyArray<SkillPackageFile>;
  readonly previousFingerprint: string | null;
}

export const writeSkillInstallations = Effect.fn("SkillMarketplace.writeInstallations")(function* (
  directory: string,
  entries: ReadonlyArray<SkillInstallEntry>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(directory, { recursive: true });
  if ((yield* fs.realPath(directory)) !== directory) {
    return yield* marketplaceError(
      "The installation directory changed. Preview it again.",
      "conflict",
    );
  }
  const staging = yield* fs.makeTempDirectory({
    directory: path.dirname(directory),
    prefix: ".t-stair-skills-",
  });
  const moved: Array<{ target: string; backup: string | null; promoted: boolean }> = [];
  let retainStaging = false;
  yield* Effect.gen(function* () {
    for (const { receipt, files } of entries) {
      const pending = path.join(staging, "new", receipt.slug);
      yield* fs.makeDirectory(pending, { recursive: true });
      for (const file of files) {
        const target = path.join(pending, file.path);
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFile(target, file.contents, {
          flag: "wx",
          mode: file.executable ? 0o755 : 0o644,
        });
      }
      yield* fs.writeFileString(path.join(pending, INSTALL_RECORD), yield* encodeReceipt(receipt));
    }
    yield* fs.makeDirectory(path.join(staging, "old"));
    if ((yield* fs.realPath(directory)) !== directory) {
      return yield* marketplaceError(
        "The installation directory changed. Preview it again.",
        "conflict",
      );
    }
    for (const { receipt, previousFingerprint } of entries) {
      const current = yield* inspectSkillInstallation(path.join(directory, receipt.slug));
      if ((current?.fingerprint ?? null) !== previousFingerprint) {
        return yield* marketplaceError(
          "The skill changed after preview. Preview it again.",
          "conflict",
        );
      }
    }
    yield* Effect.gen(function* () {
      for (const { receipt, previousFingerprint } of entries) {
        const target = path.join(directory, receipt.slug);
        const backup =
          previousFingerprint === null ? null : path.join(staging, "old", receipt.slug);
        if (backup !== null) yield* fs.rename(target, backup);
        const move = { target, backup, promoted: false };
        moved.push(move);
        yield* fs.rename(path.join(staging, "new", receipt.slug), target);
        move.promoted = true;
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          for (const move of moved.toReversed()) {
            if (move.promoted) yield* fs.remove(move.target, { recursive: true });
            if (move.backup !== null) yield* fs.rename(move.backup, move.target);
          }
        }).pipe(
          Effect.catch(() => {
            retainStaging = true;
            return Effect.fail(marketplaceError("Could not restore the skill. Backup: " + staging));
          }),
          Effect.andThen(Effect.failCause(cause)),
        ),
      ),
      Effect.uninterruptible,
    );
  }).pipe(
    Effect.ensuring(
      Effect.suspend(() =>
        retainStaging
          ? Effect.void
          : fs
              .remove(staging, { recursive: true, force: true })
              .pipe(Effect.ignoreCause({ log: true })),
      ),
    ),
  );
});

export const removeSkillInstallation = Effect.fn("SkillMarketplace.removeInstallation")(
  function* (input: {
    readonly directory: string;
    readonly slug: string;
    readonly contentHash: string;
    readonly discardChanges: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = path.join(input.directory, input.slug);
    const current = yield* inspectSkillInstallation(target);
    if (!current?.receipt || current.receipt.contentHash !== input.contentHash) {
      return yield* marketplaceError(
        "The managed installation changed. Refresh the list.",
        "conflict",
      );
    }
    if (current.contentHash !== input.contentHash && !input.discardChanges) {
      return yield* marketplaceError("This skill has local changes.", "modified");
    }
    if ((yield* fs.realPath(input.directory)) !== input.directory) {
      return yield* marketplaceError(
        "The installation directory changed. Refresh the list.",
        "conflict",
      );
    }
    const staging = yield* fs.makeTempDirectory({
      directory: path.dirname(input.directory),
      prefix: ".t-stair-skills-",
    });
    yield* fs
      .rename(target, path.join(staging, input.slug))
      .pipe(
        Effect.ensuring(
          fs
            .remove(staging, { force: true, recursive: true })
            .pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.uninterruptible,
      );
  },
);
