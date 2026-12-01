import {
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as NotionMcp from "./NotionMcp.ts";

const threadId = ThreadId.make("notion-chat");
const providerThreadId = ProviderThreadId.make("notion-codex-thread");
const projectId = ProjectId.make("notion-project");
const pageUrl = "https://www.notion.so/Reading-0123456789abcdef0123456789abcdef";
const providerThread = {
  id: providerThreadId,
  providerSessionId: ProviderSessionId.make("notion-provider-session"),
} as OrchestrationV2ProviderThread;

function makeLayer(callTool: ProviderAdapter.ProviderAdapterV2McpApps["callTool"]) {
  const mcpApps: ProviderAdapter.ProviderAdapterV2McpApps = {
    listNotionServers: () =>
      Effect.succeed([
        { server: "notion_work", status: "authorized" },
        { server: "notion_other", status: "authorized" },
      ]),
    listTools: () => Effect.succeed([]),
    readResource: () => Effect.succeed({ contents: [] }),
    callTool,
  };
  return NotionMcp.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                projectId,
                activeProviderThreadId: providerThreadId,
                archivedAt: null,
                deletedAt: null,
              },
              providerThreads: [providerThread],
            } as never),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getShell: (id) =>
            Effect.succeed(
              id === projectId
                ? Option.some({ notionPageUrl: pageUrl + "?pvs=4" } as OrchestrationProjectShell)
                : Option.none(),
            ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          get: () =>
            Effect.succeedSome({ mcpApps } as ProviderAdapter.ProviderAdapterV2SessionRuntime),
        }),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
      ),
    ),
  );
}

describe("Notion MCP project page checks", () => {
  it.effect("reads the linked page only through the selected server", () =>
    Effect.gen(function* () {
      const notion = yield* NotionMcp.NotionMcp;
      const request = { threadId, providerThreadId, server: "notion_work" };
      expect(yield* notion.checkPage(request)).toEqual({ readable: true });
      expect(yield* notion.checkPage({ ...request, server: "notion_other" })).toEqual({
        readable: false,
      });
    }).pipe(
      Effect.provide(
        makeLayer(({ providerThread: actualThread, server, tool, arguments: args }) =>
          Effect.sync(() => {
            expect(actualThread.id).toBe(providerThreadId);
            expect(tool).toBe("notion-fetch");
            expect(args).toEqual({ id: pageUrl });
            return { content: [{ type: "text" }], isError: server === "notion_other" };
          }),
        ),
      ),
    ),
  );

  it.effect("rejects an unknown server and a stale provider thread", () =>
    Effect.gen(function* () {
      const notion = yield* NotionMcp.NotionMcp;
      const wrongServer = yield* notion
        .checkPage({ threadId, providerThreadId, server: "unrelated" })
        .pipe(Effect.flip);
      expect(wrongServer.reason).toBe("server-unavailable");
      const staleThread = yield* notion
        .checkPage({
          threadId,
          providerThreadId: ProviderThreadId.make("inactive"),
          server: "notion_work",
        })
        .pipe(Effect.flip);
      expect(staleThread.reason).toBe("thread-unavailable");
    }).pipe(Effect.provide(makeLayer(() => Effect.die("Unexpected MCP tool call")))),
  );
});
