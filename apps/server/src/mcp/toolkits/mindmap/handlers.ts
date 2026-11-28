// @effect-diagnostics nodeBuiltinImport:off - Approval state binds the exact batch to its answer.
import * as NodeCrypto from "node:crypto";
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as MindmapFiles from "../../../project/MindmapFiles.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller, unavailable } from "../../threadAccess.ts";
import { MindmapToolkit } from "./tools.ts";

const encodeApproval = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const approveMindmapWrite = Effect.fn("mcp.approveMindmapWrite")(function* (
  action: "create" | "update",
  input: { readonly relativePath: string },
) {
  const caller = yield* loadCaller();
  if (!caller.scope.thread || caller.limits.interactionMode === "plan") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This thread can read Drawnix files. Writing requires an active execution turn.",
    });
  }
  if (
    caller.limits.runtimeMode !== "full-access" &&
    caller.limits.runtimeMode !== "auto-accept-edits"
  ) {
    const digestInput = yield* encodeApproval([caller.scope.thread.threadId, action, input]).pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The Drawnix edit could not be prepared for approval.",
          }),
      ),
    );
    const digest = NodeCrypto.createHash("sha256").update(digestInput).digest("hex");
    const answer = yield* McpClientInput.askApproval({
      key: "mindmap-write",
      state: `mindmap=${digest}`,
      message: `Allow this thread to ${action} the Drawnix file ${input.relativePath}?`,
    });
    if (answer !== "accepted") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "The mind map write needs the user's approval.",
      });
    }
  }
  return caller.scope.thread.threadId;
});

const mindmapFailure = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

export const layer = McpToolAccess.toLayer(MindmapToolkit, {
  mindmap_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (!scope.thread) return yield* unavailable();
      const files = yield* MindmapFiles.MindmapFiles;
      return yield* files
        .read({ ...input, threadId: scope.thread.threadId })
        .pipe(Effect.mapError(mindmapFailure));
    }),
  ),
  mindmap_create: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* approveMindmapWrite("create", input);
      const files = yield* MindmapFiles.MindmapFiles;
      const saved = yield* files
        .create({ ...input, threadId })
        .pipe(Effect.mapError(mindmapFailure));
      const href = saved.relativePath.split(/[/\\]/).map(encodeURIComponent).join("/");
      return { ...saved, fileLink: `[Open Drawnix board](<./${href}>)` };
    }),
  ),
  mindmap_update: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const threadId = yield* approveMindmapWrite("update", input);
      const files = yield* MindmapFiles.MindmapFiles;
      return yield* files.update({ ...input, threadId }).pipe(Effect.mapError(mindmapFailure));
    }),
  ),
});
