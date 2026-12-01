import {
  parseNotionProjectPageLink,
  ProviderNotionMcpError,
  type ProviderMcpSignInStartInput,
  type ProviderNotionMcpListInput,
  type ProviderNotionMcpServer,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

export class NotionMcp extends Context.Service<
  NotionMcp,
  {
    readonly list: (
      input: ProviderNotionMcpListInput,
    ) => Effect.Effect<ReadonlyArray<ProviderNotionMcpServer>, ProviderNotionMcpError>;
    readonly checkPage: (
      input: ProviderMcpSignInStartInput,
    ) => Effect.Effect<{ readonly readable: boolean }, ProviderNotionMcpError>;
  }
>()("t3/mcpApps/NotionMcp") {}

const isNotionMcpError = Schema.is(ProviderNotionMcpError);
const toNotionMcpError = (error: unknown) =>
  isNotionMcpError(error) ? error : new ProviderNotionMcpError({ reason: "request-failed" });

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const projects = yield* ProjectService.ProjectService;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;

  const resolveThread = Effect.fn("NotionMcp.resolveThread")(function* (
    input: Pick<ProviderMcpSignInStartInput, "threadId" | "providerThreadId">,
  ) {
    const { thread, providerThreads } = yield* threads.getThreadRecords(input.threadId, [
      "providerThreads",
    ]);
    const providerThread = providerThreads.find(
      (candidate) =>
        candidate.id === thread.activeProviderThreadId && candidate.id === input.providerThreadId,
    );
    if (
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      providerThread?.providerSessionId == null
    ) {
      return yield* new ProviderNotionMcpError({ reason: "thread-unavailable" });
    }
    const runtime = Option.getOrUndefined(yield* sessions.get(providerThread.providerSessionId));
    if (runtime === undefined) {
      return yield* new ProviderNotionMcpError({ reason: "thread-unavailable" });
    }
    const { mcpApps } = runtime;
    if (mcpApps?.listNotionServers === undefined) {
      return yield* new ProviderNotionMcpError({ reason: "unsupported" });
    }
    return {
      projectId: thread.projectId,
      providerThread,
      listServers: mcpApps.listNotionServers,
      callTool: mcpApps.callTool,
    };
  });

  const list = Effect.fn("NotionMcp.list")(
    function* (input: ProviderNotionMcpListInput) {
      if ("instanceId" in input) {
        const instance = yield* instances.getInstance(input.instanceId);
        if (instance === undefined || !instance.enabled) {
          return yield* new ProviderNotionMcpError({ reason: "instance-unavailable" });
        }
        if (instance.listNotionMcpServers === undefined) {
          return yield* new ProviderNotionMcpError({ reason: "unsupported" });
        }
        return yield* instance.listNotionMcpServers();
      }
      const { providerThread, listServers } = yield* resolveThread(input);
      return yield* listServers({ providerThread });
    },
    Effect.timeout("20 seconds"),
    Effect.mapError(toNotionMcpError),
  );

  const checkPage = Effect.fn("NotionMcp.checkPage")(
    function* (input: ProviderMcpSignInStartInput) {
      const { projectId, providerThread, listServers, callTool } = yield* resolveThread(input);
      const project = Option.getOrUndefined(yield* projects.getShell(projectId));
      const page =
        project?.notionPageUrl === undefined
          ? null
          : parseNotionProjectPageLink(project.notionPageUrl);
      if (page === null) {
        return yield* new ProviderNotionMcpError({ reason: "page-unavailable" });
      }
      const servers = yield* listServers({ providerThread, server: input.server });
      const selectedServer = servers.find(({ server }) => server === input.server);
      if (selectedServer?.status !== "authorized") {
        return yield* new ProviderNotionMcpError({ reason: "server-unavailable" });
      }
      const result = yield* callTool({
        providerThread,
        server: selectedServer.server,
        tool: "notion-fetch",
        arguments: { id: page.url },
      });
      return { readable: result.isError !== true && result.content.length > 0 };
    },
    Effect.timeout("25 seconds"),
    Effect.mapError(toNotionMcpError),
  );

  return NotionMcp.of({ list, checkPage });
});

export const layer = Layer.effect(NotionMcp, make);
