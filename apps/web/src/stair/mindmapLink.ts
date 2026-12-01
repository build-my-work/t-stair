import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { deriveRepositoryRelativeProjectPath } from "@t3tools/client-runtime/state/project-grouping";
import { AuthFilesystemReadScope, type ScopedThreadRef } from "@t3tools/contracts";
import { parseStairMindmapUrl, stairMindmapUrl } from "@t3tools/shared/stairMindmapLink";
import type { AnyRouter } from "@tanstack/react-router";
import { msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { createNewThreadHandler } from "~/hooks/useHandleNewThread";
import { m } from "~/i18n/messages";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { readProjects, readThreadShell, readThreadShells } from "~/state/entities";
import { readEnvironmentScope } from "~/state/session";
import { buildThreadRouteParams } from "~/threadRoutes";

import { readSelectionProject } from "./selection";

function mindmapProject(project: EnvironmentProject) {
  const repository = project.repositoryIdentity?.canonicalKey;
  const projectPath = deriveRepositoryRelativeProjectPath(project);
  return repository && projectPath !== null ? { repository, projectPath } : null;
}

export async function copyMindmapLink(project: EnvironmentProject, path: string): Promise<void> {
  const identity = mindmapProject(project);
  const url = identity && stairMindmapUrl({ ...identity, file: path });
  if (!url) {
    toastManager.add({
      type: "error",
      title: m(msg("This mind map has no portable project link.")),
    });
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    toastManager.add({ type: "success", title: m(msg("Mind map link copied.")) });
  } catch {
    toastManager.add({ type: "error", title: m(msg("Could not copy the mind map link.")) });
  }
}

export function createOpenMindmapLink(router: AnyRouter) {
  const openDraft = createNewThreadHandler(router);
  return async (source: ScopedThreadRef, url: string): Promise<void> => {
    const link = parseStairMindmapUrl(url);
    if (link === null) {
      toastManager.add({ type: "error", title: m(msg("This T Stair mind map link is invalid.")) });
      return;
    }
    const { environmentId } = source;
    if (!readEnvironmentScope(environmentId, AuthFilesystemReadScope)) {
      toastManager.add({
        type: "error",
        title: m(msg("This connection cannot read project files.")),
      });
      return;
    }
    const projects = readProjects().filter((project) => {
      if (project.environmentId !== environmentId || project.archivedAt != null) return false;
      const identity = mindmapProject(project);
      return identity?.repository === link.repository && identity.projectPath === link.projectPath;
    });
    const project = projects.length === 1 ? projects[0] : undefined;
    if (!project) {
      toastManager.add({
        type: "error",
        title:
          projects.length === 0
            ? m(msg("Register the linked mind map project in this environment."))
            : m(msg("More than one project matches this mind map link.")),
      });
      return;
    }
    const candidates = readThreadShells()
      .filter(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.projectId === project.id &&
          thread.archivedAt == null &&
          thread.deletedAt == null &&
          thread.lineage.sideChat !== true &&
          thread.lineage.relationshipToParent !== "subagent",
      )
      .map((thread) => ({ environmentId, threadId: thread.id }));
    const sourceIsProject = readSelectionProject(source)?.id === project.id;
    const threads = sourceIsProject ? [source, ...candidates] : candidates;
    const panels = useRightPanelStore.getState();
    const existing = threads.flatMap((threadRef) => {
      const worktree =
        readThreadShell(threadRef)?.worktreePath ??
        useComposerDraftStore.getState().getDraftSessionByRef(threadRef)?.worktreePath;
      const surface = selectThreadRightPanelState(panels.byThreadKey, threadRef).surfaces.find(
        (entry) =>
          entry.kind === "file" &&
          entry.attachment === undefined &&
          entry.relativePath === link.file &&
          (entry.projectRoot || !worktree || worktree === project.workspaceRoot),
      );
      return surface ? [{ threadRef, surface }] : [];
    })[0];
    let target = existing?.threadRef ?? threads[0];
    try {
      if (!target) {
        const draft = await openDraft(
          { environmentId, projectId: project.id },
          { envMode: "local" },
        );
        if (draft) target = { environmentId, threadId: draft.threadId };
      } else if (target.threadId !== source.threadId) {
        await router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(target),
        });
      }
    } catch {
      target = undefined;
    }
    if (!target) {
      toastManager.add({ type: "error", title: m(msg("Could not open the linked project.")) });
      return;
    }
    if (existing) panels.activateSurface(target, existing.surface.id);
    else panels.openFile(target, link.file, undefined, "kept", "project");
  };
}
