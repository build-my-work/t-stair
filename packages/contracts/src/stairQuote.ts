import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ComposerContextId } from "./composerContext.ts";
import { ASSISTANT_CITATION_CONTEXT_LENGTH } from "./assistantCitations.ts";

export const STAIR_QUOTE_MAX_CHARS = 8_000;
const QuoteText = Schema.NonEmptyString.check(Schema.isMaxLength(STAIR_QUOTE_MAX_CHARS));
const QuoteTitle = Schema.String.check(Schema.isMaxLength(200));
const NotePath = Schema.NonEmptyString.check(Schema.isMaxLength(1_024));
const SelectionRequestId = Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/));
const QuoteUrl = Schema.NonEmptyString.check(
  Schema.isMaxLength(2_048),
  Schema.makeFilter((value) => {
    const url = URL.parse(value);
    return (
      url !== null &&
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.username === "" &&
      url.password === ""
    );
  }),
);

const WebQuoteSource = Schema.Struct({
  kind: Schema.Literal("web"),
  url: QuoteUrl,
  title: QuoteTitle,
  anchor: Schema.optionalKey(
    Schema.Struct({
      prefix: Schema.String.check(Schema.isMaxLength(72)),
      suffix: Schema.String.check(Schema.isMaxLength(72)),
    }),
  ),
});

export const StairWebSelection = Schema.Struct({ text: QuoteText, source: WebQuoteSource });
export type StairWebSelection = typeof StairWebSelection.Type;
export const isStairWebSelection = Schema.is(StairWebSelection);

export const StairQuoteAction = Schema.Literals([
  "note",
  "choose-note",
  "new-note",
  "chat",
  "choose-chat",
  "new-chat",
]);
export type StairQuoteAction = typeof StairQuoteAction.Type;

const BookSelectionRange = Schema.Struct({
  end: NonNegativeInt,
  fingerprint: Schema.NonEmptyString.check(Schema.isMaxLength(32)),
});

export const StairEpubCfi = Schema.String.check(
  Schema.isMaxLength(1_024),
  Schema.isPattern(/^epubcfi\(\/6\/\d+![\d/,:]+\)$/),
);

export const StairBookLocator = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("pdf"),
    page: NonNegativeInt,
    pageLabel: Schema.String.check(Schema.isMaxLength(100)),
    start: NonNegativeInt,
    range: Schema.optionalKey(BookSelectionRange),
  }),
  Schema.Struct({
    kind: Schema.Literal("epub"),
    chapter: NonNegativeInt,
    title: QuoteTitle,
    start: NonNegativeInt,
    range: Schema.optionalKey(BookSelectionRange),
    cfi: Schema.optionalKey(StairEpubCfi),
  }),
]);
export type StairBookLocator = typeof StairBookLocator.Type;

const FileQuoteSource = Schema.Struct({
  kind: Schema.Literal("file"),
  relativePath: NotePath,
  root: Schema.Literals(["project", "thread"]),
  workspaceRoot: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4_096))),
  threadId: ThreadId,
  revision: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  locator: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("text"),
      start: Schema.optionalKey(NonNegativeInt),
      line: Schema.optionalKey(NonNegativeInt),
    }),
    StairBookLocator,
  ]),
});

const ChatQuoteSource = Schema.Struct({
  kind: Schema.Literal("chat"),
  role: Schema.optionalKey(Schema.Literal("user")),
  threadId: ThreadId,
  messageId: MessageId,
  title: QuoteTitle,
  selector: Schema.optionalKey(
    Schema.Struct({
      start: NonNegativeInt,
      end: NonNegativeInt,
      prefix: Schema.String.check(Schema.isMaxLength(ASSISTANT_CITATION_CONTEXT_LENGTH)),
      suffix: Schema.String.check(Schema.isMaxLength(ASSISTANT_CITATION_CONTEXT_LENGTH)),
    }),
  ),
});

export const StairQuote = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
  text: QuoteText,
  source: Schema.Union([WebQuoteSource, FileQuoteSource, ChatQuoteSource]),
});
export type StairQuote = typeof StairQuote.Type;

export const StairQuoteRecord = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("stair-doc-quote"),
  contextId: ComposerContextId,
  label: QuoteTitle,
  payload: StairQuote,
});
export type StairQuoteRecord = typeof StairQuoteRecord.Type;
export const isStairQuoteRecord = Schema.is(StairQuoteRecord);

export const DesktopBrowserQuote = Schema.Struct({
  tabId: Schema.NonEmptyString.check(Schema.isMaxLength(512)),
  requestId: SelectionRequestId,
  action: Schema.Union([StairQuoteAction, Schema.Literals(["capture", "expired"])]),
  ...StairWebSelection.fields,
});
export type DesktopBrowserQuote = typeof DesktopBrowserQuote.Type;
export const isDesktopBrowserQuote = Schema.is(DesktopBrowserQuote);

export const ProjectAppendNoteInput = Schema.Struct({
  projectId: ProjectId,
  relativePath: NotePath,
  requestId: SelectionRequestId,
  create: Schema.Boolean,
  quote: StairQuote,
});
export type ProjectAppendNoteInput = typeof ProjectAppendNoteInput.Type;

export class ProjectAppendNoteError extends Schema.TaggedError<ProjectAppendNoteError>()(
  "ProjectAppendNoteError",
  {
    failure: Schema.Literals([
      "unavailable",
      "invalid_target",
      "missing",
      "revision",
      "too_large",
      "write_failed",
    ]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.failure) {
      case "unavailable":
        return "The source project is unavailable.";
      case "invalid_target":
        return "Choose a Markdown file inside the source project.";
      case "missing":
        return "The note file no longer exists.";
      case "revision":
        return "The note file changed. Try appending the selection again.";
      case "too_large":
        return "The Markdown file is too large to append this selection.";
      case "write_failed":
        return "The selection could not be saved to the note.";
    }
  }
}
