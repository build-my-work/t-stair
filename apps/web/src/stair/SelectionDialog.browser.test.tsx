import { MessageId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render, stubGlobal } from "../../test/render";
import { ToastProvider } from "~/components/ui/toast";
import "~/index.css";
import { randomUUID } from "~/lib/utils";
import { makeThreadFixture } from "~/test-fixtures";
import { requestSelection, useStairSelection } from "./selection";
import { StairSelectionDialog } from "./SelectionDialog";

const { write } = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: write,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  readThreadShell: () => makeThreadFixture(),
}));
vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  const thread = makeThreadFixture();
  const project = Atom.make({
    id: thread.projectId,
    environmentId: thread.environmentId,
    title: "Reading",
    workspaceRoot: "/workspace",
    scripts: [],
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const allowed = Atom.make(true);
  return {
    ...actual,
    environmentProjects: { ...actual.environmentProjects, projectAtom: () => project },
    projectNoteAppendAllowedAtom: () => allowed,
  };
});

it("reveals the main note picker for a pop-out selection, its retry, and a failed default save", async () => {
  const thread = makeThreadFixture();
  const ref = { environmentId: thread.environmentId, threadId: thread.id };
  const source = {
    kind: "chat" as const,
    threadId: thread.id,
    messageId: MessageId.make("opening"),
    title: "Reading",
  };
  useStairSelection.setState({ request: null });
  write.mockReset().mockResolvedValueOnce({ _tag: "Success", value: { relativePath: "notes.md" } });
  await using screen = await render(
    <ToastProvider>
      <iframe title="Separate chat window" sandbox="allow-same-origin" />
      <StairSelectionDialog />
    </ToastProvider>,
  );
  const revealWindow = vi.fn();
  using _bridge = stubGlobal("desktopBridge", {
    revealWindow,
    getLocalEnvironmentEnabled: () => false,
    getLocalEnvironmentBootstraps: () => [],
  });
  const popout = screen.container.querySelector("iframe")!.contentWindow!;
  const quote = (
    action: "note" | "choose-note" | "choose-chat",
    view: Window,
    text = "A passage",
  ) => act(() => requestSelection(screen.router!, ref, source, text, action, randomUUID(), view));
  const picker = page.getByRole("dialog", { name: "Add Note" });
  await quote("choose-note", popout);
  await expect.element(picker).toBeVisible();
  expect(revealWindow).toHaveBeenCalledTimes(1);
  await picker.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Choose note file…" }).click();
  await expect.element(picker).toBeVisible();
  expect(revealWindow).toHaveBeenCalledTimes(2);
  await picker.getByLabelText("Project Markdown file").fill("notes.md");
  await picker.getByRole("button", { name: "Add Note" }).click();
  await expect.element(picker).not.toBeInTheDocument();

  write.mockResolvedValueOnce({ _tag: "Success", value: { relativePath: "notes.md" } });
  await quote("note", popout);
  expect(write).toHaveBeenCalledTimes(2);
  expect(useStairSelection.getState().request).toBeNull();
  expect(revealWindow).toHaveBeenCalledTimes(2);

  const save = Promise.withResolvers<unknown>();
  write.mockReturnValueOnce(save.promise);
  await quote("note", popout);
  expect(revealWindow).toHaveBeenCalledTimes(2);
  await act(() => save.resolve({ _tag: "Failure", cause: Cause.fail(new Error("File moved")) }));
  await expect.element(picker).toBeVisible();
  expect(revealWindow).toHaveBeenCalledTimes(3);
  await picker.getByRole("button", { name: "Cancel" }).click();

  const pending = Promise.withResolvers<unknown>();
  write.mockReturnValueOnce(pending.promise);
  await quote("note", popout);
  await quote("choose-note", window);
  await expect.element(picker).toBeVisible();
  expect(revealWindow).toHaveBeenCalledTimes(3);
  const currentRequest = useStairSelection.getState().request;
  await act(() => pending.resolve({ _tag: "Failure", cause: Cause.fail(new Error("Note moved")) }));
  await expect.element(page.getByText("Note moved")).toBeVisible();
  expect(revealWindow).toHaveBeenCalledTimes(4);
  expect(useStairSelection.getState().request).toBe(currentRequest);
  await picker.getByLabelText("Project Markdown file").fill("unfinished.md");
  await quote("choose-chat", popout, "Another passage");
  await expect.element(picker.getByLabelText("Project Markdown file")).toHaveValue("unfinished.md");
  expect(useStairSelection.getState().request).toBe(currentRequest);
  await picker.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Add to another chat…" }).click();
  const chat = page.getByRole("dialog", { name: "Add Chat" });
  await expect.element(chat).toBeVisible();
  expect(useStairSelection.getState().request?.quote.text).toBe("Another passage");
  await chat.getByRole("button", { name: "Cancel" }).click();
});
