import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthFilesystemWriteScope, type EnvironmentId, type ProjectWriteFileResult } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-react";
import { ensureLocalApi } from "~/localApi";
import { useEffect } from "react";

import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "~/state/session";

import { FileSaveCoordinator } from "./fileSaveCoordinator";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getProjectFileQueryAtom,
  getUnsavedProjectFileQueryData,
  optimisticFileAtom,
} from "./projectFilesQueryState";

export interface FileSaveTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}

export type FilePendingListener = (relativePath: string, pending: boolean) => void;
type FileSavePreparation = () => Promise<void>;

export interface FileSaveSessionDeps {
  readonly debounceMs: number;
  readonly canPersist: (target: FileSaveTarget) => boolean;
  /** Calls `onWritable` each time the target environment regains write access. */
  readonly subscribeWritable: (target: FileSaveTarget, onWritable: () => void) => () => void;
  readonly persist: (
    target: FileSaveTarget,
    contents: string,
  ) => Promise<AtomCommandResult<ProjectWriteFileResult, unknown>>;
  readonly confirm: (
    target: FileSaveTarget,
    contents: string,
    result: ProjectWriteFileResult,
  ) => boolean;
  /**
   * Shows a failed write until the user or a timeout dismisses it, then calls `onDismissed`.
   * Returns a function that dismisses it early.
   */
  readonly reportFailure: (
    target: FileSaveTarget,
    result: AtomCommandResult<unknown, unknown>,
    onDismissed: () => void,
  ) => () => void;
  readonly readUnsaved: (target: FileSaveTarget) => string | null;
}

interface FileSaveSession {
  readonly coordinator: FileSaveCoordinator<ProjectWriteFileResult>;
  /** Lease count per listener; surfaces may share one listener. */
  readonly listeners: Map<FilePendingListener, number>;
  readonly preparations: Set<FileSavePreparation>;
  readonly unsubscribeWritable: () => void;
  leases: number;
  preparingOnRelease: Promise<void> | null;
  /** The last release flushed, and the session stays open until that settles. */
  flushingOnRelease: boolean;
}

/**
 * One save session, so one ordered write queue, per file. A released session
 * stays open until its flush settles, so a surface rejoining meanwhile reuses
 * it instead of racing the flush. A session that cannot write closes at once,
 * and the next one, or regained write access, resumes the unsaved draft.
 */
export function createFileSaveSessions(deps: FileSaveSessionDeps) {
  const sessions = new Map<string, FileSaveSession>();
  /** Dismisses each file's visible failure; it outlives the session that reported it. */
  const visibleFailures = new Map<string, () => void>();

  const recover = (target: FileSaveTarget, coordinator: FileSaveSession["coordinator"]) => {
    if (!deps.canPersist(target)) return;
    const unsaved = deps.readUnsaved(target);
    if (unsaved !== null) coordinator.change(unsaved);
  };

  const create = (key: string, target: FileSaveTarget): FileSaveSession => {
    const listeners = new Map<FilePendingListener, number>();
    const coordinator: FileSaveSession["coordinator"] = new FileSaveCoordinator({
      debounceMs: deps.debounceMs,
      canPersist: () => deps.canPersist(target),
      // The last surface's listeners outlive it: a flush that settles after
      // the session is released still has to clear the pending marker.
      onPendingChange: (pending) => {
        for (const listener of listeners.keys()) listener(target.relativePath, pending);
      },
      persist: (contents) => deps.persist(target, contents),
      // A successful write means the file saves again, so an earlier failure is outdated.
      onConfirmed: (contents, result) => {
        const dismissFailure = visibleFailures.get(key);
        visibleFailures.delete(key);
        dismissFailure?.();
        return deps.confirm(target, contents, result);
      },
      // One visible error per file: a draft that keeps failing while the user types does not stack errors.
      onFailed: (result) => {
        if (visibleFailures.has(key)) return;
        const dismiss = deps.reportFailure(target, result, () => {
          if (visibleFailures.get(key) === dismiss) visibleFailures.delete(key);
        });
        visibleFailures.set(key, dismiss);
      },
      onSettled: () => {
        if (!session.flushingOnRelease) return;
        session.flushingOnRelease = false;
        if (session.leases === 0) {
          if (sessions.get(key) === session) sessions.delete(key);
          session.unsubscribeWritable();
        } else if (coordinator.unconfirmedContents !== null) {
          // A surface rejoined while the release flush failed; retry it once.
          recover(target, coordinator);
        }
      },
    });
    const unsubscribeWritable = deps.subscribeWritable(target, () => recover(target, coordinator));
    const session: FileSaveSession = {
      coordinator,
      listeners,
      preparations: new Set(),
      unsubscribeWritable,
      leases: 0,
      preparingOnRelease: null,
      flushingOnRelease: false,
    };
    return session;
  };

  const acquire = (
    target: FileSaveTarget,
    onPendingChange: FilePendingListener,
    prepare?: FileSavePreparation,
  ): (() => void) => {
    const key = fileSaveKey(target);
    const existing = sessions.get(key);
    const session = existing ?? create(key, target);
    sessions.set(key, session);
    session.leases += 1;
    session.listeners.set(onPendingChange, (session.listeners.get(onPendingChange) ?? 0) + 1);
    if (prepare) session.preparations.add(prepare);
    if (!existing) recover(target, session.coordinator);
    else if (session.coordinator.unconfirmedContents !== null) {
      onPendingChange(target.relativePath, true);
    }

    const release = () => {
      session.leases -= 1;
      if (session.leases > 0) {
        const count = (session.listeners.get(onPendingChange) ?? 1) - 1;
        if (count > 0) session.listeners.set(onPendingChange, count);
        else session.listeners.delete(onPendingChange);
        return;
      }
      session.flushingOnRelease = true;
      session.coordinator.flush();
    };
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (prepare === undefined) {
        release();
        return;
      }
      session.preparations.delete(prepare);
      // Keep the lease alive so an editor can stage completed work after unmount.
      const pending = Promise.allSettled([
        session.preparingOnRelease,
        Promise.resolve().then(prepare),
      ]).then(release);
      session.preparingOnRelease = pending;
      void pending.finally(() => {
        if (session.preparingOnRelease === pending) session.preparingOnRelease = null;
      });
    };
  };

  return {
    /** Holds the file's session open until the returned release runs. */
    acquire,
    /** Edits for a file nobody holds open are dropped, so retired editors stay inert. */
    change(target: FileSaveTarget, contents: string): void {
      const session = sessions.get(fileSaveKey(target));
      if (session && session.leases > 0) session.coordinator.change(contents);
    },
    pendingPreparation(target: FileSaveTarget): Promise<void> | null {
      return sessions.get(fileSaveKey(target))?.preparingOnRelease ?? null;
    },
    async flushPending(target: FileSaveTarget): Promise<boolean> {
      const session = sessions.get(fileSaveKey(target));
      if (!session) return deps.readUnsaved(target) === null;
      if (session.preparations.size > 0 || session.preparingOnRelease !== null) {
        await Promise.all([
          session.preparingOnRelease,
          ...Array.from(session.preparations, (prepare) => prepare()),
        ]);
      }
      return session.coordinator.flushPending();
    },
    discard(target: FileSaveTarget, contents: string): boolean {
      const session = sessions.get(fileSaveKey(target));
      return session
        ? session.coordinator.discard(contents)
        : deps.readUnsaved(target) === contents;
    },
  };
}

function fileSaveKey({ environmentId, cwd, relativePath }: FileSaveTarget): string {
  return `${environmentId}\u0000${cwd}\u0000${relativePath}`;
}

const fileSaveSessions = createFileSaveSessions({
  debounceMs: 500,
  canPersist: ({ environmentId }) => readEnvironmentScope(environmentId, AuthFilesystemWriteScope),
  subscribeWritable: ({ environmentId }, onWritable) => {
    let writable = readEnvironmentScope(environmentId, AuthFilesystemWriteScope);
    return appAtomRegistry.subscribe(
      environmentSession.sessionStateAtom(environmentId),
      (state) => {
        const next = sessionHasScope(state, AuthFilesystemWriteScope);
        if (next && !writable) onWritable();
        writable = next;
      },
    );
  },
  persist: async ({ environmentId, cwd, relativePath }, contents) => {
    const draft = appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath));
    const expectedRevision = draft?.saved === false ? draft.data.revision : undefined;
    const drawnixBaseContents = draft?.saved === false ? draft.drawnixBaseContents : undefined;
    return runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
      environmentId,
      input: {
        cwd,
        relativePath,
        contents,
        ...(expectedRevision ? { expectedRevision } : {}),
        ...(drawnixBaseContents === undefined ? {} : { drawnixBaseContents }),
      },
    });
  },
  confirm: ({ environmentId, cwd, relativePath }, contents, result) =>
    confirmProjectFileQueryData(environmentId, cwd, relativePath, contents, result),
  reportFailure: ({ environmentId, cwd, relativePath }, result, onDismissed) => {
    const reason =
      result._tag === "Failure" && !isAtomCommandInterrupted(result)
        ? thrownErrorMessage(squashAtomCommandFailure(result), m)
        : null;
    const failure = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
    const failureCode =
      failure && typeof failure === "object" && "failure" in failure
        ? failure.failure
        : undefined;
    const revisionConflict = failureCode === "revision_conflict";
    const fileTooLarge = failureCode === "file_too_large";
    const toastId = toastManager.add({
      type: "error",
      title: revisionConflict
        ? m(msg("The file changed on disk. Your unsaved edits are still open."))
        : fileTooLarge ? m(msg("The Drawnix file exceeds the 8 MiB limit.")) : m(msg("Could not save file")),
      description: revisionConflict || fileTooLarge ? relativePath : (reason ?? m(msg("Please try again."))),
      onRemove: onDismissed,
      ...(revisionConflict || fileTooLarge
        ? {
            data: {
              secondaryActionProps: {
                children: m(msg("Discard changes")),
                onClick: async () => {
                  const draft = getUnsavedProjectFileQueryData(environmentId, cwd, relativePath);
                  if (
                    !draft ||
                    !(await ensureLocalApi().dialogs.confirm(m(msg("Discard pending changes")), {
                      variant: "destructive",
                    }))
                  )
                    return;
                  if (
                    !fileSaveSessions.discard(
                      { environmentId, cwd, relativePath },
                      draft.contents,
                    )
                  )
                    return;
                  clearProjectFileQueryData(environmentId, cwd, relativePath);
                  appAtomRegistry.refresh(
                    getProjectFileQueryAtom(environmentId, cwd, relativePath),
                  );
                  toastManager.close(toastId);
                },
              },
            },
          }
        : {}),
      actionProps: {
        children: m(msg("Download unsaved copy")),
        onClick: () => {
          const unsaved = getUnsavedProjectFileQueryData(environmentId, cwd, relativePath);
          if (!unsaved) return;
          const url = URL.createObjectURL(new Blob([unsaved.contents]));
          const link = document.createElement("a");
          link.href = url;
          link.download = relativePath.split(/[\\/]/).at(-1) ?? relativePath;
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 0);
        },
      },
    });
    return () => toastManager.close(toastId);
  },
  readUnsaved: ({ environmentId, cwd, relativePath }) =>
    getUnsavedProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? null,
});

/** Holds the file's save session while the surface is mounted; the last surface to leave flushes. */
export function useFileSaveSession(
  { environmentId, cwd, relativePath }: FileSaveTarget,
  onPendingChange: FilePendingListener,
  prepare?: FileSavePreparation,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the lease is a mount-scoped external resource; React runs every unmount cleanup before mount setups, so a surface switch flushes before the next surface recovers.
  useEffect(
    () => fileSaveSessions.acquire({ environmentId, cwd, relativePath }, onPendingChange, prepare),
    [environmentId, cwd, relativePath, onPendingChange, prepare],
  );
}

export function changeFileSaveSession(target: FileSaveTarget, contents: string): void {
  fileSaveSessions.change(target, contents);
}

export function flushPendingFileSave(target: FileSaveTarget): Promise<boolean> {
  return fileSaveSessions.flushPending(target);
}

export function pendingFileSavePreparation(target: FileSaveTarget): Promise<void> | null {
  return fileSaveSessions.pendingPreparation(target);
}
