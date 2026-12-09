// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "node:crypto";

import type {
  FilesystemEntryMetadata,
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectWatchDrawnixInput,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
  ProjectAppendNoteInput,
} from "@t3tools/contracts";
import { DRAWNIX_MAX_FILE_BYTES, ProjectAppendNoteError } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { openMediaFile } from "../assets/MediaFile.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import { fileHeaderMimeType } from "./fileHeaderMimeType.ts";
import { toHostDrivePath } from "./hostDrivePath.ts";
import { mergeDrawnix } from "./mergeDrawnix.ts";
import { appendNoteMarkdown } from "./stairNoteMarkdown.ts";

const PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024;

const isDrawnixPath = (filePath: string) => /\.drawnix$/i.test(filePath);
const exceedsDrawnixSize = (contents: string) =>
  Buffer.byteLength(contents, "utf8") > DRAWNIX_MAX_FILE_BYTES;

// Windows' native realpath fails with UNKNOWN on some FUSE drives (rclone over WinFsp)
// whose files open fine; Node's JS realpath walks the path with lstat and resolves them.
const realpathWithFallback = (target: string) =>
  NodeFSP.realpath(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw error;
    return new Promise<string>((resolve, reject) =>
      NodeFS.realpath(target, (cause, resolved) => (cause ? reject(cause) : resolve(resolved))),
    );
  });

export class WorkspaceFileSystemOperationError extends Schema.TaggedError<WorkspaceFileSystemOperationError>()(
  "WorkspaceFileSystemOperationError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    operationPath: Schema.String,
    operation: Schema.Literals([
      "realpath-workspace-root",
      "realpath-target",
      "open",
      "stat",
      "read",
      "close",
      "make-directory",
      "write-file",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Workspace file operation '${this.operation}' failed at '${this.operationPath}' for resolved path '${this.resolvedPath}' (requested as '${this.relativePath}' in '${this.workspaceRoot}').`;
  }
}

export class WorkspaceFilePathEscapeError extends Schema.TaggedError<WorkspaceFilePathEscapeError>()(
  "WorkspaceFilePathEscapeError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedWorkspaceRoot: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' resolves outside workspace root '${this.workspaceRoot}': ${this.resolvedPath}`;
  }
}

export class WorkspacePathNotFileError extends Schema.TaggedError<WorkspacePathNotFileError>()(
  "WorkspacePathNotFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' is not a file: ${this.resolvedPath}`;
  }
}

export class WorkspaceBinaryFileError extends Schema.TaggedError<WorkspaceBinaryFileError>()(
  "WorkspaceBinaryFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' is binary and cannot be previewed as text.`;
  }
}

class WorkspaceFileRevisionConflict extends Schema.TaggedError<WorkspaceFileRevisionConflict>()(
  "WorkspaceFileRevisionConflict",
  { relativePath: Schema.String },
) {
  override get message(): string {
    return "The file changed on disk. Reload it before saving.";
  }
}

class WorkspaceFileTooLargeError extends Schema.TaggedError<WorkspaceFileTooLargeError>()(
  "WorkspaceFileTooLargeError",
  { relativePath: Schema.String, resolvedPath: Schema.String, maxBytes: Schema.Number },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' exceeds the ${this.maxBytes}-byte preview limit.`;
  }
}

function drawnixFileTooLarge(relativePath: string, resolvedPath: string) {
  return new WorkspaceFileTooLargeError({
    relativePath,
    resolvedPath,
    maxBytes: DRAWNIX_MAX_FILE_BYTES,
  });
}

export const WorkspaceFileSystemError = Schema.Union([
  WorkspaceFileSystemOperationError,
  WorkspaceFilePathEscapeError,
  WorkspacePathNotFileError,
  WorkspaceBinaryFileError,
  WorkspaceFileRevisionConflict,
  WorkspaceFileTooLargeError,
]);
export type WorkspaceFileSystemError = typeof WorkspaceFileSystemError.Type;
const isWorkspaceFileRevisionConflict = Schema.is(WorkspaceFileRevisionConflict);

type WorkspaceWriteError =
  | WorkspaceFileSystemError
  | WorkspacePaths.WorkspacePathOutsideRootError
  | KnownWorkspaces.UnknownWorkspaceError;

export class WorkspaceFileSystem extends Context.Service<
  WorkspaceFileSystem,
  {
    readonly getMetadata: (
      input: FilesystemGetMetadataInput,
    ) => Effect.Effect<FilesystemGetMetadataResult>;

    readonly readFile: (
      input: ProjectReadFileInput,
      scope?: "host" | "workspace",
    ) => Effect.Effect<
      ProjectReadFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    readonly watchDrawnix: (
      input: ProjectWatchDrawnixInput,
    ) => Stream.Stream<string, WorkspaceWriteError>;
    readonly assertWritablePath: (
      input: Pick<ProjectWriteFileInput, "cwd" | "relativePath">,
    ) => Effect.Effect<void, WorkspaceWriteError>;
    /** Writes inside a known workspace only. */
    readonly writeFile: (
      input: ProjectWriteFileInput,
    ) => Effect.Effect<ProjectWriteFileResult, WorkspaceWriteError>;
    readonly appendNote: (
      input: ProjectAppendNoteInput & { readonly cwd: string },
    ) => Effect.Effect<
      ProjectWriteFileResult,
      | ProjectAppendNoteError
      | WorkspaceFileSystemError
      | WorkspacePaths.WorkspacePathOutsideRootError
      | KnownWorkspaces.UnknownWorkspaceError
    >;
  }
>()("t3/workspace/WorkspaceFileSystem") {}

const UTF8_BOM = "\uFEFF";

function contentRevision(contents: string): string {
  return NodeCrypto.createHash("sha256")
    .update(contents.startsWith(UTF8_BOM) ? contents.slice(1) : contents)
    .digest("hex");
}

function sameFileState(expected: NodeFS.BigIntStats, actual: NodeFS.BigIntStats | null): boolean {
  return (
    actual?.isFile() === true &&
    actual.dev === expected.dev &&
    actual.ino === expected.ino &&
    actual.ctimeNs === expected.ctimeNs &&
    actual.mtimeNs === expected.mtimeNs &&
    actual.size === expected.size
  );
}

async function restoreFileContents(file: NodeFSP.FileHandle, contents: string) {
  const bytes = Buffer.from(contents);
  for (let offset = 0; offset < bytes.length;) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, offset);
    if (bytesWritten === 0) throw new Error("Could not restore the original file contents.");
    offset += bytesWritten;
  }
  await file.truncate(bytes.length);
  await file.sync();
}

async function startsWithUtf8Bom(filePath: string): Promise<boolean> {
  const handle = await NodeFSP.open(
    filePath,
    // O_NONBLOCK keeps a FIFO with no writer from hanging the save.
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  ).catch(() => null);
  if (!handle) return false;
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(3), 0, 3, 0);
    return bytesRead === 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const writeLocks = yield* KeyedLock.make<string>();
  const drawnixWrites = yield* PubSub.sliding<{ path: string; revision: string }>(64);

  const toHostPath = (requestedPath: string) =>
    toHostDrivePath(requestedPath).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  const metadataForPath = Effect.fnUntraced(function* (requestedPath: string) {
    const expandedPath = expandHomePath(
      yield* toHostPath(requestedPath),
      yield* HostProcess.HomeDirectory,
    );
    // Chips ask as soon as an agent's message renders, and touching a network
    // path makes Windows sign in to its host with the user's NTLM credentials.
    if (!path.isAbsolute(expandedPath) || isNetworkPath(expandedPath)) return null;
    const stat = yield* fileSystem.stat(expandedPath).pipe(Effect.option);
    // Server state files answer like missing paths, as readFile refuses them.
    if (stat._tag === "None" || (yield* isServerInternalPath(expandedPath))) return null;
    if (stat.value.type === "Directory") return { kind: "directory" } as const;
    if (stat.value.type !== "File") return { kind: "other" } as const;
    let mimeType: string | undefined;
    if (path.extname(expandedPath) === "" && stat.value.size > 0) {
      mimeType = yield* Effect.tryPromise({
        try: async () => {
          const handle = await NodeFSP.open(
            expandedPath,
            NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK,
          );
          try {
            if (!(await handle.stat()).isFile()) return undefined;
            const buffer = Buffer.alloc(512);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            return fileHeaderMimeType(buffer.subarray(0, bytesRead));
          } finally {
            await handle.close();
          }
        },
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
    }
    return {
      kind: "file",
      byteLength: Number(stat.value.size),
      ...(mimeType === undefined ? {} : { mimeType }),
    } satisfies FilesystemEntryMetadata;
  });

  const getMetadata: WorkspaceFileSystem["Service"]["getMetadata"] = Effect.fn(
    "WorkspaceFileSystem.getMetadata",
  )(function* (input) {
    const paths = [...new Set(input.paths)];
    const entries = yield* Effect.forEach(paths, metadataForPath, { concurrency: 8 });
    const byPath = new Map(paths.map((value, index) => [value, entries[index] ?? null]));
    return { entries: input.paths.map((value) => byPath.get(value) ?? null) };
  });

  /** Both paths must already be real paths. */
  const isInsideRealRoot = (realWorkspaceRoot: string, realPath: string) => {
    const relative = path.relative(realWorkspaceRoot, realPath);
    return !(
      relative.startsWith(`..${path.sep}`) ||
      relative === ".." ||
      path.isAbsolute(relative)
    );
  };

  // Reject Git folders, including renamed bare repos whose config/hooks can execute; paths must be normalized.
  // Stop at linked worktrees' .git files since worktrees can sit inside bare repos.
  const isInGitFolder = async (absolutePath: string) => {
    if (absolutePath.split(path.sep).some(WorkspacePaths.isGitMetadataName)) return true;
    for (let folder = path.dirname(absolutePath); ; folder = path.dirname(folder)) {
      const [head, commondir, objects, refs, dotGit] = await Promise.all(
        ["HEAD", "commondir", "objects", "refs", ".git"].map((name) =>
          NodeFSP.lstat(path.join(folder, name)).catch((error: NodeJS.ErrnoException) => {
            // Any other failure leaves the folder unknown, so the write is refused.
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
            throw error;
          }),
        ),
      );
      // Git recognizes HEAD with commondir or objects/refs as a repository.
      if (head && (commondir || (objects && refs))) return true;
      if (dotGit?.isFile() || path.dirname(folder) === folder) return false;
    }
  };

  /**
   * `filesystem:read` covers the whole OS account, so a workspace-relative path
   * may follow a link out of the root, and an absolute or `~/` path reads a host
   * file in place. A network path must stay inside the root, since Windows signs
   * in to its host with the user's NTLM credentials.
   */
  const resolveReadTarget = Effect.fn("WorkspaceFileSystem.resolveReadTarget")(function* (
    input: ProjectReadFileInput,
    scope: "host" | "workspace",
  ) {
    const requestedPath = input.relativePath;
    const hostPath =
      requestedPath.startsWith("~/") || requestedPath.startsWith("~\\")
        ? expandHomePath(requestedPath, yield* HostProcess.HomeDirectory)
        : yield* toHostPath(requestedPath);
    if (
      (scope === "workspace" && path.isAbsolute(hostPath)) ||
      (isNetworkPath(hostPath) &&
        !KnownWorkspaces.isWithinRoot(path, path.resolve(hostPath), path.resolve(input.cwd)))
    ) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }
    if (path.isAbsolute(hostPath)) {
      // Native realpath hands Windows a `\\?\` path as written, `..` included,
      // so a network path must be the resolved one the check above approved.
      // Others keep POSIX `link/..` semantics, which resolving first would change.
      const absolutePath = isNetworkPath(hostPath) ? path.resolve(hostPath) : hostPath;
      const realTargetPath = yield* Effect.tryPromise({
        try: () => realpathWithFallback(absolutePath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: absolutePath,
            operationPath: absolutePath,
            operation: "realpath-target",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          () => Effect.succeed(null),
        ),
      );
      return { relativePath: requestedPath, realTargetPath, outsideRoot: false };
    }

    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });

    const realWorkspaceRoot = yield* Effect.tryPromise({
      try: () => realpathWithFallback(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    }).pipe(
      // Storage cleanup removes idle worktrees but keeps their path, so nothing below them exists.
      Effect.catchIf(
        (error) =>
          input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
        () => Effect.succeed(null),
      ),
    );
    if (realWorkspaceRoot === null) {
      return { relativePath: target.relativePath, realTargetPath: null, outsideRoot: false };
    }
    const resolved = yield* Effect.tryPromise({
      try: async () => {
        let candidate = target.absolutePath;
        for (;;) {
          try {
            return {
              realTargetPath: path.join(
                await realpathWithFallback(candidate),
                path.relative(candidate, target.absolutePath),
              ),
              exists: candidate === target.absolutePath,
            };
          } catch (error) {
            if (!input.allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
            // Like writes, missing reads must check the nearest existing ancestor.
            // An existing entry that cannot resolve is a dangling link, not absence.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              (cause: NodeJS.ErrnoException) => {
                if (cause.code !== "ENOENT") throw cause;
                return false;
              },
            );
            if (exists || path.dirname(candidate) === candidate) throw error;
            candidate = path.dirname(candidate);
          }
        }
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    // Host previews can follow local links. Workspace-scoped reads must stay inside the real root.
    const outsideRoot = !isInsideRealRoot(realWorkspaceRoot, resolved.realTargetPath);
    if (outsideRoot && (scope === "workspace" || isNetworkPath(resolved.realTargetPath))) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: resolved.realTargetPath,
      });
    }
    return {
      relativePath: target.relativePath,
      realTargetPath: resolved.exists ? resolved.realTargetPath : null,
      outsideRoot,
    };
  });

  const readFile: WorkspaceFileSystem["Service"]["readFile"] = Effect.fn(
    "WorkspaceFileSystem.readFile",
  )(function* (input, scope = "host") {
    const target = yield* resolveReadTarget(input, scope);
    const absentResult = {
      relativePath: target.relativePath,
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    };
    const realTargetPath = target.realTargetPath;
    if (realTargetPath === null) return absentResult;
    if (yield* isServerInternalPath(realTargetPath)) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }

    const readContents = Effect.fnUntraced(function* (handle: NodeFSP.FileHandle | null) {
      if (handle === null) return absentResult;
      const stat = yield* Effect.tryPromise({
        try: () => handle.stat(),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: realTargetPath,
            operation: "stat",
            cause,
          }),
      });
      if (!stat.isFile()) {
        return yield* new WorkspacePathNotFileError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: realTargetPath,
        });
      }

      const readDrawnixDocument =
        input.includeRevision === true && isDrawnixPath(target.relativePath);
      if (readDrawnixDocument && stat.size > DRAWNIX_MAX_FILE_BYTES) {
        return {
          relativePath: target.relativePath,
          contents: "",
          byteLength: stat.size,
          truncated: true,
        };
      }
      const readLimit = readDrawnixDocument ? DRAWNIX_MAX_FILE_BYTES : PROJECT_READ_FILE_MAX_BYTES;
      const bytesToRead = Math.min(stat.size, readLimit);
      const buffer = Buffer.alloc(bytesToRead);
      let offset = 0;
      while (offset < bytesToRead) {
        const { bytesRead } = yield* Effect.tryPromise({
          try: () => handle.read(buffer, offset, bytesToRead - offset, offset),
          catch: (cause) =>
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              operationPath: realTargetPath,
              operation: "read",
              cause,
            }),
        });
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      const fileBytes = buffer.subarray(0, offset);
      const truncated = stat.size > readLimit;
      const binaryFileError = () =>
        new WorkspaceBinaryFileError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: realTargetPath,
        });
      if (fileBytes.includes(0)) return yield* binaryFileError();
      // Fatal decoding rejects invalid UTF-8, since U+FFFD contents would corrupt the file on save.
      // Streaming decode drops a character the byte limit split, instead of rejecting it.
      const contents = yield* Effect.try({
        try: () =>
          new TextDecoder("utf-8", { fatal: true }).decode(fileBytes, { stream: truncated }),
        catch: binaryFileError,
      });
      return {
        relativePath: target.relativePath,
        contents,
        byteLength: truncated ? stat.size : offset,
        truncated,
        ...(target.outsideRoot ? { readOnly: true } : {}),
        ...(input.includeRevision && !truncated ? { revision: contentRevision(contents) } : {}),
      };
    });

    if (scope === "workspace") {
      // Read from the verified descriptor even if the path changes after resolution.
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* openMediaFile(realTargetPath).pipe(
            Effect.mapError(
              (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "open",
                  cause,
                }),
            ),
          );
          if (!file) {
            return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
            });
          }
          return yield* readContents(file.handle);
        }),
      );
    }

    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        // Non-blocking opens prevent FIFO hangs before stat rejects them; Windows lacks the flag.
        try: () =>
          NodeFSP.open(
            realTargetPath,
            NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0),
          ),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: realTargetPath,
            operation: "open",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          () => Effect.succeed(null),
        ),
      ),
      readContents,
      (handle) =>
        handle === null
          ? Effect.void
          : Effect.tryPromise({
              try: () => handle.close(),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "close",
                  cause,
                }),
            }),
    );
  });

  // Resolve existing ancestors and reject dangling links so creation cannot follow symlinks outside root.
  const resolveWriteTarget = Effect.fn("WorkspaceFileSystem.resolveWriteTarget")(function* (
    input: Pick<ProjectWriteFileInput, "cwd" | "relativePath">,
  ) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    const realWorkspaceRoot = yield* Effect.tryPromise({
      // Resolve `..` in cwd the way the relative path was resolved, before following links.
      try: () => NodeFSP.realpath(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    });

    // Split the host path, not the display relativePath: on POSIX `\` is a file name character.
    const segments = path.relative(input.cwd, target.absolutePath).split(path.sep);
    const realTargetPath = yield* Effect.tryPromise({
      try: async () => {
        for (let depth = segments.length; depth > 0; depth--) {
          const candidate = path.join(realWorkspaceRoot, ...segments.slice(0, depth));
          try {
            return path.join(await NodeFSP.realpath(candidate), ...segments.slice(depth));
          } catch (error) {
            // Only a missing entry is skipped; one that exists but cannot resolve is a dangling link.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              () => false,
            );
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || exists) throw error;
          }
        }
        return path.join(realWorkspaceRoot, ...segments);
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    // The path as named is checked too: a `.git/config` symlink resolves away the `.git`.
    const namedTargetPath = path.join(realWorkspaceRoot, ...segments);
    const inGitFolder = Effect.fn("WorkspaceFileSystem.inGitFolder")((checkedPath: string) =>
      Effect.tryPromise({
        try: () => isInGitFolder(checkedPath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: checkedPath,
            operation: "stat",
            cause,
          }),
      }),
    );
    if (
      !isInsideRealRoot(realWorkspaceRoot, realTargetPath) ||
      (yield* inGitFolder(realTargetPath)) ||
      (yield* inGitFolder(namedTargetPath)) ||
      (yield* isServerInternalPath(realTargetPath))
    ) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: realTargetPath,
      });
    }
    return { relativePath: target.relativePath, realTargetPath };
  });

  const assertWritablePath = Effect.fn("WorkspaceFileSystem.assertWritablePath")(function* (
    input: Pick<ProjectWriteFileInput, "cwd" | "relativePath">,
  ) {
    yield* knownWorkspaces.assertContains(input.cwd);
    yield* resolveWriteTarget(input);
  });

  const writeTarget = Effect.fn("WorkspaceFileSystem.writeTarget")(function* (
    input: ProjectWriteFileInput,
    target: { readonly relativePath: string; readonly realTargetPath: string },
    options?: { readonly overwriteInPlace: boolean },
  ) {
    const realTargetPath = target.realTargetPath;
    const expectedRevision = input.expectedRevision;
    const conflict = () => new WorkspaceFileRevisionConflict({ relativePath: input.relativePath });
    const writeError = (cause: unknown) =>
      isWorkspaceFileRevisionConflict(cause)
        ? cause
        : new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: realTargetPath,
            operation: "write-file",
            cause,
          });
    const readStat = () =>
      NodeFSP.lstat(realTargetPath, { bigint: true }).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return null;
        throw cause;
      });
    const openForWrite = () =>
      NodeFSP.open(
        realTargetPath,
        NodeFS.constants.O_WRONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0),
      ).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT" || cause.code === "ELOOP") throw conflict();
        throw cause;
      });
    const current =
      expectedRevision === undefined
        ? null
        : yield* Effect.tryPromise({ try: readStat, catch: writeError });
    if (
      (expectedRevision === null && current !== null) ||
      (typeof expectedRevision === "string" && !current?.isFile())
    )
      return yield* conflict();
    const linkedFile = current && current.nlink > 1n ? current : null;
    const overwriteInPlace = current !== null && options?.overwriteInPlace === true;
    if (linkedFile && !overwriteInPlace)
      return yield* writeError(
        new Error("An atomic save would unlink this file from its other names."),
      );
    const replacesFile = yield* fileSystem
      .exists(realTargetPath)
      .pipe(Effect.orElseSucceed(() => false));
    // readFile decodes the BOM away, so an editor save would otherwise drop it from the file.
    const hasBom = replacesFile && (yield* Effect.promise(() => startsWithUtf8Bom(realTargetPath)));
    const contents =
      hasBom && !input.contents.startsWith(UTF8_BOM) ? UTF8_BOM + input.contents : input.contents;
    if (
      (isDrawnixPath(target.relativePath) || isDrawnixPath(realTargetPath)) &&
      exceedsDrawnixSize(contents)
    ) {
      return yield* drawnixFileTooLarge(target.relativePath, realTargetPath);
    }

    yield* fileSystem.makeDirectory(path.dirname(realTargetPath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: path.dirname(realTargetPath),
            operation: "make-directory",
            cause,
          }),
      ),
    );
    const currentTarget = yield* resolveWriteTarget(input);
    if (currentTarget.realTargetPath !== realTargetPath) {
      return yield* conflict();
    }
    const write = (previousContents: string) =>
      Effect.tryPromise({
        try: async () => {
          if (overwriteInPlace) {
            // Ordinary saves keep the existing inode and check its revision before overwriting it.
            const handle = await openForWrite();
            try {
              if (!sameFileState(current, await handle.stat({ bigint: true }))) throw conflict();
              try {
                await handle.writeFile(contents);
                await handle.truncate(Buffer.byteLength(contents, "utf8"));
                await handle.sync();
              } catch (cause) {
                try {
                  await restoreFileContents(
                    handle,
                    hasBom ? UTF8_BOM + previousContents : previousContents,
                  );
                } catch (restoreError) {
                  throw new AggregateError(
                    [cause, restoreError],
                    "The write failed and the original file contents could not be restored.",
                  );
                }
                throw cause;
              }
            } finally {
              await handle.close();
            }
            return;
          }
          if (expectedRevision !== undefined) {
            const parent = path.dirname(realTargetPath);
            const staging = await NodeFSP.mkdtemp(path.join(parent, ".stair-save-"));
            try {
              const file = path.join(staging, "contents");
              const handle = await NodeFSP.open(
                file,
                "wx",
                current ? Number(current.mode) : undefined,
              );
              try {
                await handle.writeFile(contents);
                if (current && platform !== "win32") {
                  const staged = await handle.stat({ bigint: true });
                  if (staged.uid !== current.uid || staged.gid !== current.gid)
                    await handle.chown(Number(current.uid), Number(current.gid));
                  await handle.chmod(Number(current.mode));
                }
                await handle.sync();
              } finally {
                await handle.close();
              }
              if ((await NodeFSP.realpath(parent)) !== parent) throw conflict();
              if (expectedRevision === null) {
                await NodeFSP.link(file, realTargetPath).catch((cause: NodeJS.ErrnoException) => {
                  if (cause.code === "EEXIST") throw conflict();
                  throw cause;
                });
              } else {
                if (!current) throw conflict();
                // Rename only needs directory access. Check that the file itself allows writing.
                await (await openForWrite()).close();
                if (!sameFileState(current, await readStat())) throw conflict();
                await NodeFSP.rename(file, realTargetPath);
              }
            } finally {
              await NodeFSP.rm(staging, { recursive: true, force: true }).catch(() => undefined);
            }
            return;
          }
          // A symlink swapped in after the check is not followed. Windows lacks O_NOFOLLOW.
          await NodeFSP.writeFile(realTargetPath, contents, {
            flag:
              NodeFS.constants.O_WRONLY |
              NodeFS.constants.O_CREAT |
              NodeFS.constants.O_TRUNC |
              (NodeFS.constants.O_NOFOLLOW ?? 0),
          });
        },
        catch: writeError,
      }).pipe(Effect.uninterruptible);
    const verifiedWrite =
      expectedRevision === undefined
        ? write("")
        : readFile({
            cwd: input.cwd,
            relativePath: input.relativePath,
            allowMissing: true,
            includeRevision: true,
          }).pipe(
            Effect.flatMap((loaded) =>
              (loaded.exists === false ? null : loaded.revision) === expectedRevision
                ? write(loaded.contents)
                : Effect.fail(conflict()),
            ),
          );
    // A path lock does not serialize saves through two names of the same inode.
    yield* linkedFile
      ? writeLocks.withLock(`inode:${linkedFile.dev}:${linkedFile.ino}`, verifiedWrite)
      : verifiedWrite;
    // Editor autosave overwrites existing files, which leaves the indexed paths unchanged, and
    // fff's watcher applies the new contents on its own. A forced rescan re-walks the whole
    // workspace, and the save would wait for it.
    if (!replacesFile) {
      yield* workspaceEntries.refresh(input.cwd);
    }
    return {
      relativePath: target.relativePath,
      ...(input.expectedRevision !== undefined ? { revision: contentRevision(contents) } : {}),
    };
  });

  const writeFile: WorkspaceFileSystem["Service"]["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const target = yield* resolveWriteTarget(input);
    const isDrawnix = isDrawnixPath(target.realTargetPath);
    return yield* writeLocks.withLock(
      target.realTargetPath,
      Effect.gen(function* () {
        const base = input.drawnixBaseContents;
        let contents = input.contents;
        let expectedRevision = input.expectedRevision;
        if (base !== undefined) {
          const conflict = new WorkspaceFileRevisionConflict({ relativePath: target.relativePath });
          if (
            !isDrawnix ||
            !isDrawnixPath(input.relativePath) ||
            typeof expectedRevision !== "string"
          )
            return yield* conflict;
          const tooLarge = drawnixFileTooLarge(target.relativePath, target.realTargetPath);
          if (exceedsDrawnixSize(contents) || exceedsDrawnixSize(base)) return yield* tooLarge;
          const saved = yield* readFile({
            cwd: input.cwd,
            relativePath: input.relativePath,
            allowMissing: true,
            includeRevision: true,
          });
          if (saved.truncated) return yield* tooLarge;
          if (!saved.revision) return yield* conflict;
          const merged = mergeDrawnix(base, contents, saved.contents);
          if (merged === null) return yield* conflict;
          contents = merged;
          expectedRevision = saved.revision;
        }
        const written = yield* writeTarget(
          { ...input, contents, ...(expectedRevision === undefined ? {} : { expectedRevision }) },
          target,
          { overwriteInPlace: !isDrawnix },
        );
        if (isDrawnix)
          yield* PubSub.publish(drawnixWrites, {
            path: target.realTargetPath,
            revision: written.revision ?? contentRevision(contents),
          });
        return contents === input.contents ? written : { ...written, mergedContents: contents };
      }),
    );
  });

  const watchDrawnix: WorkspaceFileSystem["Service"]["watchDrawnix"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* knownWorkspaces.assertContains(input.cwd);
        const target = yield* resolveWriteTarget(input);
        if (!isDrawnixPath(input.relativePath) || !isDrawnixPath(target.realTargetPath))
          return yield* new WorkspacePathNotFileError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: target.realTargetPath,
          });
        const subscription = yield* PubSub.subscribe(drawnixWrites);
        return Stream.concat(
          Stream.make(""),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((change) => change.path === target.realTargetPath),
            Stream.map((change) => change.revision),
          ),
        );
      }),
    );

  const appendNote: WorkspaceFileSystem["Service"]["appendNote"] = Effect.fn(
    "WorkspaceFileSystem.appendNote",
  )(function* (input) {
    if (!/\.(?:md|markdown)$/i.test(input.relativePath)) {
      return yield* new ProjectAppendNoteError({ failure: "invalid_target" });
    }
    yield* knownWorkspaces.assertContains(input.cwd);
    const target = yield* resolveWriteTarget(input);
    if (!/\.(?:md|markdown)$/i.test(target.realTargetPath))
      return yield* new ProjectAppendNoteError({ failure: "invalid_target" });
    return yield* writeLocks.withLock(
      target.realTargetPath,
      Effect.gen(function* () {
        const current = yield* readFile({
          cwd: input.cwd,
          relativePath: input.relativePath,
          allowMissing: true,
          includeRevision: true,
        });
        if (current.exists === false && !input.create) {
          return yield* new ProjectAppendNoteError({ failure: "missing" });
        }
        if (current.truncated) return yield* new ProjectAppendNoteError({ failure: "too_large" });
        const contents = appendNoteMarkdown(current.contents, input.quote, input.requestId);
        if (contents === current.contents) {
          return {
            relativePath: target.relativePath,
            ...(current.revision ? { revision: current.revision } : {}),
          };
        }
        if (Buffer.byteLength(contents, "utf8") > PROJECT_READ_FILE_MAX_BYTES) {
          return yield* new ProjectAppendNoteError({ failure: "too_large" });
        }
        return yield* writeTarget(
          {
            cwd: input.cwd,
            relativePath: input.relativePath,
            contents,
            expectedRevision: current.revision ?? null,
          },
          target,
        );
      }),
    );
  });

  return WorkspaceFileSystem.of({
    getMetadata,
    readFile,
    watchDrawnix,
    assertWritablePath,
    writeFile,
    appendNote,
  });
});

export const layer = Layer.effect(WorkspaceFileSystem, make);
