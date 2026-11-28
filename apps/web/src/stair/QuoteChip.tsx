import { useNavigate } from "@tanstack/react-router";
import type { StairQuoteRecord } from "@t3tools/contracts";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { webQuotationUrl } from "./webQuotationUrl";
import { QuoteIcon } from "lucide-react";
import { msg, T } from "gt-react";

import { openUrlInPreview } from "~/browser/openFileInPreview";
import { useComposerDraftStore } from "~/composerDraftStore";
import { ContextChipPopover } from "~/components/contextChipParts";
import { workspaceAssetResource } from "~/components/files/filePreviewMode";
import { getProjectFileQueryAtom } from "~/components/files/projectFilesQueryState";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { assistantCitationNavigation } from "~/lib/assistantCitationNavigation";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  trackRightPanelUserAction,
  useRightPanelStore,
  type BookQuotation,
} from "~/rightPanelStore";
import { assetEnvironment } from "~/state/assets";
import { readThreadShell, readThreadShells } from "~/state/entities";
import { previewEnvironment } from "~/state/preview";
import { buildThreadRouteParams } from "~/threadRoutes";
import { m } from "~/i18n/messages";
import { resolveFileQuoteTarget } from "./fileQuoteTarget";
import { textLocation } from "./readingRange";
import { readSelectionProject } from "./selection";

function reportUnavailableFile() {
  toastManager.add({ type: "error", title: m(msg("This file is unavailable.")) });
}

export function StairQuoteChip({ record }: { record: StairQuoteRecord }) {
  const { source, environmentId, threadId, projectId, text } = record.payload;
  const navigate = useNavigate();
  const openSource = async () => {
    const originThread = {
      environmentId,
      threadId: source.kind === "web" ? threadId : source.threadId,
    };
    const project = readSelectionProject(originThread);
    if (project?.id !== projectId) {
      toastManager.add({ type: "error", title: m(msg("The source project is unavailable.")) });
      return;
    }
    const fileTarget =
      source.kind === "file"
        ? resolveFileQuoteTarget(
            source,
            { environmentId, projectId, workspaceRoot: project.workspaceRoot },
            readThreadShells(),
          )
        : null;
    if (source.kind === "file" && !fileTarget) return reportUnavailableFile();
    const thread = fileTarget?.thread ?? originThread;
    const isCurrentPanelAction = fileTarget
      ? trackRightPanelUserAction(thread, { opensThread: true })
      : undefined;
    const shell = readThreadShell(thread);
    if (source.kind === "chat" && source.selector && shell) {
      await navigate(
        assistantCitationNavigation(
          {
            version: 1,
            ...thread,
            messageId: source.messageId,
            text,
            ...source.selector,
          },
          shell,
          source.role === "user",
        ),
      );
      return;
    }
    if (shell) {
      await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(thread) });
    } else {
      const draftId = useComposerDraftStore.getState().getDraftIdByRef(thread);
      if (draftId) await navigate({ to: "/draft/$draftId", params: { draftId } });
    }
    if (source.kind === "web") {
      await openUrlInPreview({
        threadRef: thread,
        url: webQuotationUrl(source, text),
        openPreview: (input) => runAtomCommand(appAtomRegistry, previewEnvironment.open, input),
      });
    } else if (source.kind === "file" && fileTarget) {
      if (!isCurrentPanelAction?.()) return;
      const sourceStillAvailable = () => {
        const currentProject = readSelectionProject(thread);
        if (currentProject?.id !== projectId) return false;
        const workspaceRoot =
          source.root === "project"
            ? currentProject.workspaceRoot
            : readThreadShell(thread)?.worktreePath;
        return workspaceRoot === fileTarget.workspaceRoot;
      };
      if (!sourceStillAvailable()) return reportUnavailableFile();
      let line: number | undefined;
      let bookQuotation: BookQuotation | undefined;
      if (source.locator.kind === "text") {
        const result = await executeAtomQuery(
          appAtomRegistry,
          getProjectFileQueryAtom(environmentId, fileTarget.workspaceRoot, source.relativePath),
          { reportDefect: false, reportFailure: false },
        );
        if (!isCurrentPanelAction()) return;
        if (!sourceStillAvailable()) return reportUnavailableFile();
        if (result._tag === "Success" && !result.value.truncated) {
          const knownStart =
            source.revision && source.revision === result.value.revision
              ? source.locator.start
              : undefined;
          const location = textLocation(result.value.contents, text, knownStart);
          if (location) line = location.line + 1;
        }
      } else {
        const absolutePath = resolvePathLinkTarget(source.relativePath, fileTarget.workspaceRoot);
        if (!workspaceRelativeFilePath(absolutePath, fileTarget.workspaceRoot))
          return reportUnavailableFile();
        const resource = {
          ...workspaceAssetResource({
            kind: "media-file",
            threadRef: thread,
            draft: !readThreadShell(thread),
            workspaceRoot: fileTarget.workspaceRoot,
            absolutePath,
          }),
          includeContentFingerprint: true as const,
        };
        const asset = await executeAtomQuery(
          appAtomRegistry,
          assetEnvironment.createUrl({ environmentId, input: { resource } }),
          { refresh: true, reportDefect: false, reportFailure: false },
        );
        if (!isCurrentPanelAction()) return;
        if (
          asset._tag !== "Success" ||
          asset.value.contentFingerprint === undefined ||
          !sourceStillAvailable()
        )
          return reportUnavailableFile();
        bookQuotation = {
          id: randomUUID(),
          text,
          locator: source.locator,
          revision: source.revision,
          projectId,
          workspaceRoot: fileTarget.workspaceRoot,
        };
      }
      useRightPanelStore
        .getState()
        .openFile(thread, source.relativePath, line, "kept", source.root, bookQuotation);
    }
  };
  return (
    <ContextChipPopover
      kind="citation"
      icon={<QuoteIcon />}
      label={record.label}
      accessibleLabel={record.label}
    >
      <div className="grid gap-3">
        <blockquote className="max-h-56 overflow-auto whitespace-pre-wrap text-sm">
          {text}
        </blockquote>
        <Button variant="outline" size="sm" onClick={() => void openSource()}>
          <T>Open source</T>
        </Button>
      </div>
    </ContextChipPopover>
  );
}
