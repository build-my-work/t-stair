import {
  SkillMarketplaceError,
  type SkillCatalogEntry,
  type SkillMarket,
  type SkillRemoteSource,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- compare a bounded ZIP member with its manifest checksum.
import * as NodeCrypto from "node:crypto";

import {
  marketplaceError,
  readSkillArchive,
  readSkillBytes,
  type SkillPackageArchive,
} from "./SkillPackages.ts";

const EDUHUB_URL = "https://eduhub.deeptutor.info";
const GITHUB_REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const EDUHUB_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA_PATTERN = /^[a-f0-9]{40}$/;
const MAX_REMOTE_ARCHIVE_BYTES = 20 * 1024 * 1024;
const MAX_REMOTE_JSON_BYTES = 2 * 1024 * 1024;
const isSkillMarketplaceError = Schema.is(SkillMarketplaceError);

const videoNotes = {
  id: "djcloveml/video-notes/video-notes",
  name: "video-notes",
  description: "Turn existing YouTube or Bilibili captions into notes.",
  url: "https://github.com/Djcloveml/video-notes",
  source: {
    kind: "github",
    url: "https://github.com/Djcloveml/video-notes",
    skill: "video-notes",
  },
} satisfies SkillCatalogEntry;

const fetchBytes = Effect.fn("SkillMarketplace.fetchBytes")(
  function* (url: string, limit: number, accept: string) {
    const http = yield* HttpClient.HttpClient;
    const response = yield* http.get(url, {
      headers: { accept, "user-agent": "T-Stair/Skills" },
    });
    if (response.status < 200 || response.status >= 300) {
      return yield* marketplaceError(new URL(url).hostname + ": HTTP " + response.status);
    }
    return yield* readSkillBytes(response.stream, limit);
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.timeout("25 seconds"),
);

const fetchJson = Effect.fn("SkillMarketplace.fetchJson")(function* <A, I>(
  url: string,
  schema: Schema.Codec<A, I>,
) {
  const bytes = yield* fetchBytes(url, MAX_REMOTE_JSON_BYTES, "application/json");
  return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(bytes.toString("utf8"));
});

const SkillsShEntry = Schema.Struct({
  source: Schema.String,
  skillId: Schema.String,
  name: Schema.optionalKey(Schema.String),
});

const EduHubEntry = Schema.Struct({
  slug: Schema.String,
  displayName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  version: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeEduHubEntry = Schema.decodeUnknownOption(EduHubEntry);
const decodeSkillsShEntry = Schema.decodeUnknownOption(SkillsShEntry);

export const searchSkillCatalog = Effect.fn("SkillMarketplace.searchCatalog")(function* (
  market: SkillMarket,
  query: string,
) {
  const text = query.trim();
  if (market === "eduhub") {
    const key = text ? "results" : "skills";
    const url = text
      ? EDUHUB_URL + "/api/v1/search?limit=40&q=" + encodeURIComponent(text)
      : EDUHUB_URL + "/api/v1/skills?limit=40";
    const data = yield* fetchJson(url, Schema.Struct({ [key]: Schema.Array(Schema.Unknown) }));
    return (data[key] ?? [])
      .flatMap((row): ReadonlyArray<SkillCatalogEntry> => {
        const parsed = decodeEduHubEntry(row);
        if (Option.isNone(parsed) || !EDUHUB_SLUG_PATTERN.test(parsed.value.slug)) return [];
        const entry = parsed.value;
        return [
          {
            id: "eduhub:" + entry.slug,
            name: (entry.displayName || entry.slug).slice(0, 256),
            description: (entry.summary || "").slice(0, 2048),
            url: EDUHUB_URL + "/skills/" + entry.slug,
            source: {
              kind: "eduhub",
              slug: entry.slug,
              ...(entry.version ? { version: entry.version } : {}),
            },
          },
        ];
      })
      .slice(0, 40);
  }
  if (text.length === 1) return [];
  const url = text
    ? "https://skills.sh/api/search?limit=40&q=" + encodeURIComponent(text)
    : "https://skills.sh/api/skills/all-time/0";
  const data = yield* fetchJson(url, Schema.Struct({ skills: Schema.Array(Schema.Unknown) }));
  const entries = data.skills.flatMap((row): ReadonlyArray<SkillCatalogEntry> => {
    const parsed = decodeSkillsShEntry(row);
    if (Option.isNone(parsed)) return [];
    const entry = parsed.value;
    if (!GITHUB_REPO_PATTERN.test(entry.source) || !entry.skillId || entry.skillId.length > 256)
      return [];
    const id = entry.source.toLowerCase() + "/" + entry.skillId;
    return [
      {
        id,
        name: (entry.name || entry.skillId).slice(0, 256),
        description: entry.source,
        url: "https://skills.sh/" + entry.source + "/" + encodeURIComponent(entry.skillId),
        source: { kind: "github", url: "https://github.com/" + entry.source, skill: entry.skillId },
      },
    ];
  });
  return (
    text ? entries : [videoNotes, ...entries.filter((entry) => entry.id !== videoNotes.id)]
  ).slice(0, 40);
});

export interface ResolvedSkillSource {
  readonly archive: SkillPackageArchive;
  readonly kind: SkillRemoteSource["kind"] | "upload";
  readonly origin: string;
  readonly url?: string;
  readonly revision?: string;
  readonly update?: SkillRemoteSource;
  readonly base?: string;
  readonly name?: string;
  readonly directory?: string;
}

export function parseGitHubSkillUrl(input: string) {
  const url = URL.parse(input);
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.hostname !== "github.com" ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw marketplaceError("Enter a public GitHub repository or skill directory URL.");
  }
  let parts: string[];
  try {
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw marketplaceError("Enter a valid GitHub repository or skill directory URL.");
  }
  const owner = parts[0];
  const repository = parts[1]?.replace(/\.git$/, "");
  const kind = parts[2];
  const tree = parts.slice(3);
  if (
    !owner ||
    !repository ||
    !GITHUB_REPO_PATTERN.test(owner + "/" + repository) ||
    parts.some((part) => part === "." || part === ".." || /[/\\\x00-\x1f]/.test(part)) ||
    (kind !== undefined && kind !== "tree" && kind !== "blob")
  ) {
    throw marketplaceError("Enter a valid GitHub repository or skill directory URL.");
  }
  if (kind === "blob" && tree.pop() !== "SKILL.md") {
    throw marketplaceError("A GitHub file URL must point to SKILL.md.");
  }
  if (kind !== undefined && tree.length === 0) {
    throw marketplaceError("GitHub URL is missing a branch or commit.");
  }
  return { repository: owner + "/" + repository, tree };
}

const archiveFromUrl = Effect.fn("SkillMarketplace.fetchArchive")(function* (url: string) {
  const bytes = yield* fetchBytes(url, MAX_REMOTE_ARCHIVE_BYTES, "application/zip");
  return yield* readSkillArchive(bytes);
});

const resolveEduHub = Effect.fn("SkillMarketplace.resolveEduHub")(function* (
  source: Extract<SkillRemoteSource, { kind: "eduhub" }>,
) {
  const query = new URLSearchParams({ files: "true" });
  if (source.version) query.set("version", source.version);
  const detail = yield* fetchJson(
    EDUHUB_URL + "/api/v1/skills/" + source.slug + "?" + query,
    Schema.Struct({
      latestVersion: Schema.optionalKey(Schema.Struct({ version: Schema.String })),
      files: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          size: Schema.Number,
          sha256: Schema.String,
        }),
      ),
    }),
  );
  const revision = source.version ?? detail.latestVersion?.version;
  if (!revision) return yield* marketplaceError("EduHub package does not declare a version.");
  const url =
    EDUHUB_URL +
    "/api/v1/download?" +
    new URLSearchParams({ slug: source.slug, version: revision });
  const archive = yield* archiveFromUrl(url);
  const manifest = new Map(detail.files.map((file) => [file.path, file]));
  if (
    archive.links.length ||
    archive.files.length !== manifest.size ||
    archive.files.some((file) => {
      const expected = manifest.get(file.path);
      return (
        !expected ||
        expected.size !== file.contents.byteLength ||
        expected.sha256 !== NodeCrypto.createHash("sha256").update(file.contents).digest("hex")
      );
    })
  ) {
    return yield* marketplaceError("EduHub package does not match its manifest.");
  }
  return {
    archive,
    kind: "eduhub",
    origin: "eduhub:" + source.slug,
    url: EDUHUB_URL + "/skills/" + source.slug,
    revision,
    update: { kind: "eduhub", slug: source.slug },
  } satisfies ResolvedSkillSource;
});

const resolveGitHub = Effect.fn("SkillMarketplace.resolveGitHub")(function* (
  source: Extract<SkillRemoteSource, { kind: "github" }>,
) {
  const { repository, tree } = yield* Effect.try({
    try: () => parseGitHubSkillUrl(source.url),
    catch: (cause) =>
      isSkillMarketplaceError(cause) ? cause : marketplaceError("Invalid GitHub URL."),
  });
  const api = "https://api.github.com/repos/" + repository;
  const getCommit = (ref: string) =>
    fetchJson(
      api + "/commits/" + encodeURIComponent(ref),
      Schema.Struct({ sha: Schema.String.check(Schema.isPattern(SHA_PATTERN)) }),
    );
  let branch = "";
  let base = "";
  let revision = "";
  if (!tree.length) {
    const repo = yield* fetchJson(api, Schema.Struct({ default_branch: Schema.String }));
    branch = repo.default_branch;
    revision = (yield* getCommit(branch)).sha;
  } else {
    // Refs can contain slashes. Resolve the longest ref before interpreting the rest as a directory.
    for (let index = Math.min(tree.length, 12); index > 0; index--) {
      const ref = tree.slice(0, index).join("/");
      const commit = yield* getCommit(ref).pipe(
        Effect.catchTags({
          SkillMarketplaceError: (error) =>
            /HTTP (404|422)$/.test(error.detail) ? Effect.succeed(null) : Effect.fail(error),
        }),
      );
      if (!commit) continue;
      branch = ref;
      base = tree.slice(index).join("/");
      revision = commit.sha;
      break;
    }
  }
  if (!revision) return yield* marketplaceError("GitHub revision was not found.");
  const archive = yield* archiveFromUrl(
    "https://codeload.github.com/" + repository + "/zip/" + revision,
  );
  const anchored = [...archive.files.map((file) => file.path), ...archive.links];
  const prefix = anchored[0]?.split("/")[0] + "/";
  if (anchored.some((path) => !path.startsWith(prefix))) {
    return yield* marketplaceError("GitHub archive has an unexpected root.");
  }
  const url = "https://github.com/" + repository;
  return {
    archive: {
      files: archive.files.map((file) => ({ ...file, path: file.path.slice(prefix.length) })),
      links: archive.links.map((path) => path.slice(prefix.length)),
    },
    kind: "github",
    origin: "github:" + repository.toLowerCase(),
    url,
    revision,
    base,
    ...(source.skill ? { name: source.skill } : {}),
    ...(source.skillPath !== undefined ? { directory: source.skillPath } : {}),
    update: {
      kind: "github",
      url: url + "/tree/" + branch.split("/").map(encodeURIComponent).join("/"),
    },
  } satisfies ResolvedSkillSource;
});

export const resolveSkillSource = Effect.fn("SkillMarketplace.resolveSource")(function* (
  source: SkillRemoteSource,
) {
  return yield* source.kind === "github" ? resolveGitHub(source) : resolveEduHub(source);
}, Effect.timeout("40 seconds"));
