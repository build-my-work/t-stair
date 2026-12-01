import { expect, it } from "vite-plus/test";
import { isStairMindmapUrl, parseStairMindmapUrl, stairMindmapUrl } from "./stairMindmapLink.ts";

const link = {
  repository: "github.com/example/study",
  projectPath: "project-a",
  file: "mindmaps/第 3 章.drawnix",
};

it("preserves the repository, project and file as separate selectors", () => {
  const a = stairMindmapUrl(link);
  const b = stairMindmapUrl({ ...link, projectPath: "project-b" });
  expect(a).not.toBe(b);
  expect(parseStairMindmapUrl(a!)).toEqual(link);
  expect(parseStairMindmapUrl(b!)?.projectPath).toBe("project-b");
  expect(new URL(a!).search).toBe("");
});

it("limits the link to the exact application origin and relative mind-map paths", () => {
  const url = new URL(stairMindmapUrl(link)!);
  url.searchParams.set("next", "elsewhere");
  expect(parseStairMindmapUrl(url.href)).toBeNull();
  url.hostname = "example.invalid";
  expect(isStairMindmapUrl(url.href)).toBe(false);
  for (const file of ["../notes.drawnix", "/notes.drawnix", "a\\notes.drawnix", "notes.md"]) {
    expect(stairMindmapUrl({ ...link, file })).toBeNull();
  }
});
