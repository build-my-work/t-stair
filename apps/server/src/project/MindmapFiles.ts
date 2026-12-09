import { createBoard, withHistory } from "@plait/core";
import {
  applyMindmapOperations,
  createMindmapDocument,
  getMindmapOutline,
  parseDrawnixDocument,
  type DrawnixDocument,
  type MindmapNode,
  type MindmapOperation,
} from "@ttsworld/drawnix/editor";
import {
  MindmapFileError,
  type ProjectCreateMindmapInput,
  type ProjectCreateMindmapResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";

const DrawnixJson = Schema.fromJsonString(Schema.Unknown);
const decodeDocument = Schema.decodeUnknownEffect(DrawnixJson);
const encodeDocument = Schema.encodeEffect(DrawnixJson);

function isMindmapPath(relativePath: string): boolean {
  return (
    /\.drawnix$/i.test(relativePath) &&
    !relativePath.split(/[\\/]/u).includes("..") &&
    !/^(?:[\\/]|[a-z]:)/i.test(relativePath)
  );
}

interface Target {
  readonly threadId: ThreadId;
  readonly relativePath: string;
}

interface SavedMindmap {
  readonly relativePath: string;
  readonly revision: string;
  readonly roots: ReadonlyArray<MindmapNode>;
}

export class MindmapFiles extends Context.Service<
  MindmapFiles,
  {
    readonly read: (target: Target) => Effect.Effect<SavedMindmap, MindmapFileError>;
    readonly createEmpty: (
      input: ProjectCreateMindmapInput,
    ) => Effect.Effect<ProjectCreateMindmapResult, MindmapFileError>;
    readonly create: (
      target: Target & { readonly markdown: string },
    ) => Effect.Effect<SavedMindmap, MindmapFileError>;
    readonly update: (
      target: Target & {
        readonly revision: string;
        readonly operations: ReadonlyArray<MindmapOperation>;
      },
    ) => Effect.Effect<SavedMindmap, MindmapFileError>;
  }
>()("t3/project/MindmapFiles") {}

const make = Effect.gen(function* () {
  const workspace = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;

  const location = Effect.fn("MindmapFiles.location")(
    function* (target: Target) {
      if (!isMindmapPath(target.relativePath)) {
        return yield* new MindmapFileError({ failure: "unavailable" });
      }
      const thread = yield* threads.findThread(target.threadId);
      if (!thread) return yield* new MindmapFileError({ failure: "unavailable" });
      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) return yield* new MindmapFileError({ failure: "unavailable" });
      return {
        cwd: thread.worktreePath ?? project.value.workspaceRoot,
        relativePath: target.relativePath,
      };
    },
    Effect.mapError((cause) =>
      cause._tag === "MindmapFileError"
        ? cause
        : new MindmapFileError({ failure: "unavailable", cause }),
    ),
  );

  const load = Effect.fn("MindmapFiles.load")(function* (target: Target) {
    const file = yield* location(target);
    const result = yield* workspace
      .readFile({ ...file, includeRevision: true }, "workspace")
      .pipe(Effect.mapError((cause) => new MindmapFileError({ failure: "unavailable", cause })));
    if (result.truncated) return yield* new MindmapFileError({ failure: "too_large" });
    if (!result.revision) return yield* new MindmapFileError({ failure: "document" });
    const document = yield* Effect.try({
      try: () => parseDrawnixDocument(result.contents),
      catch: (cause) => new MindmapFileError({ failure: "document", cause }),
    });
    return { file, result, document, revision: result.revision };
  });

  const read = Effect.fn("MindmapFiles.read")(function* (target: Target) {
    const loaded = yield* load(target);
    const roots = yield* Effect.try({
      try: () => getMindmapOutline(loaded.document.elements),
      catch: (cause) => new MindmapFileError({ failure: "document", cause }),
    });
    return {
      relativePath: loaded.result.relativePath,
      revision: loaded.revision,
      roots,
    };
  });
  const save = Effect.fn("MindmapFiles.save")(function* (
    file: ProjectCreateMindmapInput,
    document: DrawnixDocument,
    expectedRevision: string | null,
  ) {
    const contents = yield* encodeDocument(document).pipe(
      Effect.mapError((cause) => new MindmapFileError({ failure: "document", cause })),
    );
    const written = yield* workspace
      .writeFile({
        ...file,
        contents,
        expectedRevision,
      })
      .pipe(
        Effect.mapError((cause) => {
          switch (cause._tag) {
            case "WorkspaceFileRevisionConflict":
              return new MindmapFileError({ failure: "revision", cause });
            case "WorkspaceFileTooLargeError":
              return new MindmapFileError({ failure: "too_large", cause });
            default:
              return new MindmapFileError({ failure: "write", cause });
          }
        }),
      );
    if (!written.revision) return yield* new MindmapFileError({ failure: "write" });
    return { relativePath: written.relativePath, revision: written.revision };
  });

  const createEmpty = Effect.fn("MindmapFiles.createEmpty")(function* (
    input: ProjectCreateMindmapInput,
  ) {
    if (!isMindmapPath(input.relativePath))
      return yield* new MindmapFileError({ failure: "unavailable" });
    return yield* save(
      input,
      { type: "drawnix", source: "web", version: 1, elements: [], viewport: { zoom: 1 } },
      null,
    );
  });

  const create = Effect.fn("MindmapFiles.create")(function* (
    target: Target & { readonly markdown: string },
  ) {
    const file = yield* location(target);
    const document = yield* Effect.try({
      try: () => createMindmapDocument(target.markdown),
      catch: (cause) => new MindmapFileError({ failure: "document", cause }),
    });
    const written = yield* save(file, document, null);
    return { ...written, roots: getMindmapOutline(document.elements) };
  });
  const update = Effect.fn("MindmapFiles.update")(function* (
    target: Target & {
      readonly revision: string;
      readonly operations: ReadonlyArray<MindmapOperation>;
    },
  ) {
    const loaded = yield* load(target);
    if (loaded.revision !== target.revision)
      return yield* new MindmapFileError({ failure: "revision" });
    const original = yield* decodeDocument(loaded.result.contents).pipe(
      Effect.mapError((cause) => new MindmapFileError({ failure: "document", cause })),
    );
    const changed = yield* Effect.try({
      try: () => {
        const board = withHistory(createBoard(structuredClone(loaded.document.elements)));
        applyMindmapOperations(board, [...target.operations]);
        return {
          roots: getMindmapOutline(board.children),
          document: {
            ...loaded.document,
            ...(original && typeof original === "object" ? original : {}),
            elements: board.children,
          },
        };
      },
      catch: (cause) => new MindmapFileError({ failure: "document", cause }),
    });
    const written = yield* save(loaded.file, changed.document, target.revision);
    return { ...written, roots: changed.roots };
  });
  return MindmapFiles.of({ read, create, createEmpty, update });
});

export const layer = Layer.effect(MindmapFiles, make);
