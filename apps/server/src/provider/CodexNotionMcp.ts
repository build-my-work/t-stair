import { NOTION_MCP_URL, type ProviderNotionMcpServer } from "@t3tools/contracts";
import type { ProviderNotionMcpConnection } from "@t3tools/provider-core/server/driver";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import type { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import type * as CodexClient from "effect-codex-app-server/client";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as RcMap from "effect/RcMap";
import * as Ref from "effect/Ref";

const notionOrigin = new URL(NOTION_MCP_URL).origin;

export const listCodexNotionMcp = Effect.fn("listCodexNotionMcp")(function* (
  client: CodexClient.CodexAppServerClient["Service"],
  filter: { readonly threadId?: string; readonly serverName?: string },
  gatewayUpstream?: McpProviderSessionConfig["gatewayUpstream"],
) {
  const servers: ProviderNotionMcpServer[] = [];
  let cursor: string | null | undefined;

  do {
    const response = yield* client.request("mcpServerStatus/list", {
      ...filter,
      ...(cursor ? { cursor } : {}),
      detail: "toolsAndAuthOnly",
    });
    for (const entry of response.data) {
      if (entry.httpOrigin !== notionOrigin) {
        if (!entry.httpOrigin || !gatewayUpstream) continue;
        const upstream = yield* gatewayUpstream(entry.name, entry.httpOrigin);
        if (upstream?.origin !== notionOrigin) continue;
        // The relay owns the Notion grant. Codex only sees T3's local bearer.
        const status = upstream.signInRequired
          ? "sign-in-required"
          : entry.runtimeStatus === "connected"
            ? "authorized"
            : "unavailable";
        servers.push({ server: entry.name, status });
        continue;
      }
      const status =
        entry.runtimeStatus === "authenticationRequired" || entry.authStatus === "notLoggedIn"
          ? "sign-in-required"
          : entry.authStatus === "oAuth" || entry.authStatus === "bearerToken"
            ? "authorized"
            : "unavailable";
      servers.push({ server: entry.name, status });
    }
    cursor = response.nextCursor;
  } while (cursor);

  return servers;
});

const readCodexMcpServers = Effect.fn("readCodexMcpServers")(function* (
  client: CodexClient.CodexAppServerClient["Service"],
) {
  const { config } = yield* client.request("config/read", { includeLayers: false });
  const mcpServers = config.mcp_servers;
  return mcpServers !== null && typeof mcpServers === "object" ? Object.entries(mcpServers) : [];
});

const listConfiguredCodexNotionMcp = Effect.fn("listConfiguredCodexNotionMcp")(function* (
  client: CodexClient.CodexAppServerClient["Service"],
  configured?: ReadonlyArray<readonly [string, unknown]>,
) {
  // Target discovery to the official server. An unfiltered probe can start unrelated MCP servers.
  const entries = configured ?? (yield* readCodexMcpServers(client));
  const names = entries.flatMap(([name, server]) => {
    if (server === null || typeof server !== "object" || Reflect.get(server, "enabled") === false) {
      return [];
    }
    const url: unknown = Reflect.get(server, "url");
    return typeof url === "string" && URL.parse(url)?.origin === notionOrigin ? [name] : [];
  });
  const results = yield* Effect.forEach(names, (serverName) =>
    listCodexNotionMcp(client, { serverName }),
  );
  return results.flat();
});

export const makeCodexNotionMcp = Effect.fn("makeCodexNotionMcp")(function* <E, R>(
  openClient: Effect.Effect<CodexClient.CodexAppServerClient["Service"], E, R>,
  mapError: (cause: unknown) => ProviderDriverError,
) {
  const random = yield* SecureRandom.SecureRandom;
  const generation = yield* Ref.make(0);
  const transports = yield* RcMap.make({
    lookup: Effect.fn("CodexNotionMcp.createTransport")(function* (_key: number) {
      const client = yield* openClient;
      const activeServer = yield* Ref.make<string | null>(null);
      const authorize = yield* Effect.cached(
        Effect.gen(function* () {
          const configured = yield* readCodexMcpServers(client);
          const selected = (yield* listConfiguredCodexNotionMcp(client, configured)).find(
            (server) => server.status === "authorized",
          );
          if (selected === undefined) return null;
          // The tool-only thread does not start an agent turn.
          const { thread } = yield* client.request("thread/start", {
            cwd: process.cwd(),
            ephemeral: true,
            sandbox: "read-only",
            approvalPolicy: "never",
            config: Object.fromEntries(
              configured
                .filter(([name]) => name !== selected.server)
                .map(([name]) => [`mcp_servers.${name}.enabled`, false]),
            ),
          });
          yield* Ref.set(activeServer, selected.server);
          return { id: yield* random.uuidV4(), threadId: thread.id, server: selected.server };
        }),
      );
      return { client, authorize, activeServer };
    }),
    idleTimeToLive: Duration.infinity,
  });

  const invalidate = (key: number) =>
    // A late failure from a retired connection must not close its replacement.
    Ref.update(generation, (current) => (current === key ? current + 1 : current)).pipe(
      Effect.andThen(RcMap.invalidate(transports, key)),
    );

  const list = Effect.fn("CodexNotionMcp.list")(function* () {
    const key = yield* Ref.get(generation);
    return yield* Effect.gen(function* () {
      const { client, activeServer } = yield* RcMap.get(transports, key);
      const servers = yield* listConfiguredCodexNotionMcp(client);
      const active = yield* Ref.get(activeServer);
      if (
        active !== null &&
        !servers.some((s) => s.server === active && s.status === "authorized")
      ) {
        yield* invalidate(key);
      }
      return servers;
    }).pipe(
      Effect.timeout("15 seconds"),
      Effect.tapError(() => invalidate(key)),
      Effect.mapError(mapError),
    );
  }, Effect.scoped);

  const open = Effect.fn("CodexNotionMcp.open")(function* () {
    const key = yield* Ref.get(generation);
    return yield* Effect.gen(function* () {
      const { client, authorize } = yield* RcMap.get(transports, key);
      const connection = yield* authorize;
      if (connection === null) {
        yield* invalidate(key);
        return null;
      }
      return {
        id: connection.id,
        call: (tool, args) =>
          client
            .request("mcpServer/tool/call", {
              threadId: connection.threadId,
              server: connection.server,
              tool,
              arguments: args,
            })
            .pipe(
              Effect.timeout("15 seconds"),
              Effect.tapError(() => invalidate(key)),
              Effect.map((result) => ({ ...result, isError: result.isError === true })),
              Effect.mapError(mapError),
            ),
      } satisfies ProviderNotionMcpConnection;
    }).pipe(
      Effect.timeout("20 seconds"),
      Effect.tapError(() => invalidate(key)),
      Effect.mapError(mapError),
    );
  });

  return { list, open, invalidate: Effect.flatMap(Ref.get(generation), invalidate) };
});
