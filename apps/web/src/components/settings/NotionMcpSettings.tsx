import {
  NOTION_MCP_URL,
  type EnvironmentId,
  type ProviderInstanceId,
  type ProviderNotionMcpServer,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { formatEnvironmentQueryError } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { NotionMcpStatus } from "../NotionMcpStatus";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const notionArgument = `-c 'mcp_servers.notion.url="${NOTION_MCP_URL}"'`;

export function NotionMcpSettings({
  environmentId,
  instanceId,
  enabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
}) {
  const gt = useGT();
  const command = threadEnvironment.listNotionMcpServers;
  const allowed = useAtomValue(command.permissionAtom(environmentId));
  const listServers = useAtomCommand(command, { reportFailure: false });
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [servers, setServers] = useState<ReadonlyArray<ProviderNotionMcpServer> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  if (!allowed || !enabled) return null;

  const check = async () => {
    setLoading(true);
    setError(null);
    setServers(null);
    const result = await listServers({ environmentId, input: { instanceId } });
    setLoading(false);
    if (result._tag === "Success") {
      setServers(result.value);
    } else {
      setError(formatEnvironmentQueryError(result.cause));
    }
  };

  return (
    <SettingsSection title={gt("Notion MCP")}>
      <SettingsRow
        title={gt("Connection status")}
        description={gt(
          "Open a Notion project chat using this Codex instance to sign in and check page access.",
        )}
        control={
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void check()}>
            {loading ? gt("Checking…") : gt("Check connection")}
          </Button>
        }
      >
        {error !== null ? (
          <p role="alert" className="text-sm text-destructive-foreground">
            {error}
          </p>
        ) : null}
        {servers?.length === 0 ? (
          <div className="grid gap-2 text-sm text-muted-foreground">
            <p>
              <T>No official Notion MCP server is configured for this instance.</T>
            </p>
            <p>
              <T>Add this to Launch arguments in a manually configured Codex instance.</T>
            </p>
            <div className="flex min-w-0 items-center gap-2">
              <code className="min-w-0 break-all">{notionArgument}</code>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt("Copy launch argument")}
                onClick={() => copyToClipboard(notionArgument)}
              >
                {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
              </Button>
            </div>
          </div>
        ) : null}
        {servers && servers.length > 0 ? (
          <ul aria-live="polite" className="grid gap-1">
            {servers.map(({ server, status }) => (
              <li key={server} className="flex flex-wrap items-center justify-between gap-2">
                <code className="text-sm break-all">{server}</code>
                <NotionMcpStatus status={status} />
              </li>
            ))}
          </ul>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
