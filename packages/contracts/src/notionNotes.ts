import * as Schema from "effect/Schema";

import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { StairQuote } from "./stairQuote.ts";

export const NotionPageId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));
const NotionNotePath = Schema.Array(NotionPageId).check(
  Schema.isMaxLength(32),
  Schema.makeFilter((path) => new Set(path).size === path.length),
);
const NotionPageTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(200));

export const NotionNoteDefault = Schema.Struct({
  rootPageId: NotionPageId,
  path: NotionNotePath.check(Schema.isMinLength(1)),
  title: NotionPageTitle,
});
export type NotionNoteDefault = typeof NotionNoteDefault.Type;

export const ProjectNotionPage = Schema.Struct({
  id: NotionPageId,
  title: NotionPageTitle,
  url: Schema.NonEmptyString.check(Schema.isMaxLength(2_048)),
});
export type ProjectNotionPage = typeof ProjectNotionPage.Type;

export const ProjectPrepareNotionInput = Schema.Struct({
  projectId: ProjectId,
  rootPageId: NotionPageId,
});

const NotionPageTarget = Schema.Struct({
  ...ProjectPrepareNotionInput.fields,
  path: NotionNotePath,
});

const NotionBrowseProof = Schema.Struct({
  instanceId: ProviderInstanceId,
  connectionId: Schema.String.check(Schema.isUUID()),
  expiresAt: Schema.Int,
  signature: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u)),
});

export const ProjectNotionChildrenInput = Schema.Struct({
  ...NotionPageTarget.fields,
  browseProof: Schema.optionalKey(NotionBrowseProof),
});
export const ProjectNotionChildPage = Schema.Struct({
  ...ProjectNotionPage.fields,
  browseProof: NotionBrowseProof,
});
export type ProjectNotionChildPage = typeof ProjectNotionChildPage.Type;
export const ProjectNotionChildrenResult = Schema.Struct({
  page: ProjectNotionPage,
  children: Schema.Array(ProjectNotionChildPage),
});
export type ProjectNotionChildrenResult = typeof ProjectNotionChildrenResult.Type;

export const ProjectSaveNotionNoteInput = Schema.Struct({
  ...NotionPageTarget.fields,
  quote: StairQuote,
  newTitle: Schema.optionalKey(NotionPageTitle),
  makeDefault: Schema.Boolean,
});
export const ProjectSaveNotionNoteResult = Schema.Struct({
  page: ProjectNotionPage,
  defaultSaved: Schema.Boolean,
});

export class ProjectNotionNoteError extends Schema.TaggedError<ProjectNotionNoteError>()(
  "ProjectNotionNoteError",
  {
    reason: Schema.Literals([
      "unavailable",
      "connection",
      "outside-project",
      "browse-expired",
      "write-unconfirmed",
    ]),
  },
) {}
