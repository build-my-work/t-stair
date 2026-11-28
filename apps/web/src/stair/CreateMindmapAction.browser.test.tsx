import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import "~/index.css";
import { useRightPanelStore } from "~/rightPanelStore";
import { CreateMindmapAction } from "./CreateMindmapAction";

const { runCommand } = vi.hoisted(() => ({ runCommand: vi.fn() }));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: runCommand,
}));

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const stock = Atom.make({ environment: { capabilities: {} } });
  const stair = Atom.make({ environment: { capabilities: { projectMindmaps: true } } });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: vi
        .fn()
        .mockImplementation((environmentId: EnvironmentId | null) =>
          environmentId === "stair" ? stair : stock,
        ),
    },
  };
});

vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  const granted = Atom.make(true);
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      createMindmap: { ...actual.projectEnvironment.createMindmap, permissionAtom: () => granted },
    },
  };
});

const threadId = ThreadId.make("mindmap-thread");
const stair = { environmentId: EnvironmentId.make("stair"), threadId };
const stock = { environmentId: EnvironmentId.make("stock"), threadId };

it("offers creation only on environments that advertise it", async () => {
  await using screen = await render(
    <CreateMindmapAction threadRef={stock} cwd="/workspace" onOpenFile={vi.fn()} />,
  );
  await expect
    .element(screen.getByRole("button", { name: "New mind map" }))
    .not.toBeInTheDocument();
});

it("preserves a newer File action while the board is being created", async () => {
  const saved = Promise.withResolvers<{
    _tag: "Success";
    value: { relativePath: string; revision: string };
  }>();
  const onOpenFile = vi.fn((path: string) => useRightPanelStore.getState().openFile(stair, path));
  runCommand.mockReturnValueOnce(saved.promise);
  try {
    await using screen = await render(
      <CreateMindmapAction threadRef={stair} cwd="/workspace" onOpenFile={onOpenFile} />,
    );
    await screen.getByRole("button", { name: "New mind map" }).click();
    const path = page.getByRole("textbox", { name: "Mind map file path" });
    await path.fill("created.drawnix");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    expect(runCommand).toHaveBeenCalledOnce();
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeDisabled();

    await act(async () => {
      useRightPanelStore.getState().openFile(stair, "selected-later.txt");
      saved.resolve({ _tag: "Success", value: { relativePath: "created.drawnix", revision: "1" } });
      await saved.promise;
    });

    expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(stair)]?.activeSurfaceId).toBe(
      "file:selected-later.txt",
    );
    await screen.getByRole("button", { name: "New mind map" }).click();
    await expect.element(path).toHaveValue("");
  } finally {
    useRightPanelStore.getState().closeAllSurfaces(stair);
  }
});
