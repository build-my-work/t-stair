import { webSelectionAnchorScript } from "@t3tools/shared/webTextFragments";
import { expect, it } from "vite-plus/test";
import { webQuotationUrl } from "./webQuotationUrl";

const readAnchor = new Function("range", `return (${webSelectionAnchorScript})(range);`);

function captureAnchor(markup: string): unknown {
  const container = document.createElement("div");
  container.innerHTML = markup;
  document.body.append(container);
  try {
    const range = document.createRange();
    range.selectNodeContents(container.querySelector("[data-quote]")!.firstChild!);
    return readAnchor(range);
  } finally {
    container.remove();
  }
}

it("reads neighboring text across inline wrappers around a quotation", () => {
  expect(
    captureAnchor(
      "<p><span>Second page evidence </span><strong><span data-quote>observation</span></strong><em> next to the target marker</em></p>",
    ),
  ).toEqual({ prefix: "Second page evidence", suffix: "next to the target marker" });
});

it("stops context at the enclosing block and a line break", () => {
  expect(
    captureAnchor(
      "<p>Previous paragraph</p><p><span data-quote>observation</span><br>Next line</p>",
    ),
  ).toBeUndefined();
});

it("drops incomplete words when the scan stops inside split inline text", () => {
  const splitWord = "<i>x</i>".repeat(80);
  expect(
    captureAnchor(
      `<p>${splitWord} trusted context <span data-quote>observation</span> another context ${splitWord}</p>`,
    ),
  ).toEqual({ prefix: "trusted context", suffix: "another context" });
});

it("keeps word-bounded Chinese context when clipping long text without spaces", () => {
  const sentence = "秋天的河岸留下了许多值得记住的故事";
  expect(
    captureAnchor(
      `<p>${sentence.repeat(8)}调查记录<span data-quote>证据</span>研究方法${sentence.repeat(8)}</p>`,
    ),
  ).toEqual({
    prefix: expect.stringMatching(/^.{1,68}调查记录$/u),
    suffix: expect.stringMatching(/^研究方法.{1,68}$/u),
  });
});

it("builds a range link for a long Chinese quotation without spaces", () => {
  const url = "https://example.org/report#chapter";
  const excerpt = `海岸记录${"秋天的河岸留下了许多值得记住的故事".repeat(32)}见档案末尾`;
  const fragment = new URL(webQuotationUrl({ url }, excerpt)).hash;
  expect(fragment.startsWith("#chapter:~:text=")).toBe(true);
  const [start, end] = decodeURIComponent(fragment.slice("#chapter:~:text=".length)).split(",");
  expect(start).toMatch(/^海岸记录.{1,68}$/u);
  expect(end).toMatch(/^.{1,67}见档案末尾$/u);
});
