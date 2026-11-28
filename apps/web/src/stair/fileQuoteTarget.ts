import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedProjectRef, ScopedThreadRef, StairQuote } from "@t3tools/contracts";

type FileSource = Extract<StairQuote["source"], { kind: "file" }>;
type ThreadCheckout = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "projectId" | "worktreePath"
>;

export function resolveFileQuoteTarget(
  source: FileSource,
  project: ScopedProjectRef & { readonly workspaceRoot: string },
  threads: ReadonlyArray<ThreadCheckout>,
): { readonly thread: ScopedThreadRef; readonly workspaceRoot: string } | null {
  const { environmentId } = project;
  if (source.root === "project") {
    if (source.workspaceRoot !== undefined && source.workspaceRoot !== project.workspaceRoot)
      return null;
    return {
      thread: { environmentId, threadId: source.threadId },
      workspaceRoot: project.workspaceRoot,
    };
  }

  const workspaceRoot = source.workspaceRoot;
  if (workspaceRoot === undefined) return null;
  const matchesSource = (thread: ThreadCheckout) =>
    thread.environmentId === environmentId &&
    thread.projectId === project.projectId &&
    thread.worktreePath === workspaceRoot;
  const thread =
    threads.find((thread) => thread.id === source.threadId && matchesSource(thread)) ??
    threads.find(matchesSource);
  return thread ? { thread: { environmentId, threadId: thread.id }, workspaceRoot } : null;
}
