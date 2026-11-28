import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { StairBookLocator, StairEpubCfi } from "./stairQuote.ts";

export const STAIR_HIGHLIGHT_LIMIT = 150;
export const STAIR_HIGHLIGHT_TEXT_LIMIT = 2_000;
const Offset = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Id = Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/));

export const StairBook = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
  root: Schema.Literals(["project", "thread"]),
  workspaceRoot: TrimmedNonEmptyString,
  relativePath: Schema.NonEmptyString.check(Schema.isMaxLength(1_024)),
  revision: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
});
export type StairBook = typeof StairBook.Type;

export const StairBookProgress = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("pdf"),
    page: NonNegativeInt,
    offset: Offset,
    zoom: Schema.NullOr(Offset),
    left: Offset,
  }),
  Schema.Struct({
    kind: Schema.Literal("epub"),
    index: NonNegativeInt,
    anchor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_024))),
    cfi: Schema.optionalKey(StairEpubCfi),
    offset: Offset,
    zoom: Schema.optionalKey(
      Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0.5), Schema.isLessThanOrEqualTo(2)),
    ),
  }),
]);
export type StairBookProgress = typeof StairBookProgress.Type;

const StairHighlight = Schema.Struct({
  id: Id,
  text: Schema.NonEmptyString.check(Schema.isMaxLength(STAIR_HIGHLIGHT_TEXT_LIMIT)),
  locator: StairBookLocator,
});
export type StairHighlight = typeof StairHighlight.Type;

export const StairReaderState = Schema.Struct({
  progress: Schema.NullOr(StairBookProgress),
  highlights: Schema.Array(StairHighlight).check(Schema.isMaxLength(STAIR_HIGHLIGHT_LIMIT)),
});
export type StairReaderState = typeof StairReaderState.Type;

export const StairReaderMutation = Schema.Struct({
  book: StairBook,
  change: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("progress"), progress: StairBookProgress }),
    Schema.Struct({ kind: Schema.Literal("highlight"), highlight: StairHighlight }),
    Schema.Struct({ kind: Schema.Literal("remove"), id: Id }),
  ]),
});
export type StairReaderMutation = typeof StairReaderMutation.Type;

export class StairReaderError extends Schema.TaggedError<StairReaderError>()("StairReaderError", {
  failure: Schema.Literals(["unavailable", "limit", "storage"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.failure) {
      case "unavailable":
        return "This book is not available in the source project.";
      case "limit":
        return "Remove a highlight before adding another.";
      case "storage":
        return "The reading state could not be saved.";
    }
  }
}
