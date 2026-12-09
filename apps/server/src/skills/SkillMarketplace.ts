import {
  SKILL_PACKAGE_UPLOAD_PATH,
  SkillMarketplaceError,
  type AuthSessionId,
  type ProviderInstanceId,
  type SkillCatalogEntry,
  type SkillCatalogInput,
  type SkillCheckout,
  type SkillInstallInput,
  type SkillInstallTarget,
  type SkillPreview,
  type SkillPreviewInput,
  type SkillManagedInstallation,
  type SkillTargetOptions,
  type SkillUninstallInput,
  type SkillUploadInput,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import {
  resolveSkillSource,
  searchSkillCatalog,
  type ResolvedSkillSource,
} from "./SkillCatalogs.ts";
import {
  inspectSkillInstallation,
  readSkillInstallations,
  removeSkillInstallation,
  resolveSkillDirectory,
  writeSkillInstallations,
  type SkillInstallEntry,
} from "./SkillInstallations.ts";
import {
  hashSkillFiles,
  marketplaceError,
  readSkillArchive,
  readSkillBytes,
  selectSkillPackages,
} from "./SkillPackages.ts";

const PREVIEW_TTL_MS = 15 * 60 * 1000;
const UPLOAD_TTL_MS = 2 * 60 * 1000;
const PREVIEW_CACHE_BYTES = 96 * 1024 * 1024;
const MAX_PREVIEWS = 12;

interface ResolvedTarget {
  readonly directory: string;
  readonly cwd: string;
  readonly instanceId: ProviderInstanceId;
}

interface PendingPreview {
  readonly expiresAt: number;
  readonly owner: AuthSessionId;
  readonly input: SkillInstallTarget;
  readonly directory: string;
  readonly entries: ReadonlyArray<SkillInstallEntry>;
  readonly size: number;
}

interface PendingUpload {
  readonly expiresAt: number;
  readonly owner: AuthSessionId;
  readonly input: SkillInstallTarget;
  readonly directory: string;
  readonly size: number;
}

function sameTarget(left: SkillInstallTarget, right: SkillInstallTarget): boolean {
  return (
    left.instanceId === right.instanceId &&
    left.checkout?.projectId === right.checkout?.projectId &&
    left.checkout?.threadId === right.checkout?.threadId
  );
}

const isMarketplaceError = Schema.is(SkillMarketplaceError);

const operationMessages = {
  catalog: "Could not load the skill catalog.",
  targets: "Could not read the available skill installation directories.",
  preview: "Could not download or prepare the skill package.",
  package: "The skill package contains invalid UTF-8 or YAML frontmatter.",
  checkout: "The skill path is protected or outside the selected checkout.",
  createUpload: "Could not prepare the skill upload.",
  upload: "Could not read the uploaded skill package.",
  install: "Could not install the selected skills.",
  uninstall: "Could not uninstall the skill.",
} as const;

class SkillMarketplaceOperationError extends Schema.TaggedError<
  SkillMarketplaceOperationError,
  { readonly brand: unique symbol }
>()("SkillMarketplaceOperationError", {
  operation: Schema.Literals(
    Object.keys(operationMessages) as Array<keyof typeof operationMessages>,
  ),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return operationMessages[this.operation];
  }
}

type SkillMarketplaceFailure = SkillMarketplaceError | SkillMarketplaceOperationError;
const isOperationError = Schema.is(SkillMarketplaceOperationError);

function operationFailure(
  operation: keyof typeof operationMessages,
  cause: unknown,
): SkillMarketplaceFailure {
  if (isMarketplaceError(cause) || isOperationError(cause)) return cause;
  return new SkillMarketplaceOperationError({ operation, cause });
}

export function toPublicError(error: SkillMarketplaceFailure): SkillMarketplaceError {
  if (error._tag === "SkillMarketplaceError") return error;
  return marketplaceError(error.message);
}

export class SkillMarketplace extends Context.Service<
  SkillMarketplace,
  {
    readonly catalog: (
      input: typeof SkillCatalogInput.Type,
    ) => Effect.Effect<ReadonlyArray<SkillCatalogEntry>, SkillMarketplaceFailure>;
    readonly targets: (
      checkout?: SkillCheckout,
    ) => Effect.Effect<SkillTargetOptions, SkillMarketplaceFailure>;
    readonly preview: (
      owner: AuthSessionId,
      input: SkillPreviewInput,
    ) => Effect.Effect<SkillPreview, SkillMarketplaceFailure>;
    readonly createUpload: (
      owner: AuthSessionId,
      input: typeof SkillUploadInput.Type,
    ) => Effect.Effect<{ readonly relativeUrl: string }, SkillMarketplaceFailure>;
    readonly upload: <E>(
      token: string,
      body: Stream.Stream<Uint8Array, E>,
    ) => Effect.Effect<SkillPreview, SkillMarketplaceFailure>;
    readonly install: (
      owner: AuthSessionId,
      input: typeof SkillInstallInput.Type,
    ) => Effect.Effect<void, SkillMarketplaceFailure>;
    readonly uninstall: (
      input: typeof SkillUninstallInput.Type,
    ) => Effect.Effect<void, SkillMarketplaceFailure>;
  }
>()("t3/skills/SkillMarketplace") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const workspace = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const locks = yield* KeyedLock.make<string>();
  const packageSlots = yield* Semaphore.make(2);
  const previews = new Map<string, PendingPreview>();
  const uploads = new Map<string, PendingUpload>();

  const provide =
    (operation: keyof typeof operationMessages) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError((cause) => operationFailure(operation, cause)),
      );

  const getCwd = Effect.fn("SkillMarketplace.getCwd")(function* (checkout?: SkillCheckout) {
    if (!checkout) return home;
    const project = yield* projects.getShell(checkout.projectId);
    if (Option.isNone(project))
      return yield* marketplaceError("This project is no longer available.");
    let cwd = project.value.workspaceRoot;
    if (checkout.threadId !== undefined) {
      const thread = yield* threads.getThreadShell(checkout.threadId);
      if (!thread || thread.projectId !== checkout.projectId || !thread.worktreePath) {
        return yield* marketplaceError("This worktree is no longer available.");
      }
      cwd = thread.worktreePath;
    }
    const info = yield* fs.stat(cwd).pipe(Effect.option);
    if (Option.getOrUndefined(info)?.type !== "Directory") {
      return yield* marketplaceError("The selected checkout does not exist.");
    }
    return yield* fs.realPath(cwd);
  });

  const assertCheckoutSkillPath = Effect.fn("SkillMarketplace.assertCheckoutSkillPath")(function* (
    cwd: string,
    directory: string,
  ) {
    yield* workspace
      .assertWritablePath({
        cwd,
        relativePath: path.relative(cwd, path.join(directory, "SKILL.md")),
      })
      .pipe(Effect.mapError((cause) => operationFailure("checkout", cause)));
  });

  // The target lookups already have spans, and resolveSkillDirectory traces the filesystem work.
  const resolveTarget = Effect.fnUntraced(function* (
    instance: ProviderInstance | undefined,
    cwd: string,
    checkout?: SkillCheckout,
  ) {
    if (!instance?.enabled || !instance.skillDirectory) return null;
    const directory = yield* instance.skillDirectory({
      cwd,
      scope: checkout ? "project" : "personal",
    });
    if (directory === null) return null;
    const resolved = yield* resolveSkillDirectory(directory, checkout ? cwd : undefined);
    if (checkout) yield* assertCheckoutSkillPath(cwd, directory);
    return {
      instanceId: instance.instanceId,
      cwd,
      directory: resolved,
    } satisfies ResolvedTarget;
  });

  const getTargets = Effect.fn("SkillMarketplace.getTargets")(function* (checkout?: SkillCheckout) {
    const cwd = yield* getCwd(checkout);
    const providers = yield* instances.listInstances;
    const targets = yield* Effect.forEach(
      providers,
      (instance) => resolveTarget(instance, cwd, checkout).pipe(Effect.orElseSucceed(() => null)),
      { concurrency: 4 },
    );
    return { cwd, targets: targets.filter((target) => target !== null) };
  });

  const getTarget = Effect.fn("SkillMarketplace.getTarget")(function* (input: SkillInstallTarget) {
    const cwd = yield* getCwd(input.checkout);
    const instance = yield* instances.getInstance(input.instanceId);
    const target = yield* resolveTarget(instance, cwd, input.checkout);
    if (target === null) {
      return yield* marketplaceError(
        "This agent does not support skill installation.",
        "unavailable",
      );
    }
    return target;
  });

  const relatedInstances = Effect.fn("SkillMarketplace.relatedInstances")(function* (
    target: ResolvedTarget,
    checkout?: SkillCheckout,
  ) {
    const { targets } = yield* getTargets(checkout);
    const providers = yield* registry.getProviders;
    const ids = new Set([
      target.instanceId,
      ...targets
        .filter((entry) => entry.directory === target.directory)
        .map((entry) => entry.instanceId),
    ]);
    for (const provider of providers) {
      const skills = [
        ...provider.skills,
        ...(provider.workspaceSnapshots ?? []).flatMap((snapshot) => snapshot.skills),
      ];
      if (
        skills.some((skill) => {
          const relative = path.relative(target.directory, skill.path);
          return (
            relative !== "" && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== ".."
          );
        })
      ) {
        ids.add(provider.instanceId);
      }
    }
    return [...ids];
  });

  const refresh = Effect.fn("SkillMarketplace.refresh")(
    function* (target: ResolvedTarget, checkout?: SkillCheckout) {
      const instanceIds = yield* relatedInstances(target, checkout);
      yield* registry.invalidateWorkspaceSkillSnapshots({
        instanceIds,
        ...(checkout ? { cwd: target.cwd } : {}),
      });
      yield* registry.refreshWorkspaceSnapshot({
        instanceId: target.instanceId,
        cwd: target.cwd,
        fresh: true,
      });
    },
    Effect.ignoreCause({ log: true }),
  );

  const rememberPreview = Effect.fn("SkillMarketplace.rememberPreview")(function* (
    token: string,
    pending: Omit<PendingPreview, "expiresAt">,
  ) {
    const now = yield* Clock.currentTimeMillis;
    for (const [id, value] of previews) {
      if (value.expiresAt <= now) previews.delete(id);
    }
    if (pending.size > PREVIEW_CACHE_BYTES) {
      return yield* marketplaceError("Select a smaller skill directory to preview.");
    }
    let held = [...previews.values()].reduce((sum, item) => sum + item.size, 0);
    for (const [id, value] of previews) {
      if (previews.size < MAX_PREVIEWS && held + pending.size <= PREVIEW_CACHE_BYTES) break;
      held -= value.size;
      previews.delete(id);
    }
    previews.set(token, { ...pending, expiresAt: now + PREVIEW_TTL_MS });
  });

  const prepare = Effect.fn("SkillMarketplace.prepare")(function* (
    owner: AuthSessionId,
    input: SkillInstallTarget,
    target: ResolvedTarget,
    source: ResolvedSkillSource,
    updateSlug?: string,
  ) {
    const candidates = yield* Effect.try({
      try: () => selectSkillPackages(source.archive, source),
      catch: (cause) => operationFailure("package", cause),
    });
    const installed = yield* readSkillInstallations(target.directory);
    const entries: SkillInstallEntry[] = [];
    const preview: SkillPreview["candidates"][number][] = [];
    const slugs = new Set<string>();
    let size = 0;
    for (const candidate of candidates) {
      const originId =
        source.origin + ":" + (source.kind === "upload" ? candidate.slug : candidate.directory);
      const slug = installed.find((item) => item.originId === originId)?.slug ?? candidate.slug;
      if (slugs.has(slug)) {
        return yield* marketplaceError(
          "This package contains several skills with the same name. Preview a specific directory.",
        );
      }
      if (updateSlug !== undefined && slug !== updateSlug) {
        return yield* marketplaceError(
          "The source no longer matches the installed skill.",
          "conflict",
        );
      }
      slugs.add(slug);
      const directory = path.join(target.directory, slug);
      if (input.checkout) yield* assertCheckoutSkillPath(target.cwd, directory);
      const previous = yield* inspectSkillInstallation(directory);
      const files =
        platform === "win32"
          ? candidate.files.map((file) => ({ ...file, executable: false }))
          : candidate.files;
      const contentHash = hashSkillFiles(files);
      if (
        updateSlug !== undefined &&
        previous?.receipt?.revision === source.revision &&
        previous?.receipt?.contentHash === contentHash
      ) {
        return yield* marketplaceError("This skill is up to date.", "current");
      }
      size += files.reduce((total, file) => total + file.contents.byteLength, 0);
      const update =
        source.update?.kind === "github"
          ? { ...source.update, skillPath: candidate.directory }
          : source.update;
      entries.push({
        receipt: {
          slug,
          name: candidate.name,
          path: path.join(directory, "SKILL.md"),
          source: source.kind,
          originId,
          contentHash,
          ...(source.revision ? { revision: source.revision } : {}),
          ...(update ? { update } : {}),
        },
        files,
        previousFingerprint: previous?.fingerprint ?? null,
      });
      preview.push({
        slug,
        name: candidate.name,
        description: candidate.description,
        markdown: candidate.markdown,
        files: candidate.files.map((file) => file.path).toSorted(),
        replaces: previous !== null,
        modified:
          previous !== null &&
          previous.receipt !== null &&
          previous.receipt.contentHash !== previous.contentHash,
      });
    }
    const token = yield* random.uuidV4();
    yield* rememberPreview(token, { owner, input, entries, size, directory: target.directory });
    return {
      token,
      directory: target.directory,
      affectedInstances: yield* relatedInstances(target, input.checkout),
      candidates: preview,
      ...(source.url ? { sourceUrl: source.url } : {}),
      ...(source.revision ? { revision: source.revision } : {}),
    } satisfies SkillPreview;
  });

  const targets = Effect.fn("SkillMarketplace.targets")(function* (checkout?: SkillCheckout) {
    const result = yield* getTargets(checkout);
    const directories = [...new Set(result.targets.map((entry) => entry.directory))];
    const installed = yield* Effect.forEach(
      directories,
      (directory) =>
        readSkillInstallations(directory).pipe(
          Effect.map((entries) => [directory, entries] as const),
          Effect.orElseSucceed(() => [directory, []] as const),
        ),
      { concurrency: 4 },
    );
    const index = new Map<string, ReadonlyArray<SkillManagedInstallation>>(installed);
    return {
      cwd: result.cwd,
      targets: result.targets.map(({ instanceId, directory }) => ({
        instanceId,
        directory,
        installed: index.get(directory) ?? [],
      })),
    };
  }, provide("targets"));

  const preview = Effect.fn("SkillMarketplace.preview")(
    function* (owner: AuthSessionId, input: SkillPreviewInput) {
      const target = yield* getTarget(input.target);
      let source = input.source;
      let updateSlug: string | undefined;
      if (source.kind === "installed") {
        const slug = source.slug;
        const receipt = (yield* readSkillInstallations(target.directory)).find(
          (item) => item.slug === slug,
        );
        if (!receipt?.update)
          return yield* marketplaceError("This skill has no remote update source.");
        updateSlug = receipt.slug;
        source = receipt.update;
      }
      const resolved = yield* resolveSkillSource(source);
      return yield* prepare(owner, input.target, target, resolved, updateSlug);
    },
    (effect) => packageSlots.withPermit(effect),
    provide("preview"),
  );

  const createUpload = Effect.fn("SkillMarketplace.createUpload")(function* (
    owner: AuthSessionId,
    input: typeof SkillUploadInput.Type,
  ) {
    const target = yield* getTarget(input.target);
    const now = yield* Clock.currentTimeMillis;
    for (const [id, claim] of uploads) {
      if (claim.expiresAt <= now || claim.owner === owner) uploads.delete(id);
    }
    if (uploads.size >= 32) return yield* marketplaceError("Too many active skill uploads.");
    const token = yield* random.uuidV4();
    uploads.set(token, {
      expiresAt: now + UPLOAD_TTL_MS,
      owner,
      input: input.target,
      directory: target.directory,
      size: input.sizeBytes,
    });
    return { relativeUrl: SKILL_PACKAGE_UPLOAD_PATH + "/" + token };
  }, provide("createUpload"));

  const upload = Effect.fn("SkillMarketplace.upload")(
    function* <E>(token: string, body: Stream.Stream<Uint8Array, E>) {
      const claim = uploads.get(token);
      if (!claim || claim.expiresAt <= (yield* Clock.currentTimeMillis)) {
        return yield* marketplaceError("Skill upload expired. Select the file again.", "expired");
      }
      if (!uploads.delete(token)) {
        return yield* marketplaceError("Skill upload expired. Select the file again.", "expired");
      }
      const contents = yield* readSkillBytes(body, claim.size);
      if (contents.byteLength !== claim.size)
        return yield* marketplaceError("Incomplete skill upload.");
      const target = yield* getTarget(claim.input);
      if (claim.directory !== target.directory) {
        return yield* marketplaceError(
          "The installation directory changed. Preview it again.",
          "conflict",
        );
      }
      return yield* prepare(claim.owner, claim.input, target, {
        archive: yield* readSkillArchive(contents),
        kind: "upload",
        origin: "upload",
      });
    },
    (effect) => packageSlots.withPermit(effect).pipe(Effect.timeout("60 seconds")),
    provide("upload"),
  );

  const install = Effect.fn("SkillMarketplace.install")(function* (
    owner: AuthSessionId,
    input: typeof SkillInstallInput.Type,
  ) {
    const target = yield* getTarget(input.target);
    yield* locks.withLock(
      target.directory,
      Effect.gen(function* () {
        const pending = previews.get(input.token);
        if (
          !pending ||
          pending.owner !== owner ||
          pending.expiresAt <= (yield* Clock.currentTimeMillis)
        ) {
          return yield* marketplaceError("Skill preview expired. Open it again.", "expired");
        }
        const current = yield* getTarget(input.target);
        if (
          !sameTarget(input.target, pending.input) ||
          target.directory !== pending.directory ||
          current.directory !== target.directory
        ) {
          return yield* marketplaceError(
            "The installation target changed. Preview it again.",
            "conflict",
          );
        }
        const slugs = new Set(input.slugs);
        const entries = pending.entries.filter((item) => slugs.has(item.receipt.slug));
        if (entries.length !== slugs.size)
          return yield* marketplaceError("Unknown skill selection.");
        if (!input.replace && entries.some((item) => item.previousFingerprint !== null)) {
          return yield* marketplaceError("Confirm replacement of the existing skill.", "conflict");
        }
        if (input.target.checkout) {
          for (const entry of entries) {
            yield* assertCheckoutSkillPath(
              current.cwd,
              path.join(current.directory, entry.receipt.slug),
            );
          }
        }
        yield* writeSkillInstallations(target.directory, entries).pipe(
          Effect.tap(() => Effect.sync(() => previews.delete(input.token))),
          Effect.uninterruptible,
        );
      }),
    );
    yield* refresh(target, input.target.checkout);
  }, provide("install"));

  const uninstall = Effect.fn("SkillMarketplace.uninstall")(function* (
    input: typeof SkillUninstallInput.Type,
  ) {
    const target = yield* getTarget(input.target);
    yield* locks.withLock(
      target.directory,
      Effect.gen(function* () {
        const current = yield* getTarget(input.target);
        if (input.directory !== target.directory || current.directory !== target.directory) {
          return yield* marketplaceError(
            "The installation target changed. Refresh the list.",
            "conflict",
          );
        }
        if (input.target.checkout)
          yield* assertCheckoutSkillPath(current.cwd, path.join(current.directory, input.slug));
        yield* removeSkillInstallation({
          directory: target.directory,
          slug: input.slug,
          contentHash: input.contentHash,
          discardChanges: input.discardChanges,
        });
      }),
    );
    yield* refresh(target, input.target.checkout);
  }, provide("uninstall"));

  return SkillMarketplace.of({
    catalog: Effect.fn("SkillMarketplace.catalog")(
      (input) => searchSkillCatalog(input.market, input.query),
      provide("catalog"),
    ),
    targets,
    preview,
    createUpload,
    upload,
    install,
    uninstall,
  });
});

export const layer = Layer.effect(SkillMarketplace, make);
