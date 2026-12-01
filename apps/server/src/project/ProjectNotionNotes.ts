import {
  type AuthSessionId,
  parseNotionProjectPageLink,
  type ProjectNotionChildrenInput,
  type ProjectNotionChildrenResult,
  ProjectNotionNoteError,
  type ProjectNotionPage,
  type ProjectPrepareNotionInput,
  type ProjectSaveNotionNoteInput,
  type ProjectSaveNotionNoteResult,
} from "@t3tools/contracts";
import type { ProviderNotionMcpConnection } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as PayloadSigner from "../auth/PayloadSigner.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { noteQuoteMarkdown } from "../workspace/stairNoteMarkdown.ts";
import { resolveNoteProject } from "./ProjectNotes.ts";

type ChildrenInput = typeof ProjectNotionChildrenInput.Type;
type RootInput = typeof ProjectPrepareNotionInput.Type;
type SaveInput = typeof ProjectSaveNotionNoteInput.Type;
type BrowseProof = NonNullable<ChildrenInput["browseProof"]>;

const browseLifetimeMs = Duration.toMillis(Duration.minutes(5));

function browsePayload(
  sessionId: AuthSessionId,
  input: RootInput,
  path: ReadonlyArray<string>,
  proof: Omit<BrowseProof, "signature">,
) {
  return JSON.stringify([
    sessionId,
    input.projectId,
    input.rootPageId,
    path,
    proof.instanceId,
    proof.connectionId,
    proof.expiresAt,
  ]);
}

const failure = (reason: ProjectNotionNoteError["reason"]) =>
  new ProjectNotionNoteError({ reason });

const fetchResult = Schema.decodeUnknownOption(
  Schema.Struct({
    metadata: Schema.Struct({ type: Schema.Literal("page") }),
    url: Schema.String,
    title: Schema.String,
    text: Schema.String,
  }),
);
const createdResult = Schema.decodeUnknownOption(
  Schema.Struct({ pages: Schema.Array(Schema.Struct({ url: Schema.String })) }),
);

function toolData(result: {
  readonly content: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
}) {
  if (result.structuredContent != null) return result.structuredContent;
  for (const block of result.content) {
    if (typeof block !== "object" || block === null || !("text" in block)) continue;
    if (typeof block.text !== "string") continue;
    try {
      return JSON.parse(block.text) as unknown;
    } catch {
      // Some tool responses include a text preamble before the JSON payload.
    }
  }
}

function pageTitle(title: string) {
  return title.trim().slice(0, 200) || "Untitled";
}

/** Notion's fetch serialization marks real child-page blocks with <page>, and mentions separately. */
export function notionChildPages(markdown: string): ReadonlyArray<ProjectNotionPage> {
  const first = markdown.indexOf("\n<content>\n");
  const last = markdown.lastIndexOf("\n</content>");
  if (first < 0 || last <= first) return [];
  const pages = new Map<string, ProjectNotionPage>();
  const lines = markdown.slice(first + "\n<content>\n".length, last).split("\n");
  let codeFence: string | undefined;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    const fence = /^(`{3,}|~{3,})(.*)$/u.exec(line);
    if (codeFence) {
      if (fence && fence[1]!.startsWith(codeFence) && fence[2] === "") codeFence = undefined;
      continue;
    }
    if (fence) {
      codeFence = fence[1];
      continue;
    }
    const child = /^<page url="([^"]+)"(?: color="[^"]*")?>(?:(.*?)<\/page>)?$/u.exec(line);
    if (!child) continue;
    const title =
      child[2] ?? (lines[index + 2]?.trim() === "</page>" ? lines[index + 1] : undefined);
    if (title === undefined) continue;
    const page = parseNotionProjectPageLink(child[1]!);
    if (page) pages.set(page.pageId, { id: page.pageId, url: page.url, title: pageTitle(title) });
  }
  return [...pages.values()];
}

const fetchPage = Effect.fn("ProjectNotionNotes.fetch")(function* (
  connection: ProviderNotionMcpConnection,
  expectedId: string,
  idOrUrl = expectedId,
) {
  const result = yield* connection
    .call("notion-fetch", { id: idOrUrl })
    .pipe(Effect.mapError(() => failure("connection")));
  if (result.isError) return yield* failure("outside-project");
  const data = Option.getOrUndefined(fetchResult(toolData(result)));
  const link = data && parseNotionProjectPageLink(data.url);
  if (!data || link?.pageId !== expectedId) return yield* failure("outside-project");
  return {
    page: { id: expectedId, title: pageTitle(data.title), url: link.url },
    children: notionChildPages(data.text),
  };
});

export class ProjectNotionNotes extends Context.Service<
  ProjectNotionNotes,
  {
    readonly prepare: (input: RootInput) => Effect.Effect<void, ProjectNotionNoteError>;
    readonly children: (
      input: ChildrenInput,
      sessionId: AuthSessionId,
    ) => Effect.Effect<ProjectNotionChildrenResult, ProjectNotionNoteError>;
    readonly save: (
      input: SaveInput,
    ) => Effect.Effect<typeof ProjectSaveNotionNoteResult.Type, ProjectNotionNoteError>;
  }
>()("t3/project/ProjectNotionNotes") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof resolveNoteProject>>>();
  const random = yield* SecureRandom.SecureRandom;
  const signer = yield* PayloadSigner.fromSecret(yield* random.randomBytes(32));

  const boundRoot = Effect.fn("ProjectNotionNotes.boundRoot")(function* (input: RootInput) {
    const project = yield* projects.get(input.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.mapError(() => failure("unavailable")),
    );
    const root = project?.notionPageUrl && parseNotionProjectPageLink(project.notionPageUrl);
    if (!project || project.archivedAt != null || !root || root.pageId !== input.rootPageId) {
      return yield* failure("unavailable");
    }
    return { root, project };
  });

  const projectProviders = Effect.fn("ProjectNotionNotes.projectProviders")(function* (
    input: RootInput,
  ) {
    const { root, project } = yield* boundRoot(input);
    const overrides = yield* settings.getSettings.pipe(
      Effect.map((value) => value.projectSettingsOverrides[input.projectId]),
      Effect.mapError(() => failure("unavailable")),
    );
    const preferred = (overrides?.defaultModelSelection ?? project.defaultModelSelection)
      ?.instanceId;
    const providers = yield* instances.listInstances;
    const candidates = providers.filter((instance) => instance.enabled && instance.openNotionMcp);
    const first = candidates.find((instance) => instance.instanceId === preferred);
    if (first) {
      candidates.splice(candidates.indexOf(first), 1);
      candidates.unshift(first);
    }
    return { root, candidates };
  });

  const prepare = Effect.fn("ProjectNotionNotes.prepare")(function* (input: RootInput) {
    const { candidates } = yield* projectProviders(input);
    for (const instance of candidates) {
      if (!instance.openNotionMcp) continue;
      const connection = yield* instance.openNotionMcp().pipe(Effect.orElseSucceed(() => null));
      if (connection) return;
    }
    return yield* failure("connection");
  }, Effect.scoped);

  const readRoot = Effect.fn("ProjectNotionNotes.readRoot")(function* (input: RootInput) {
    const { root, candidates } = yield* projectProviders(input);
    let rootFailure: ProjectNotionNoteError | undefined;
    for (const instance of candidates) {
      if (!instance.openNotionMcp) continue;
      const connection = yield* instance.openNotionMcp().pipe(Effect.orElseSucceed(() => null));
      if (!connection) continue;
      const result = yield* fetchPage(connection, root.pageId, root.url).pipe(Effect.result);
      if (result._tag === "Success") {
        return { connection, current: result.success, instanceId: instance.instanceId };
      }
      rootFailure ??= result.failure;
    }
    return yield* rootFailure ?? failure("connection");
  });

  const readBranch = Effect.fn("ProjectNotionNotes.readBranch")(function* (
    input: ChildrenInput,
    sessionId: AuthSessionId,
    now: number,
  ) {
    const id = input.path.at(-1);
    const proof = input.browseProof;
    yield* boundRoot(input);
    if (
      id === undefined ||
      id === input.rootPageId ||
      !proof ||
      proof.expiresAt <= now ||
      !(yield* signer.verify(browsePayload(sessionId, input, input.path, proof), proof.signature))
    ) {
      return yield* failure("browse-expired");
    }
    const instance = yield* instances.getInstance(proof.instanceId);
    if (!instance?.enabled || !instance.openNotionMcp) {
      return yield* failure("browse-expired");
    }
    const connection = yield* instance
      .openNotionMcp()
      .pipe(Effect.mapError(() => failure("connection")));
    if (connection?.id !== proof.connectionId) return yield* failure("browse-expired");
    const current = yield* fetchPage(connection, id);
    return { connection, current, instanceId: instance.instanceId, expiresAt: proof.expiresAt };
  });

  const children = Effect.fn("ProjectNotionNotes.children")(function* (
    input: ChildrenInput,
    sessionId: AuthSessionId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const { connection, current, instanceId, expiresAt } =
      input.path.length === 0
        ? { ...(yield* readRoot(input)), expiresAt: now + browseLifetimeMs }
        : yield* readBranch(input, sessionId, now);
    const claims = {
      instanceId,
      connectionId: connection.id,
      expiresAt,
    };
    return {
      page: current.page,
      children: yield* Effect.forEach(current.children, (child) =>
        signer
          .sign(browsePayload(sessionId, input, [...input.path, child.id], claims))
          .pipe(Effect.map((signature) => ({ ...child, browseProof: { ...claims, signature } }))),
      ),
    };
  }, Effect.scoped);

  const save = Effect.fn("ProjectNotionNotes.save")(function* (input: SaveInput) {
    const { newTitle } = input;
    if (input.path.length === 0 && newTitle === undefined) {
      return yield* failure("outside-project");
    }
    yield* resolveNoteProject(input).pipe(
      Effect.provideContext(context),
      Effect.mapError(() => failure("unavailable")),
    );
    const { connection, current: root } = yield* readRoot(input);
    let current = root;
    for (const id of input.path) {
      const child: ProjectNotionPage | undefined = current.children.find(
        (entry) => entry.id === id,
      );
      if (!child || id === input.rootPageId) return yield* failure("outside-project");
      current = yield* fetchPage(connection, id, child.url);
    }
    yield* boundRoot(input);
    const { page } = current;
    const content = noteQuoteMarkdown(input.quote);
    const write =
      newTitle === undefined
        ? connection.call("notion-update-page", {
            page_id: page.id,
            command: "insert_content",
            position: { type: "end" },
            content,
          })
        : connection.call("notion-create-pages", {
            parent: { page_id: page.id },
            pages: [{ properties: { title: newTitle }, content }],
          });
    // Notion can apply a write before the tool reports a failure.
    const writeUnconfirmed = () => failure("write-unconfirmed");
    const result = yield* write.pipe(Effect.mapError(writeUnconfirmed));
    if (result.isError) return yield* writeUnconfirmed();

    let saved = page;
    if (newTitle !== undefined) {
      const url = Option.getOrUndefined(createdResult(toolData(result)))?.pages[0]?.url;
      const created = url && parseNotionProjectPageLink(url);
      if (!created) return yield* writeUnconfirmed();
      const confirmed = yield* fetchPage(connection, created.pageId, created.url).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      saved = confirmed?.page ?? { id: created.pageId, url: created.url, title: newTitle };
    }

    const defaultSaved = input.makeDefault
      ? yield* settings
          .updateSettings({
            setProjectNotionNoteDefault: {
              projectId: input.projectId,
              note: {
                rootPageId: input.rootPageId,
                path: newTitle === undefined ? input.path : [...input.path, saved.id],
                title: saved.title,
              },
            },
          })
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
      : false;
    return { page: saved, defaultSaved };
  }, Effect.scoped);
  return ProjectNotionNotes.of({ prepare, children, save });
});

export const layer = Layer.effect(ProjectNotionNotes, make);
