import { NOTION_MCP_URL, type ProviderNotionMcpServer } from "@t3tools/contracts";
import type * as CodexClient from "effect-codex-app-server/client";
import * as Effect from "effect/Effect";

const notionOrigin = new URL(NOTION_MCP_URL).origin;

export const listCodexNotionMcp = Effect.fn("listCodexNotionMcp")(function* (
  client: CodexClient.CodexAppServerClient["Service"],
  filter: { readonly threadId?: string; readonly serverName?: string },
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
      if (entry.httpOrigin !== notionOrigin) continue;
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

export const readCodexMcpServers = Effect.fn("readCodexMcpServers")(function* (
  client: CodexClient.CodexAppServerClient["Service"],
) {
  const { config } = yield* client.request("config/read", { includeLayers: false });
  const mcpServers = config.mcp_servers;
  return mcpServers !== null && typeof mcpServers === "object" ? Object.entries(mcpServers) : [];
});

export const listConfiguredCodexNotionMcp = Effect.fn("listConfiguredCodexNotionMcp")(function* (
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
