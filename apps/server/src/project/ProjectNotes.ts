import {
  ProjectAppendNoteError,
  type ProjectAppendNoteInput,
  type ProjectWriteFileResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";

export class ProjectNotes extends Context.Service<
  ProjectNotes,
  {
    readonly append: (
      input: ProjectAppendNoteInput,
    ) => Effect.Effect<ProjectWriteFileResult, ProjectAppendNoteError>;
  }
>()("t3/project/ProjectNotes") {}

export const resolveNoteProject = Effect.fn("ProjectNotes.resolveProject")(function* (
  input: Pick<ProjectAppendNoteInput, "projectId" | "quote">,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;

  const environmentId = yield* environment.getEnvironmentId;
  if (input.quote.environmentId !== environmentId || input.quote.projectId !== input.projectId) {
    return yield* new ProjectAppendNoteError({ failure: "unavailable" });
  }
  const source = input.quote.source;
  if (source.kind !== "web" && source.threadId !== input.quote.threadId)
    return yield* new ProjectAppendNoteError({ failure: "unavailable" });
  const thread = yield* threads
    .findThread(input.quote.threadId)
    .pipe(
      Effect.mapError((cause) => new ProjectAppendNoteError({ failure: "unavailable", cause })),
    );
  if (
    (thread && thread.projectId !== input.projectId) ||
    (!thread && (source.kind === "chat" || (source.kind === "file" && source.root === "thread")))
  )
    return yield* new ProjectAppendNoteError({ failure: "unavailable" });
  const project = yield* projects
    .get(input.projectId)
    .pipe(
      Effect.mapError((cause) => new ProjectAppendNoteError({ failure: "unavailable", cause })),
    );
  if (Option.isNone(project)) return yield* new ProjectAppendNoteError({ failure: "unavailable" });
  return project.value;
});

const make = Effect.gen(function* () {
  const filesystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof resolveNoteProject>>>();

  const append = Effect.fn("ProjectNotes.append")(function* (input: ProjectAppendNoteInput) {
    const project = yield* resolveNoteProject(input).pipe(Effect.provideContext(context));
    return yield* filesystem.appendNote({ ...input, cwd: project.workspaceRoot }).pipe(
      Effect.mapError((cause) =>
        cause._tag === "ProjectAppendNoteError"
          ? cause
          : new ProjectAppendNoteError({
              failure: cause._tag === "WorkspaceFileRevisionConflict" ? "revision" : "write_failed",
              cause,
            }),
      ),
    );
  });
  return ProjectNotes.of({ append });
});

export const layer = Layer.effect(ProjectNotes, make);
