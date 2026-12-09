import { SkillMarketplaceError } from "@t3tools/contracts";
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- hash skill contents incrementally without copying them.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import { parse as parseYaml } from "yaml";

import { openZipArchive } from "../zipArchive.ts";
import { isGitMetadataName } from "../workspace/WorkspacePaths.ts";

const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 10_000;
export const MAX_SKILL_BYTES = 40 * 1024 * 1024;
export const MAX_SKILL_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_SKILL_FILES = 600;
export const INSTALL_RECORD = ".t-stair-install.json";

export interface SkillPackageFile {
  readonly path: string;
  readonly contents: Uint8Array;
  readonly executable: boolean;
}

export interface SkillPackageArchive {
  readonly files: ReadonlyArray<SkillPackageFile>;
  readonly links: ReadonlyArray<string>;
}

export function marketplaceError(detail: string, code?: SkillMarketplaceError["code"]) {
  return new SkillMarketplaceError({ detail, ...(code ? { code } : {}) });
}

export function isSafePackagePath(value: string): boolean {
  return (
    value.length <= 1024 &&
    value
      .split("/")
      .every(
        (part) =>
          part.length > 0 &&
          part.length <= 255 &&
          part !== "." &&
          part !== ".." &&
          !/[\\\x00-\x1f:<>|"*?]/.test(part) &&
          !/[. ]$/.test(part) &&
          !/^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
  );
}

export const readSkillBytes = Effect.fn("SkillMarketplace.readBytes")(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
  limit: number,
) {
  let size = 0;
  const chunks: Uint8Array[] = [];
  yield* Stream.runForEach(stream, (chunk) => {
    size += chunk.byteLength;
    if (size > limit) return Effect.fail(marketplaceError("Skill package exceeds the size limit."));
    chunks.push(chunk);
    return Effect.void;
  });
  return Buffer.concat(chunks, size);
});

export const readSkillArchive = Effect.fn("SkillMarketplace.readArchive")(
  function* (contents: Uint8Array) {
    const fileSystem = yield* FileSystem.FileSystem;
    const archivePath = yield* fileSystem.makeTempFileScoped({ prefix: "t3-skill-" });
    yield* fileSystem.writeFile(archivePath, contents);
    const archive = yield* openZipArchive(archivePath, (detail) => marketplaceError(detail));
    if (archive.entryCount > MAX_ARCHIVE_ENTRIES) {
      return yield* marketplaceError("Skill archive contains too many files.");
    }
    const files: SkillPackageFile[] = [];
    const links: string[] = [];
    const names = new Set<string>();
    let size = 0;
    for (;;) {
      const entry = yield* archive.next;
      if (!entry) break;
      const directory = entry.fileName.endsWith("/");
      const name = directory ? entry.fileName.slice(0, -1) : entry.fileName;
      const key = name.normalize("NFC").toLowerCase();
      if (!isSafePackagePath(name) || names.has(key)) {
        return yield* marketplaceError("Skill archive contains an invalid or duplicate path.");
      }
      names.add(key);
      if (directory) continue;
      const mode = entry.externalFileAttributes >>> 16;
      const type = mode & 0o170000;
      if (type === 0o120000) {
        links.push(name);
        continue;
      }
      if (type !== 0 && type !== 0o100000) {
        return yield* marketplaceError("Skill archive contains a special file.");
      }
      size += entry.uncompressedSize;
      if (size > MAX_ARCHIVE_BYTES) {
        return yield* marketplaceError("Skill archive expands beyond 100 MiB.");
      }
      const file = yield* Effect.scoped(
        archive.streamEntry(entry).pipe(
          Effect.flatMap((readable) =>
            readSkillBytes(
              NodeStream.fromReadable<Uint8Array, SkillMarketplaceError>({
                evaluate: () => readable,
                onError: () => marketplaceError("Could not read the skill archive."),
              }),
              entry.uncompressedSize,
            ),
          ),
        ),
      );
      if (file.byteLength !== entry.uncompressedSize || NodeZlib.crc32(file) !== entry.crc32) {
        return yield* marketplaceError("Skill archive checksum does not match its contents.");
      }
      files.push({ path: name, contents: file, executable: (mode & 0o111) !== 0 });
    }
    return { files, links } satisfies SkillPackageArchive;
  },
  Effect.scoped,
  Effect.catchTags({
    PlatformError: () => Effect.fail(marketplaceError("Could not open the skill archive.")),
  }),
);

export function hashSkillFiles(files: ReadonlyArray<SkillPackageFile>): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const file of files.toSorted((left, right) => left.path.localeCompare(right.path, "en"))) {
    hash.update(JSON.stringify([file.path, file.executable, file.contents.byteLength]));
    hash.update(file.contents);
  }
  return hash.digest("hex");
}

function skillSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function parseSkillHeader(markdown: string) {
  const yaml = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown)?.[1];
  if (yaml === undefined) throw marketplaceError("SKILL.md must have YAML frontmatter.");
  const header: unknown = parseYaml(yaml, { maxAliasCount: 0 });
  if (
    typeof header !== "object" ||
    header === null ||
    !("name" in header) ||
    typeof header.name !== "string" ||
    !skillSlug(header.name) ||
    !("description" in header) ||
    typeof header.description !== "string" ||
    !header.description.trim()
  ) {
    throw marketplaceError("SKILL.md must declare a name and description.");
  }
  return {
    name: header.name.trim().slice(0, 256),
    description: header.description.trim().slice(0, 2048),
  };
}

export interface SkillPackageCandidate {
  readonly directory: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly markdown: string;
  readonly files: ReadonlyArray<SkillPackageFile>;
}

export function selectSkillPackages(
  archive: SkillPackageArchive,
  options: {
    readonly base?: string;
    readonly name?: string;
    readonly directory?: string;
  },
): ReadonlyArray<SkillPackageCandidate> {
  const roots = archive.files
    .filter((file) => file.path === "SKILL.md" || file.path.endsWith("/SKILL.md"))
    .map((file) => ({ file, root: file.path.replace(/(?:\/)?SKILL\.md$/, "") }));
  const candidates: SkillPackageCandidate[] = [];
  let previewBytes = 0;
  for (const { file, root } of roots) {
    if (options.base && root !== options.base && !root.startsWith(options.base + "/")) continue;
    if (options.directory !== undefined && options.directory !== root) continue;
    const prefix = root ? root + "/" : "";
    const directoryName = skillSlug(root.split("/").at(-1) ?? "");
    const nested = roots.filter((entry) => entry.root !== root && entry.root.startsWith(prefix));
    const owns = (name: string) =>
      name.startsWith(prefix) && !nested.some((entry) => name.startsWith(entry.root + "/"));
    const markdown = new TextDecoder("utf-8", { fatal: true }).decode(file.contents);
    let header: ReturnType<typeof parseSkillHeader>;
    try {
      header = parseSkillHeader(markdown);
    } catch (error) {
      if (options.name && options.name !== directoryName) continue;
      throw error;
    }
    const slug = directoryName || skillSlug(header.name);
    if (options.name && options.name !== slug && options.name !== header.name) continue;
    if (archive.links.some((link) => link === root || root.startsWith(link + "/") || owns(link))) {
      throw marketplaceError("The selected skill contains a symbolic link.");
    }
    const files = archive.files
      .filter((entry) => owns(entry.path))
      .map((entry) => ({ ...entry, path: entry.path.slice(prefix.length) }))
      .filter((entry) => entry.path !== INSTALL_RECORD);
    if (
      root.split("/").some(isGitMetadataName) ||
      files.some((entry) => entry.path.split("/").some(isGitMetadataName))
    ) {
      throw marketplaceError("Skill packages cannot contain Git metadata.");
    }
    if (
      files.length > MAX_SKILL_FILES ||
      files.some((entry) => entry.contents.byteLength > MAX_SKILL_FILE_BYTES) ||
      files.reduce((size, entry) => size + entry.contents.byteLength, 0) > MAX_SKILL_BYTES
    ) {
      throw marketplaceError(
        "A skill can contain at most 600 files, 4 MiB per file and 40 MiB total.",
      );
    }
    previewBytes +=
      file.contents.byteLength + files.reduce((size, entry) => size + entry.path.length * 3, 0);
    if (
      file.contents.byteLength > 256 * 1024 ||
      previewBytes > 1024 * 1024 ||
      candidates.length >= 100
    ) {
      throw marketplaceError("Select a smaller skill directory to preview.");
    }
    candidates.push({ directory: root, slug, ...header, markdown, files });
  }
  if (candidates.length === 0) {
    throw marketplaceError("No matching SKILL.md was found in this package.");
  }
  return candidates;
}
