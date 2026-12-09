import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";

import {
  ProjectFaviconPath,
  ReceivedProjectIcon,
  parseNotionProjectPageLink,
  NotionProjectPageUrl,
} from "./project.ts";

describe("Notion project page links", () => {
  const pageId = "0123456789abcdef0123456789abcdef";

  it("takes the page from a full link and suggests its title", () => {
    const url = `https://team.notion.site/Reading-Notes-${pageId}`;
    expect(parseNotionProjectPageLink(`${url}?pvs=4#block`)).toEqual({
      url,
      suggestedTitle: "Reading Notes",
      pageId,
    });
    expect(
      parseNotionProjectPageLink(`https://www.notion.so/${pageId}`)?.suggestedTitle,
    ).toBeNull();
  });

  it("rejects foreign hosts and Notion links that peek at a different page", () => {
    const valid = Schema.is(NotionProjectPageUrl);
    expect(valid(`https://notion.so.example/${pageId}`)).toBe(false);
    expect(valid(`https://www.notion.so/${pageId}?p=${pageId}`)).toBe(false);
    expect(valid(`https://www.notion.so/${pageId}`)).toBe(true);
  });
});

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

effectIt.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath("brand/icon.svg"), "brand/icon.svg");
    assert.strictEqual(
      yield* decodeFaviconPath("Resources/AppIcon.icns"),
      "Resources/AppIcon.icns",
    );
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
  }),
);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

effectIt.effect("an icon kind from a newer server shows the default icon", () =>
  Effect.gen(function* () {
    assert.isNull(yield* decodeReceivedIcon({ kind: "image", url: "https://example.com/a.png" }));
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      projectIcon: { kind: "image", url: "https://example.com/a.png" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.isNull(shell.projectIcon);
    const broken = yield* Effect.exit(decodeReceivedIcon({ kind: "emoji" }));
    assert.strictEqual(broken._tag, "Failure");
  }),
);
