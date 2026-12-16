import { useAtomValue } from "@effect/atom-react";
import {
  parseNotionProjectPageLink,
  type ContextMenuItem,
  type NotionNoteDefault,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ServerConfig,
  type StairQuoteAction,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { useComposerDraftStore } from "~/composerDraftStore";
import type { MessageResolver } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { projectEnvironment, projectNoteAppendAllowedAtom } from "~/state/projects";
import { serverEnvironment } from "~/state/server";

type NoteOptions =
  | { readonly kind: "file" }
  | {
      readonly kind: "notion";
      readonly project: ScopedProjectRef;
      readonly rootPageId: string;
      readonly defaultNote: NotionNoteDefault | undefined;
    };

function resolveOptions(
  project: ReturnType<typeof useProject>,
  config: ServerConfig | null | undefined,
  canSaveFile: boolean,
  canSaveNotion: boolean,
): NoteOptions | null {
  if (!project) return null;
  if (project.notionPageUrl === undefined) return canSaveFile ? { kind: "file" } : null;
  if (config?.environment.capabilities.projectNotionNotes !== true || !canSaveNotion) return null;
  const root = parseNotionProjectPageLink(project.notionPageUrl);
  if (!root) return null;
  const preferred = config.settings.projectSettingsOverrides[project.id]?.notionNoteDefault;
  return {
    kind: "notion",
    project: { environmentId: project.environmentId, projectId: project.id },
    rootPageId: root.pageId,
    defaultNote: preferred?.rootPageId === root.pageId ? preferred : undefined,
  };
}

export function readStairNoteOptions(project: ReturnType<typeof useProject>): NoteOptions | null {
  if (!project) return null;
  const { environmentId } = project;
  return resolveOptions(
    project,
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
    appAtomRegistry.get(projectNoteAppendAllowedAtom(environmentId)),
    appAtomRegistry.get(projectEnvironment.saveNotionNote.permissionAtom(environmentId)),
  );
}

export function useStairNoteOptions(thread: ScopedThreadRef): NoteOptions | null {
  const { environmentId } = thread;
  const shellProjectId = useQuietThreadShell(thread)?.projectId;
  const draftProjectId = useComposerDraftStore(
    (store) => store.getDraftSessionByRef(thread)?.projectId,
  );
  const projectId = shellProjectId ?? draftProjectId;
  const project = useProject(projectId ? { environmentId, projectId } : null);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canSaveFile = useAtomValue(projectNoteAppendAllowedAtom(environmentId));
  const canSaveNotion = useAtomValue(
    projectEnvironment.saveNotionNote.permissionAtom(environmentId),
  );
  return resolveOptions(project, config, canSaveFile, canSaveNotion);
}

export function stairNoteMenu(
  options: NoteOptions | null,
  resolve: MessageResolver,
  surface: "browser" | "quote" = "quote",
): ContextMenuItem<StairQuoteAction>[] {
  if (!options) return [];
  const notion = options.kind === "notion" ? options : undefined;
  const noteTitle = surface === "quote" ? notion?.defaultNote?.title : undefined;
  const items: ContextMenuItem<StairQuoteAction>[] = [
    { id: "note", label: noteTitle ?? resolve(msg("Add Note")) },
    {
      id: "choose-note",
      label: notion ? resolve(msg("Choose Notion page…")) : resolve(msg("Choose note file…")),
    },
  ];
  if (notion) items.push({ id: "new-note", label: resolve(msg("New Notion page…")) });
  return items;
}
