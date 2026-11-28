import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as MindmapFiles from "../../../project/MindmapFiles.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const MindmapPath = TrimmedNonEmptyString.check(Schema.isMaxLength(1_024));
const MindmapTopic = TrimmedNonEmptyString.check(Schema.isMaxLength(2_000));
const MindmapMarkdown = TrimmedNonEmptyString.check(Schema.isMaxLength(64_000));
interface MindmapOutlineNode {
  readonly id: string;
  readonly topic: string;
  readonly note?: string;
  readonly children: ReadonlyArray<MindmapOutlineNode>;
}
const MindmapOutlineNode = Schema.Struct({
  id: Schema.String,
  topic: Schema.String,
  note: Schema.optionalKey(Schema.String),
  children: Schema.Array(
    Schema.suspend((): Schema.Codec<MindmapOutlineNode> => MindmapOutlineNode),
  ),
});
const mindmapTool = {
  success: Schema.Struct({
    relativePath: Schema.String,
    revision: Schema.String,
    roots: Schema.Array(MindmapOutlineNode),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
    MindmapFiles.MindmapFiles,
  ],
};

const MindmapReadTool = Tool.make("mindmap_read", {
  ...mindmapTool,
  description:
    "Read the saved Drawnix outline, node IDs, notes, and revision at a .drawnix path in this thread's workspace.",
  parameters: Schema.Struct({ relativePath: MindmapPath }),
})
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MindmapCreateTool = Tool.make("mindmap_create", {
  ...mindmapTool,
  description:
    "Create a new Drawnix mind map from Markdown at the .drawnix path the user gave or confirmed. An existing file will not be overwritten. Include the returned fileLink in your reply so the user can open the board.",
  parameters: Schema.Struct({ relativePath: MindmapPath, markdown: MindmapMarkdown }),
  success: mindmapTool.success.mapFields((fields) => ({ ...fields, fileLink: Schema.String })),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const MindmapUpdateTool = Tool.make("mindmap_update", {
  ...mindmapTool,
  description:
    "Apply a batch of edits to a saved Drawnix file. First use mindmap_read for its revision and node IDs. Set an empty note to remove it. The batch saves only if every edit succeeds.",
  parameters: Schema.Struct({
    relativePath: MindmapPath,
    revision: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    operations: Schema.Array(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal("populate_empty"), markdown: MindmapMarkdown }),
        Schema.Struct({
          type: Schema.Literal("insert_child"),
          parentId: MindmapTopic,
          topic: MindmapTopic,
        }),
        Schema.Struct({
          type: Schema.Literal("insert_sibling"),
          nodeId: MindmapTopic,
          topic: MindmapTopic,
        }),
        Schema.Struct({
          type: Schema.Literal("set_topic"),
          nodeId: MindmapTopic,
          topic: MindmapTopic,
        }),
        Schema.Struct({
          type: Schema.Literal("set_note"),
          nodeId: MindmapTopic,
          note: Schema.String.check(Schema.isMaxLength(8_000)),
        }),
      ]),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  }),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const MindmapToolkit = Toolkit.make(MindmapReadTool, MindmapCreateTool, MindmapUpdateTool);
