import * as Schema from "effect/Schema";

import { ProjectId, ThreadId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const SKILL_PACKAGE_UPLOAD_LIMIT = 8 * 1024 * 1024;
export const SKILL_PACKAGE_UPLOAD_PATH = "/api/skills/upload";

const PathText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const Slug = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/));
const Token = Schema.String.check(Schema.isUUID());

export const SkillMarket = Schema.Literals(["skills-sh", "eduhub"]);
export type SkillMarket = typeof SkillMarket.Type;

export const SkillCheckout = Schema.Struct({
  projectId: ProjectId,
  threadId: Schema.optionalKey(ThreadId),
});
export type SkillCheckout = typeof SkillCheckout.Type;

export const SkillInstallTarget = Schema.Struct({
  instanceId: ProviderInstanceId,
  checkout: Schema.optionalKey(SkillCheckout),
});
export type SkillInstallTarget = typeof SkillInstallTarget.Type;

export const SkillRemoteSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("github"),
    url: PathText,
    skill: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
    skillPath: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
  }),
  Schema.Struct({
    kind: Schema.Literal("eduhub"),
    slug: Slug,
    version: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  }),
]);
export type SkillRemoteSource = typeof SkillRemoteSource.Type;

export const SkillCatalogEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  url: Schema.String,
  source: SkillRemoteSource,
});
export type SkillCatalogEntry = typeof SkillCatalogEntry.Type;

export const SkillCatalogInput = Schema.Struct({
  market: SkillMarket,
  query: Schema.String.check(Schema.isMaxLength(200)),
});

export const SkillManagedInstallation = Schema.Struct({
  slug: Slug,
  name: Schema.String,
  path: PathText,
  source: Schema.Literals(["github", "eduhub", "upload"]),
  originId: Schema.String,
  revision: Schema.optionalKey(Schema.String),
  update: Schema.optionalKey(SkillRemoteSource),
  contentHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
export type SkillManagedInstallation = typeof SkillManagedInstallation.Type;

export const SkillTargetOptionsInput = Schema.Struct({
  checkout: Schema.optionalKey(SkillCheckout),
});
export const SkillTargetOptions = Schema.Struct({
  cwd: PathText,
  targets: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      directory: PathText,
      installed: Schema.Array(SkillManagedInstallation),
    }),
  ),
});
export type SkillTargetOptions = typeof SkillTargetOptions.Type;

export const SkillPreviewInput = Schema.Struct({
  target: SkillInstallTarget,
  source: Schema.Union([
    SkillRemoteSource,
    Schema.Struct({
      kind: Schema.Literal("installed"),
      slug: Slug,
    }),
  ]),
});
export type SkillPreviewInput = typeof SkillPreviewInput.Type;

export const SkillUploadInput = Schema.Struct({
  target: SkillInstallTarget,
  sizeBytes: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: SKILL_PACKAGE_UPLOAD_LIMIT }),
  ),
});
export const SkillUploadResult = Schema.Struct({ relativeUrl: Schema.String });

export const SkillPreview = Schema.Struct({
  token: Token,
  directory: PathText,
  affectedInstances: Schema.Array(ProviderInstanceId),
  sourceUrl: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  candidates: Schema.Array(
    Schema.Struct({
      slug: Slug,
      name: Schema.String,
      description: Schema.String,
      markdown: Schema.String,
      files: Schema.Array(Schema.String),
      replaces: Schema.Boolean,
      modified: Schema.Boolean,
    }),
  ),
});
export type SkillPreview = typeof SkillPreview.Type;

export const SkillInstallInput = Schema.Struct({
  target: SkillInstallTarget,
  token: Token,
  slugs: Schema.Array(Slug).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  replace: Schema.Boolean,
});

export const SkillUninstallInput = Schema.Struct({
  target: SkillInstallTarget,
  slug: Slug,
  directory: PathText,
  contentHash: SkillManagedInstallation.fields.contentHash,
  discardChanges: Schema.Boolean,
});

export class SkillMarketplaceError extends Schema.TaggedError<
  SkillMarketplaceError,
  { readonly brand: unique symbol }
>()("SkillMarketplaceError", {
  detail: Schema.String,
  code: Schema.optionalKey(
    Schema.Literals(["conflict", "modified", "expired", "unavailable", "current"]),
  ),
}) {
  override get message(): string {
    return this.detail;
  }
}
