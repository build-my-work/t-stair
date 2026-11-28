import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, ThreadId, type StairBook } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ReaderState from "./ReaderState.ts";

const environmentId = EnvironmentId.make("environment");
const book = {
  environmentId,
  projectId: ProjectId.make("reading"),
  threadId: ThreadId.make("thread"),
  root: "project",
  workspaceRoot: "/workspace",
  relativePath: "current.pdf",
  revision: "current",
} satisfies StairBook;

const layerTest = ReaderState.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ProjectStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer)),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({ findThread: () => Effect.succeed(null) }),
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  ),
);

it.effect("bounds the resume cache without letting old highlights block a new book", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const reader = yield* ReaderState.ReaderState;
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, default_model_selection_json,
        scripts_json, created_at, updated_at, deleted_at
      ) VALUES (
        ${book.projectId}, 'Reading', ${book.workspaceRoot}, NULL,
        '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
      )
    `;
    const progress = { kind: "pdf", page: 2, offset: 5, zoom: null, left: 0 } as const;
    const highlight = {
      id: "00000000-0000-4000-8000-000000000001",
      text: "Keep this annotation",
      locator: { kind: "pdf", page: 0, pageLabel: "1", start: 0 },
    } as const;
    yield* sql`
      WITH RECURSIVE versions(number) AS (
        VALUES (1) UNION ALL SELECT number + 1 FROM versions WHERE number < 512
      )
      INSERT INTO stair_reader_state (book_key, state_json, updated_at)
      SELECT json_array(${book.projectId}, ${book.workspaceRoot}, 'previous.pdf', 'marked-' || number),
        ${JSON.stringify({ progress: null, highlights: [highlight] })}, number
      FROM versions
      UNION ALL
      SELECT json_array(${book.projectId}, ${book.workspaceRoot}, 'previous.pdf', 'resume-' || number),
        ${JSON.stringify({ progress, highlights: [] })}, number
      FROM versions
    `;

    yield* reader.update({ book, change: { kind: "progress", progress } });
    expect(yield* reader.read(book)).toEqual({ progress, highlights: [] });
    expect(
      yield* reader.read({ ...book, relativePath: "previous.pdf", revision: "resume-1" }),
    ).toEqual({ progress: null, highlights: [] });
    expect(
      yield* reader.read({ ...book, relativePath: "previous.pdf", revision: "resume-2" }),
    ).toEqual({ progress, highlights: [] });

    yield* reader.update({ book, change: { kind: "highlight", highlight } });
    expect(yield* reader.read(book)).toEqual({ progress, highlights: [highlight] });
    expect(
      yield* reader.read({ ...book, relativePath: "previous.pdf", revision: "marked-1" }),
    ).toEqual({ progress: null, highlights: [highlight] });
  }).pipe(Effect.provide(layerTest)),
);
