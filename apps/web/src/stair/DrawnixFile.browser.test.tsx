import { EnvironmentId } from "@t3tools/contracts";
import { createMindmapDocument } from "@ttsworld/drawnix/editor";
import { expect, it } from "vite-plus/test";
import { render } from "../../test/render";
import "~/index.css";
import DrawnixFile from "./DrawnixFile";

it("renders a saved Drawnix file and displays a refreshed board", async () => {
  const container = document.createElement("div");
  container.style.cssText = "display:flex;width:900px;height:600px";
  const target = {
    environmentId: EnvironmentId.make("local"),
    cwd: "/project",
    relativePath: "map.drawnix",
  };
  const onPendingChange = () => {};
  const board = (markdown: string) => (
    <DrawnixFile
      target={target}
      contents={JSON.stringify(createMindmapDocument(markdown))}
      canWrite={false}
      onPendingChange={onPendingChange}
    />
  );
  await using screen = await render(board("# Reading plan\n- First chapter"), { container });
  await expect.element(screen.getByText("First chapter", { exact: true })).toBeVisible();
  await screen.rerender(board("# Reading plan\n- Next chapter"));
  await expect.element(screen.getByText("Next chapter", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("First chapter", { exact: true })).not.toBeInTheDocument();
});
