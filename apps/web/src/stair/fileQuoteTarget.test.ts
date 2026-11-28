import { EnvironmentId, ProjectId, ThreadId, type StairQuote } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { resolveFileQuoteTarget } from "./fileQuoteTarget";

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("project");
const threadId = ThreadId.make("source");
const otherThreadId = ThreadId.make("other");
const project = { environmentId, projectId, workspaceRoot: "/project" };
const source = {
  kind: "file",
  root: "thread",
  workspaceRoot: "/worktrees/original",
  relativePath: "same-name.txt",
  threadId,
  locator: { kind: "text" },
} satisfies Extract<StairQuote["source"], { kind: "file" }>;

it("uses the original checkout after the source thread moves", () => {
  const original = { id: threadId, environmentId, projectId, worktreePath: source.workspaceRoot };
  const other = { ...original, id: otherThreadId };
  const moved = { ...original, worktreePath: null };
  expect(resolveFileQuoteTarget(source, project, [other, original])).toEqual({
    thread: { environmentId, threadId },
    workspaceRoot: source.workspaceRoot,
  });
  expect(resolveFileQuoteTarget(source, project, [moved, other])).toEqual({
    thread: { environmentId, threadId: otherThreadId },
    workspaceRoot: source.workspaceRoot,
  });
  expect(resolveFileQuoteTarget(source, project, [moved])).toBeNull();
  expect(
    resolveFileQuoteTarget(source, project, [
      moved,
      { ...other, projectId: ProjectId.make("other") },
      { ...other, environmentId: EnvironmentId.make("remote") },
    ]),
  ).toBeNull();
});

it("keeps project quotations separate from their thread's current worktree", () => {
  expect(
    resolveFileQuoteTarget({ ...source, root: "project", workspaceRoot: "/project" }, project, []),
  ).toEqual({ thread: { environmentId, threadId }, workspaceRoot: "/project" });
  expect(
    resolveFileQuoteTarget(
      { ...source, root: "project", workspaceRoot: "/old-project" },
      project,
      [],
    ),
  ).toBeNull();
});
