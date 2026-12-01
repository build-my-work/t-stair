import type { ScopedThreadRef } from "@t3tools/contracts";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";

import { canOpenLinksInApp } from "./browserLinkTarget";
import { openUrlInPreview, type OpenPreviewMutation } from "./openFileInPreview";

export async function openProjectNotionPage(input: {
  readonly threadRef: ScopedThreadRef;
  readonly url: string;
  readonly openPreview: OpenPreviewMutation;
  readonly onOpened?: () => Promise<void>;
}): Promise<void> {
  if (!canOpenLinksInApp(input.threadRef)) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Browser is unavailable for this thread.")),
      }),
    );
    return;
  }

  const result = await openUrlInPreview(input);
  if (result._tag === "Success") {
    await input.onOpened?.();
    return;
  }
  if (isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Could not open the Notion page")),
      description:
        (error instanceof Error ? errorDisplayMessage(error, m) : null) ??
        m(msg("An error occurred.")),
    }),
  );
}
