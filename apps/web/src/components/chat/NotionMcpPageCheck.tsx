import type {
  EnvironmentId,
  ProviderNotionMcpServer,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, Var } from "gt-react";
import { FileCheckIcon } from "lucide-react";
import { useState } from "react";
import { formatEnvironmentQueryError } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { NotionMcpStatus } from "../NotionMcpStatus";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { McpSignInAction } from "./McpSignInAction";

export function NotionMcpPageCheck({
  environmentId,
  threadId,
  providerThreadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId | null;
}) {
  const gt = useGT();
  const allowed = useAtomValue(threadEnvironment.checkNotionMcpPage.permissionAtom(environmentId));
  const listServers = useAtomCommand(threadEnvironment.listNotionMcpServers, {
    reportFailure: false,
  });
  const checkPage = useAtomCommand(threadEnvironment.checkNotionMcpPage, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [servers, setServers] = useState<ReadonlyArray<ProviderNotionMcpServer> | null>(null);
  const [result, setResult] = useState<{ server: string; readable: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [listing, setListing] = useState(false);
  const [checking, setChecking] = useState(false);

  if (!allowed) return null;

  const list = async () => {
    if (providerThreadId === null || listing || checking) return;
    setListing(true);
    setServers(null);
    setResult(null);
    setError(null);
    const response = await listServers({ environmentId, input: { threadId, providerThreadId } });
    setListing(false);
    if (response._tag === "Success") {
      setServers(response.value);
    } else {
      setError(formatEnvironmentQueryError(response.cause));
    }
  };

  const check = async (server: string) => {
    if (providerThreadId === null || checking) return;
    setChecking(true);
    setResult(null);
    setError(null);
    const response = await checkPage({
      environmentId,
      input: { threadId, providerThreadId, server },
    });
    setChecking(false);
    if (response._tag === "Success") {
      setResult({ server, readable: response.value.readable });
    } else {
      setError(formatEnvironmentQueryError(response.cause));
    }
  };

  const label = gt("Check Notion page");
  return (
    <>
      <SharedTooltipTrigger
        label={label}
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={label}
            onClick={() => {
              setOpen(true);
              void list();
            }}
          />
        }
      >
        <FileCheckIcon aria-hidden />
      </SharedTooltipTrigger>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>{label}</DialogTitle>
            <DialogDescription>
              <T>Check whether this chat’s Notion MCP can read the project page.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-3">
              {providerThreadId === null ? (
                <p className="text-sm text-muted-foreground">
                  <T>Send a message with Codex in this chat before checking access.</T>
                </p>
              ) : null}
              {listing ? (
                <p role="status" className="text-sm text-muted-foreground">
                  <T>Checking connections…</T>
                </p>
              ) : null}
              {servers?.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  <T>Configure an official Notion MCP server in this Codex instance’s settings.</T>
                </p>
              ) : null}
              {servers && providerThreadId !== null ? (
                <ul className="grid gap-2">
                  {servers.map(({ server, status }) => (
                    <li key={server} className="flex items-center justify-between gap-3">
                      <div className="grid min-w-0">
                        <code className="text-sm break-all">{server}</code>
                        <NotionMcpStatus status={status} />
                      </div>
                      {status === "authorized" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={checking}
                          onClick={() => void check(server)}
                        >
                          {checking ? gt("Checking…") : gt("Check access")}
                        </Button>
                      ) : status === "sign-in-required" ? (
                        <McpSignInAction
                          environmentId={environmentId}
                          threadId={threadId}
                          providerThreadId={providerThreadId}
                          server={server}
                          onSignedIn={() => void list()}
                        />
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {result ? (
                <p role="status" className="text-sm text-muted-foreground">
                  {result.readable ? (
                    <T>
                      The project page is readable through <Var>{result.server}</Var>.
                    </T>
                  ) : (
                    <T>
                      <Var>{result.server}</Var> could not read the project page.
                    </T>
                  )}
                </p>
              ) : null}
              {error !== null ? (
                <p role="alert" className="text-sm text-destructive-foreground">
                  {error}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          {providerThreadId !== null ? (
            <DialogFooter variant="bare">
              <Button
                size="sm"
                variant="outline"
                disabled={listing || checking}
                onClick={() => void list()}
              >
                <T>Refresh connections</T>
              </Button>
            </DialogFooter>
          ) : null}
        </DialogPopup>
      </Dialog>
    </>
  );
}
