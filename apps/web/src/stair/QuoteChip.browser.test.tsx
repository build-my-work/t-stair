import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  ComposerContextId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type StairQuoteRecord,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { hostRightPanel, useRightPanelStore } from "~/rightPanelStore";
import { StairQuoteChip } from "./QuoteChip";

const { executeQuery, navigate } = vi.hoisted(() => ({
  executeQuery: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  executeAtomQuery: executeQuery,
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: () => navigate,
}));

const thread = {
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make("quote-source"),
};
const projectId = ProjectId.make("quote-project");
const quote = {
  version: 1,
  kind: "stair-doc-quote",
  contextId: ComposerContextId.make("quote-source"),
  label: "Quoted passage",
  payload: {
    ...thread,
    projectId,
    text: "Quoted passage",
    source: {
      kind: "file",
      root: "project",
      relativePath: "source.txt",
      threadId: thread.threadId,
      locator: { kind: "text" },
    },
  },
} satisfies StairQuoteRecord;
const queryResult = AsyncResult.success({ contents: "Quoted passage", truncated: false });

vi.mock("./selection", () => ({
  readSelectionProject: () => ({ id: projectId, workspaceRoot: "/workspace" }),
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  readThreadShell: vi.fn().mockImplementation(() => ({ projectId })),
}));

it.each(["navigation", "lookup"] as const)(
  "keeps a newer file open during the quotation %s",
  async (stage) => {
    const navigation = Promise.withResolvers<void>();
    const lookup =
      Promise.withResolvers<AsyncResult.AsyncResult<{ contents: string; truncated: boolean }>>();
    executeQuery.mockReset().mockReturnValue(lookup.promise);
    navigate.mockReset().mockReturnValue(navigation.promise);
    if (stage === "lookup") navigation.resolve();
    else lookup.resolve(queryResult);
    try {
      await using screen = await render(<StairQuoteChip record={quote} />);
      await screen.getByRole("button", { name: "Quoted passage. Show details" }).click();
      await page.getByRole("button", { name: "Open source" }).click();
      expect(navigate).toHaveBeenCalledOnce();
      expect(executeQuery).toHaveBeenCalledTimes(stage === "lookup" ? 1 : 0);

      await act(async () => {
        useRightPanelStore.getState().openFile(thread, "selected-later.txt");
        navigation.resolve();
        lookup.resolve(queryResult);
        await Promise.all([navigation.promise, lookup.promise]);
      });

      expect(
        useRightPanelStore.getState().byThreadKey[scopedThreadKey(thread)]?.activeSurfaceId,
      ).toBe("file:selected-later.txt");
    } finally {
      useRightPanelStore.getState().closeAllSurfaces(thread);
    }
  },
);

it("opens the file in the source chat after navigating out of its side pane", async () => {
  const parent = { ...thread, threadId: ThreadId.make("quote-parent") };
  const unhost = hostRightPanel(thread, parent);
  navigate.mockReset().mockImplementation(async () => unhost());
  executeQuery.mockReset().mockResolvedValue(queryResult);
  try {
    await using screen = await render(<StairQuoteChip record={quote} />);
    await screen.getByRole("button", { name: "Quoted passage. Show details" }).click();
    await page.getByRole("button", { name: "Open source" }).click();

    expect(
      useRightPanelStore.getState().byThreadKey[scopedThreadKey(thread)]?.activeSurfaceId,
    ).toBe("project-file:source.txt");
  } finally {
    unhost();
    useRightPanelStore.getState().closeAllSurfaces(thread);
  }
});
