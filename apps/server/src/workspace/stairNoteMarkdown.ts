import type { StairQuote } from "@t3tools/contracts";
import { escapeMarkdownText as escapeMarkdown } from "@t3tools/shared/assistantCitations";

function quoteSource(source: StairQuote["source"]): string {
  switch (source.kind) {
    case "web": {
      const url = new URL(source.url).href.replace(/[<>]/g, encodeURIComponent);
      return `[${escapeMarkdown(source.title.trim().replace(/\s+/g, " ") || url)}](<${url}>)`;
    }
    case "chat":
      return escapeMarkdown(source.title.trim().replace(/\s+/g, " ") || source.threadId);
    case "file": {
      const file = escapeMarkdown(source.relativePath);
      switch (source.locator.kind) {
        case "pdf":
          return `${file} · ${escapeMarkdown(source.locator.pageLabel)}`;
        case "epub":
          return `${file} · ${escapeMarkdown(source.locator.title)}`;
        case "text":
          return source.locator.line === undefined ? file : `${file} · L${source.locator.line + 1}`;
      }
    }
  }
}

export function noteQuoteMarkdown(quote: StairQuote, newline = "\n"): string {
  const excerpt = quote.text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => `> ${escapeMarkdown(line)}`);
  return [...excerpt, ">", `> ${quoteSource(quote.source)}`].join(newline);
}

export function appendNoteMarkdown(contents: string, quote: StairQuote, requestId: string): string {
  const marker = `<!-- stair-note:${requestId} -->`;
  const lines = contents.split(/\r?\n/);
  if (lines.includes(marker)) return contents;
  const newline = contents.includes("\r\n") ? "\r\n" : "\n";
  const separator =
    contents && !contents.endsWith(newline + newline)
      ? contents.endsWith(newline)
        ? newline
        : newline + newline
      : "";
  return contents + separator + [noteQuoteMarkdown(quote, newline), "", marker, ""].join(newline);
}
