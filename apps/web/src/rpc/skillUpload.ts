import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  SKILL_PACKAGE_UPLOAD_LIMIT,
  SKILL_PACKAGE_UPLOAD_PATH,
  SkillPreview,
  SkillMarketplaceError,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { readPreparedConnection } from "../state/session";

const decodePreview = Schema.decodeUnknownSync(SkillPreview);

export async function skillArchiveFromFolder(files: ReadonlyArray<File>): Promise<Blob> {
  if (
    !files.length ||
    files.length > 10_000 ||
    files.reduce((total, file) => total + file.size, 0) > SKILL_PACKAGE_UPLOAD_LIMIT
  ) {
    throw new SkillMarketplaceError({ detail: "Select a skill folder of at most 8 MiB." });
  }
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  for (const file of files) {
    zip.file(file.webkitRelativePath || file.name, await file.arrayBuffer());
  }
  return zip.generateAsync({ type: "blob" });
}

export async function uploadSkillArchive(
  environmentId: EnvironmentId,
  relativeUrl: string,
  archive: Blob,
): Promise<SkillPreview> {
  const connection = readPreparedConnection(environmentId);
  const url =
    connection && relativeUrl.startsWith(SKILL_PACKAGE_UPLOAD_PATH + "/")
      ? resolveAssetUrl(connection.httpBaseUrl, relativeUrl)
      : null;
  if (!url) throw new SkillMarketplaceError({ detail: "The environment is not connected." });
  const response = await fetch(url, {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
    body: archive,
    headers: { "Content-Type": "application/zip" },
  });
  if (!response.ok) {
    throw new SkillMarketplaceError({ detail: (await response.text()).slice(0, 1024) });
  }
  return decodePreview(await response.json());
}
