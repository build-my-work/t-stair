import { expect, it } from "@effect/vitest";
import {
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
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ProjectNotionNotes, layer, notionChildPages } from "./ProjectNotionNotes.ts";

const child = "https://app.notion.com/p/11111111111111111111111111111111";
const anotherChild = "https://app.notion.com/p/22222222222222222222222222222222";
const outside = "https://app.notion.com/p/33333333333333333333333333333333";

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

it.effect.each(["notion-create-pages", "notion-update-page"] as const)(
  "reports an unconfirmed %s without repeating the write or changing the default",
  (writeTool) =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("test");
      const projectId = ProjectId.make("notion-project");
      const rootPageId = "44444444444444444444444444444444";
      const notionPageUrl = `https://www.notion.so/${rootPageId}`;
      const instanceId = ProviderInstanceId.make("codex");
      const driverKind = ProviderDriverKind.make("codex");
      const timestamp = "2026-01-01T00:00:00.000Z";
      const writes: string[] = [];
      const provider: ProviderInstance = {
        instanceId,
        driverKind,
        enabled: true,
        displayName: undefined,
        continuationIdentity: { driverKind, continuationKey: instanceId },
        get snapshot(): never {
          throw new Error("Saving notes must not read the provider snapshot.");
        },
        get textGeneration(): never {
          throw new Error("Saving notes must not generate text.");
        },
        get orchestrationAdapter(): never {
          throw new Error("Saving notes must not start an agent turn.");
        },
        openNotionMcp: () =>
          Effect.succeed({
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
      };
      const fixture = Layer.mergeAll(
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
              createdAt: timestamp,
              updatedAt: timestamp,
              deletedAt: null,
            }),
        }),
        Layer.mock(ProjectionStoreV2)({ findThread: () => Effect.succeed(null) }),
        Layer.succeed(ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        Layer.mock(ProviderInstanceRegistry)({ listInstances: Effect.succeed([provider]) }),
        Layer.mock(ServerSettingsService)({ getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS) }),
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
      }).pipe(Effect.provide(layer.pipe(Layer.provide(fixture))));
      expect(writes).toEqual([writeTool]);
      expect(result).toMatchObject({ reason: "write-unconfirmed" });
    }),
);
