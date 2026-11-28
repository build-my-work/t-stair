import {
  STAIR_HIGHLIGHT_LIMIT,
  type StairBook,
  StairReaderError,
  type StairReaderMutation,
  StairReaderState,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const BookStateJson = Schema.fromJsonString(StairReaderState);
const decodeState = Schema.decodeUnknownEffect(BookStateJson);
const encodeState = Schema.encodeEffect(BookStateJson);
const encodeBookKey = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const EMPTY_STATE: StairReaderState = { progress: null, highlights: [] };
const RESUME_CACHE_LIMIT = 512;

export class ReaderState extends Context.Service<
  ReaderState,
  {
    readonly read: (book: StairBook) => Effect.Effect<StairReaderState, StairReaderError>;
    readonly update: (request: StairReaderMutation) => Effect.Effect<void, StairReaderError>;
  }
>()("t3/project/ReaderState") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const paths = yield* WorkspacePaths.WorkspacePaths;

  const bookKey = Effect.fn("ReaderState.bookKey")(
    function* (book: StairBook) {
      const environmentId = yield* environment.getEnvironmentId;
      if (environmentId !== book.environmentId || !/\.(pdf|epub)$/i.test(book.relativePath)) {
        return yield* new StairReaderError({ failure: "unavailable" });
      }
      const project = yield* projects.get(book.projectId);
      if (Option.isNone(project)) return yield* new StairReaderError({ failure: "unavailable" });
      const thread = yield* projections.findThread(book.threadId);
      if ((thread && thread.projectId !== book.projectId) || (book.root === "thread" && !thread))
        return yield* new StairReaderError({ failure: "unavailable" });
      const workspaceRoot =
        book.root === "thread" ? thread?.worktreePath : project.value.workspaceRoot;
      if (workspaceRoot !== book.workspaceRoot)
        return yield* new StairReaderError({ failure: "unavailable" });
      const target = yield* paths.resolveRelativePathWithinRoot({
        workspaceRoot,
        relativePath: book.relativePath,
      });
      return yield* encodeBookKey([
        book.projectId,
        workspaceRoot,
        target.relativePath,
        book.revision,
      ]);
    },
    Effect.mapError((cause) =>
      cause._tag === "StairReaderError"
        ? cause
        : new StairReaderError({ failure: "unavailable", cause }),
    ),
  );

  const load = Effect.fn("ReaderState.load")(
    function* (key: string) {
      const [entry] = yield* sql<{ readonly state_json: string }>`
      SELECT state_json FROM stair_reader_state WHERE book_key = ${key}
    `;
      return entry ? yield* decodeState(entry.state_json) : EMPTY_STATE;
    },
    Effect.mapError((cause) => new StairReaderError({ failure: "storage", cause })),
  );

  const read = Effect.fn("ReaderState.read")(function* (book: StairBook) {
    return yield* load(yield* bookKey(book));
  });

  const update = Effect.fn("ReaderState.update")(function* ({ book, change }: StairReaderMutation) {
    const key = yield* bookKey(book);
    const kind = book.relativePath.toLowerCase().endsWith(".pdf") ? "pdf" : "epub";
    if (
      (change.kind === "progress" && change.progress.kind !== kind) ||
      (change.kind === "highlight" && change.highlight.locator.kind !== kind)
    ) {
      return yield* new StairReaderError({ failure: "unavailable" });
    }
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* load(key);
          let state: StairReaderState;
          switch (change.kind) {
            case "progress":
              state = { ...current, progress: change.progress };
              break;
            case "remove":
              state = {
                ...current,
                highlights: current.highlights.filter((entry) => entry.id !== change.id),
              };
              break;
            case "highlight":
              if (current.highlights.some((entry) => entry.id === change.highlight.id)) return;
              if (current.highlights.length >= STAIR_HIGHLIGHT_LIMIT)
                return yield* new StairReaderError({ failure: "limit" });
              state = { ...current, highlights: [...current.highlights, change.highlight] };
              break;
          }
          if (state.progress === null && state.highlights.length === 0) {
            yield* sql`DELETE FROM stair_reader_state WHERE book_key = ${key}`;
            return;
          }
          const now = yield* Clock.currentTimeMillis;
          const stateJson = yield* encodeState(state);
          yield* sql`
        INSERT INTO stair_reader_state(book_key, state_json, updated_at)
        VALUES (${key}, ${stateJson}, ${now})
        ON CONFLICT(book_key) DO UPDATE SET
          state_json = excluded.state_json, updated_at = excluded.updated_at
      `;
          if (
            state.highlights.length === 0 &&
            (current.progress === null || current.highlights.length > 0)
          ) {
            yield* sql`
              DELETE FROM stair_reader_state WHERE book_key IN (
                SELECT book_key FROM stair_reader_state
                WHERE book_key <> ${key} AND json_array_length(state_json, '$.highlights') = 0
                ORDER BY updated_at DESC, book_key DESC LIMIT -1 OFFSET ${RESUME_CACHE_LIMIT - 1}
              )
            `;
          }
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          cause._tag === "StairReaderError"
            ? cause
            : new StairReaderError({ failure: "storage", cause }),
        ),
      );
  });
  return ReaderState.of({ read, update });
});

export const layer = Layer.effect(ReaderState, make);
