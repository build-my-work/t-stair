import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ProjectNotionNotes, layer, notionChildPages } from "./ProjectNotionNotes.ts";

const child = "https://app.notion.com/p/11111111111111111111111111111111";
const anotherChild = "https://app.notion.com/p/22222222222222222222222222222222";
const outside = "https://app.notion.com/p/33333333333333333333333333333333";
const childPageId = "11111111111111111111111111111111";
const rootPageId = "44444444444444444444444444444444";
const notionPageUrl = `https://www.notion.so/${rootPageId}`;
const projectId = ProjectId.make("notion-project");
const instanceId = ProviderInstanceId.make("codex");
const driverKind = ProviderDriverKind.make("codex");
const environmentId = EnvironmentId.make("test");

function fixture(openNotionMcp: NonNullable<ProviderInstance["openNotionMcp"]>) {
  const provider: ProviderInstance = {
    instanceId,
    driverKind,
    enabled: true,
    displayName: undefined,
    continuationIdentity: { driverKind, continuationKey: instanceId },
    get snapshot(): never {
      throw new Error("Project notes must not read the provider snapshot.");
    },
    get textGeneration(): never {
      throw new Error("Project notes must not generate text.");
    },
    get orchestrationAdapter(): never {
      throw new Error("Project notes must not start an agent turn.");
    },
    openNotionMcp,
  };
  return layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              notionPageUrl,
              title: "Example",
              hasCustomTitle: false,
              workspaceRoot: "/example",
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            }),
        }),
        Layer.mock(ProjectionStoreV2)({ findThread: () => Effect.succeed(null) }),
        Layer.succeed(ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        Layer.mock(ProviderInstanceRegistry)({
          listInstances: Effect.succeed([provider]),
          getInstance: (id) => Effect.succeed(id === instanceId ? provider : undefined),
        }),
        Layer.mock(ServerSettingsService)({ getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS) }),
      ),
    ),
    Layer.provide(NodeCrypto.layer),
  );
}

it("only treats child-page blocks in the fetched content as membership", () => {
  const markdown = [
    `<page url="${outside}">`,
    "<ancestor-path>",
    `<page url="${outside}">Ancestor</page>`,
    "</ancestor-path>",
    "<content>",
    `<mention-page url="${outside}">Mentioned page</mention-page>`,
    "```markdown",
    `<page url="${outside}">Copied code</page>`,
    "```",
    `&lt;page url="${outside}"&gt;Literal text&lt;/page&gt;`,
    `<page url="${child}" color="gray">Reading branch</page>`,
    `<page url="${anotherChild}">`,
    "Existing notes",
    "</page>",
    "</content>",
    "</page>",
  ].join("\n");
  expect(notionChildPages(markdown)).toEqual([
    { id: "11111111111111111111111111111111", title: "Reading branch", url: child },
    { id: "22222222222222222222222222222222", title: "Existing notes", url: anotherChild },
  ]);
});

it.effect("reads only proven child pages and rechecks their membership before writing", () => {
  const fetched: string[] = [];
  let listed = true;
  let connectionId = "00000000-0000-4000-8000-000000000001";
  return Effect.gen(function* () {
    const notes = yield* ProjectNotionNotes;
    const sessionId = AuthSessionId.make("notion-browser");
    yield* notes.prepare({ projectId, rootPageId });
    expect(fetched).toEqual([]);
    const root = yield* notes.children({ projectId, rootPageId, path: [] }, sessionId);
    const branch = {
      projectId,
      rootPageId,
      path: [childPageId],
      browseProof: root.children[0]!.browseProof,
    };
    yield* notes.children(branch, sessionId);
    yield* notes.children(branch, sessionId);
    expect(fetched).toEqual([notionPageUrl, child, child]);

    const wrongSession = yield* notes
      .children(branch, AuthSessionId.make("other-browser"))
      .pipe(Effect.flip);
    const differentPage = yield* notes
      .children({ ...branch, path: ["22222222222222222222222222222222"] }, sessionId)
      .pipe(Effect.flip);
    connectionId = "00000000-0000-4000-8000-000000000002";
    const retired = yield* notes.children(branch, sessionId).pipe(Effect.flip);
    expect([wrongSession.reason, differentPage.reason, retired.reason]).toEqual([
      "browse-expired",
      "browse-expired",
      "browse-expired",
    ]);
    expect(fetched).toEqual([notionPageUrl, child, child]);

    connectionId = branch.browseProof.connectionId;
    listed = false;
    const moved = yield* notes
      .save({
        projectId,
        rootPageId,
        path: [childPageId],
        quote: {
          environmentId,
          projectId,
          threadId: ThreadId.make("test-thread"),
          text: "Reading selection",
          source: { kind: "web", title: "Reading", url: "https://example.com/reading" },
        },
        makeDefault: false,
      })
      .pipe(Effect.flip);
    expect(moved.reason).toBe("outside-project");
    expect(fetched).toEqual([notionPageUrl, child, child, notionPageUrl]);

    yield* TestClock.adjust("5 minutes");
    const expired = yield* notes.children(branch, sessionId).pipe(Effect.flip);
    expect(expired.reason).toBe("browse-expired");
    expect(fetched).toEqual([notionPageUrl, child, child, notionPageUrl]);
  }).pipe(
    Effect.provide(
      fixture(() =>
        Effect.succeed({
          id: connectionId,
          call: (tool, args) =>
            Effect.sync(() => {
              if (tool !== "notion-fetch") throw new Error("A moved page must not receive writes.");
              const id = args !== null && typeof args === "object" && "id" in args ? args.id : null;
              const url = id === childPageId || id === child ? child : notionPageUrl;
              fetched.push(url);
              return {
                content: [],
                structuredContent: {
                  metadata: { type: "page" },
                  url,
                  title: "Notes",
                  text: `\n<content>\n${listed && url === notionPageUrl ? `<page url="${child}">Notes</page>\n` : ""}</content>`,
                },
              };
            }),
        }),
      ),
    ),
  );
});

it.effect.each(["notion-create-pages", "notion-update-page"] as const)(
  "reports an unconfirmed %s without repeating the write or changing the default",
  (writeTool) =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const notesLayer = fixture(() =>
        Effect.succeed({
          id: "00000000-0000-4000-8000-000000000001",
          call: (tool, args) => {
            if (tool === "notion-fetch") {
              const url =
                args !== null && typeof args === "object" && "id" in args && args.id === child
                  ? child
                  : notionPageUrl;
              return Effect.succeed({
                content: [],
                structuredContent: {
                  metadata: { type: "page" },
                  url,
                  title: "Notes",
                  text: `\n<content>\n<page url="${child}">Notes</page>\n</content>`,
                },
              });
            }
            writes.push(tool);
            return tool === "notion-create-pages"
              ? Effect.succeed({ content: [], isError: true })
              : Effect.fail(
                  new ProviderDriverError({
                    driver: driverKind,
                    instanceId,
                    detail: "Timed out waiting for Notion",
                  }),
                );
          },
        }),
      );
      const result = yield* Effect.gen(function* () {
        const notes = yield* ProjectNotionNotes;
        return yield* notes
          .save({
            projectId,
            rootPageId,
            ...(writeTool === "notion-create-pages"
              ? { path: [], newTitle: "New note" }
              : { path: ["11111111111111111111111111111111"] }),
            quote: {
              environmentId,
              projectId,
              threadId: ThreadId.make("test-thread"),
              text: "Reading selection",
              source: { kind: "web", title: "Reading", url: "https://example.com/reading" },
            },
            makeDefault: true,
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(notesLayer));
      expect(writes).toEqual([writeTool]);
      expect(result).toMatchObject({ reason: "write-unconfirmed" });
    }),
);
