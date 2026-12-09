import { AuthSessionId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import { parseGitHubSkillUrl, searchSkillCatalog } from "./SkillCatalogs.ts";
import {
  inspectSkillInstallation,
  readSkillInstallations,
  removeSkillInstallation,
  resolveSkillDirectory,
  writeSkillInstallations,
} from "./SkillInstallations.ts";
import * as SkillMarketplace from "./SkillMarketplace.ts";
import { hashSkillFiles, selectSkillPackages, type SkillPackageFile } from "./SkillPackages.ts";

const example = "---\nname: example\ndescription: Example fixture\n---\nWrite a note.";
const packageFile = (path: string, contents: string, executable = false): SkillPackageFile => ({
  path,
  contents: new TextEncoder().encode(contents),
  executable,
});

// Each ZIP has one SKILL.md at its root. The third contains malformed frontmatter.
const rootSkillArchives = [
  "UEsDBBQAAAAIAAAAIQCi6udOQAAAAEcAAAAIAAAAU0tJTEwubWTT1dXlykvMTbVSSMwpyEjUzcsvSeVKSS1OLsosKMnMz7NSCE7MLchJhUgrFGdn5uRw6QI1hRdllgBFFUAa9LgAUEsBAhQDFAAAAAgAAAAhAKLq505AAAAARwAAAAgAAAAAAAAAAAAAAIABAAAAAFNLSUxMLm1kUEsFBgAAAAABAAEANgAAAGYAAAAAAA==",
  "UEsDBBQAAAAIAAAAIQCaREWfQQAAAEUAAAAIAAAAU0tJTEwubWTT1dXlykvMTbVSSEotSdTNyy9J5UpJLU4uyiwoyczPs1IITswtyEkFyyoUZ2fm5HDpArWEF2WWpCokKoDU63EBAFBLAQIUAxQAAAAIAAAAIQCaREWfQQAAAEUAAAAIAAAAAAAAAAAAAACAAQAAAABTS0lMTC5tZFBLBQYAAAAAAQABADYAAABnAAAAAAA=",
  "UEsDBBQAAAAIAAAAIQA70seLRQAAAEgAAAAIAAAAU0tJTEwubWQVy7ENgDAMBMDeU3iBZwAWoaAyiSVc4KDkkWB74PoDIGmHz7pZRTa6VB+lx8loOes6nuTujAK7ahD0m4JvLT3oavqfSV5QSwECFAMUAAAACAAAACEAO9LHi0UAAABIAAAACAAAAAAAAAAAAAAAgAEAAAAAU0tJTEwubWRQSwUGAAAAAAEAAQA2AAAAawAAAAAA",
] as const;

const makeMarketplace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const directory = path.join(home, ".agents", "skills");
  const owner = AuthSessionId.make("owner");
  const ids = [ProviderInstanceId.make("codex"), ProviderInstanceId.make("second-codex")];
  const target = { instanceId: ProviderInstanceId.make("codex") };
  const driverKind = ProviderDriverKind.make("codex");
  const providers = ids.map((instanceId): ProviderInstance => ({
    instanceId,
    driverKind,
    continuationIdentity: { driverKind, continuationKey: instanceId },
    displayName: undefined,
    enabled: true,
    skillDirectory: () => Effect.succeed(directory),
    get snapshot(): never {
      throw new Error("Unexpected provider snapshot probe.");
    },
    get orchestrationAdapter(): never {
      throw new Error("Unexpected provider session.");
    },
    get textGeneration(): never {
      throw new Error("Unexpected text generation.");
    },
  }));
  const invalidations: Array<
    Parameters<ProviderRegistry.ProviderRegistry["Service"]["invalidateWorkspaceSkillSnapshots"]>[0]
  > = [];
  const layer = SkillMarketplace.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.HomeDirectory, home),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die(new Error("Unexpected network request."))),
        ),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: (id) =>
            Effect.succeed(providers.find((provider) => provider.instanceId === id)),
          listInstances: Effect.succeed(providers),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          invalidateWorkspaceSkillSnapshots: (input) =>
            Effect.sync(() => {
              invalidations.push(input);
            }),
          refreshWorkspaceSnapshot: () => Effect.succeed([]),
        }),
        NodeCrypto.layer,
      ),
    ),
  );
  const marketplace = yield* SkillMarketplace.SkillMarketplace.pipe(Effect.provide(layer));
  const previewArchive = Effect.fn("SkillMarketplace.testPreviewArchive")(function* (
    base64: string,
  ) {
    const bytes = Buffer.from(base64, "base64");
    const upload = yield* marketplace.createUpload(owner, { target, sizeBytes: bytes.byteLength });
    const token = upload.relativeUrl.split("/").at(-1) ?? "";
    return yield* marketplace.upload(token, Stream.make(bytes));
  });
  return { marketplace, owner, target, ids, invalidations, previewArchive };
});

it("selects one GitHub skill and leaves unrelated nested files out of its package", () => {
  const files = [
    packageFile("review/SKILL.md", example.replace("name: example", "name: review")),
    packageFile("review/run.sh", "#!/bin/sh\n", true),
    packageFile("review/other/SKILL.md", example.replace("name: example", "name: other")),
    packageFile("upload/readme.md", "An unrelated file."),
  ];
  expect(
    selectSkillPackages({ files, links: ["upload/link"] }, { name: "review" })[0]?.files,
  ).toEqual([
    files[0] && { ...files[0], path: "SKILL.md" },
    files[1] && { ...files[1], path: "run.sh" },
  ]);
  expect(() => selectSkillPackages({ files, links: ["review/link"] }, { name: "review" })).toThrow(
    "symbolic link",
  );
});

it("parses a GitHub skill link and restricts the import to GitHub", () => {
  expect(
    parseGitHubSkillUrl("https://github.com/owner/repo/blob/feature/notes/skills/video/SKILL.md"),
  ).toEqual({ repository: "owner/repo", tree: ["feature", "notes", "skills", "video"] });
  expect(() => parseGitHubSkillUrl("https://github.com.example.org/owner/repo")).toThrow("GitHub");
  expect(() => parseGitHubSkillUrl("https://github.com/owner/repo/blob/main/README.md")).toThrow(
    "SKILL.md",
  );
});

it("rejects Git metadata in an imported skill", () => {
  const files = [
    packageFile("SKILL.md", example),
    packageFile("support/.GiT/description", "Fixture metadata"),
  ];
  expect(() => selectSkillPackages({ files, links: [] }, {})).toThrow(
    "Skill packages cannot contain Git metadata.",
  );
});

it.effect(
  "includes the upstream Video Notes skill once and avoids a request for one character",
  () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          urls.push(request.url);
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              skills: [
                { source: "Djcloveml/video-notes", skillId: "video-notes" },
                { source: "external.invalid", skillId: "other" },
              ],
            }),
          );
        }),
      );
      const featured = yield* searchSkillCatalog("skills-sh", "").pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      const short = yield* searchSkillCatalog("skills-sh", "a").pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(short).toEqual([]);
      expect(urls).toEqual(["https://skills.sh/api/skills/all-time/0"]);
      expect(featured.map((entry) => entry.source)).toEqual([
        {
          kind: "github",
          url: "https://github.com/Djcloveml/video-notes",
          skill: "video-notes",
        },
      ]);
    }),
);

it.layer(NodeServices.layer)("Skill installations", (it) => {
  it.effect(
    "keeps different root ZIPs separate and invalidates both agents sharing the directory",
    () =>
      Effect.gen(function* () {
        const h = yield* makeMarketplace;
        for (const [slug, archive] of [
          ["alpha-note", rootSkillArchives[0]],
          ["beta-note", rootSkillArchives[1]],
        ] as const) {
          const preview = yield* h.previewArchive(archive);
          expect(preview.candidates).toMatchObject([{ slug, replaces: false }]);
          yield* h.marketplace.install(h.owner, {
            target: h.target,
            token: preview.token,
            slugs: [slug],
            replace: false,
          });
        }
        const list = yield* h.marketplace.targets();
        const installed = list.targets[0]?.installed ?? [];
        expect(installed.map((entry) => entry.slug).toSorted()).toEqual([
          "alpha-note",
          "beta-note",
        ]);
        const first = installed.find((item) => item.slug === "alpha-note");
        if (!first || !list.targets[0]) throw new Error("Expected alpha-note to be installed.");
        yield* h.marketplace.uninstall({
          target: h.target,
          directory: list.targets[0].directory,
          slug: first.slug,
          contentHash: first.contentHash,
          discardChanges: false,
        });
        expect(h.invalidations).toEqual(Array.from({ length: 3 }, () => ({ instanceIds: h.ids })));
      }),
  );

  it.effect("returns a bounded import error for malformed frontmatter", () =>
    Effect.gen(function* () {
      const h = yield* makeMarketplace;
      const error = yield* h.previewArchive(rootSkillArchives[2]).pipe(Effect.flip);
      const response = SkillMarketplace.toPublicError(error);
      expect(response.detail).toBe("The skill package contains invalid UTF-8 or YAML frontmatter.");
      expect(JSON.stringify(response)).not.toContain("synthetic-audit-text");
    }),
  );

  it.effect(
    "preserves the current skill if it changed and requires explicit removal of local edits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const checkout = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const root = yield* resolveSkillDirectory(
          path.join(checkout, ".agents", "skills"),
          checkout,
        );
        const skillPath = path.join(root, "example", "SKILL.md");
        const files = [packageFile("SKILL.md", example)];
        const receipt = {
          slug: "example",
          name: "example",
          path: skillPath,
          source: "upload",
          originId: "upload:example",
          contentHash: hashSkillFiles(files),
        } as const;
        yield* writeSkillInstallations(root, [{ receipt, files, previousFingerprint: null }]);
        expect(yield* readSkillInstallations(root)).toEqual([receipt]);
        const previous = yield* inspectSkillInstallation(path.dirname(skillPath));
        yield* fs.writeFileString(skillPath, example + "\nLocally edited.");
        const update = yield* writeSkillInstallations(root, [
          {
            receipt,
            files,
            previousFingerprint: previous?.fingerprint ?? null,
          },
        ]).pipe(Effect.result);
        expect(update._tag).toBe("Failure");
        expect(yield* fs.readFileString(skillPath)).toContain("Locally edited.");

        const request = { directory: root, slug: receipt.slug, contentHash: receipt.contentHash };
        const remove = yield* removeSkillInstallation({ ...request, discardChanges: false }).pipe(
          Effect.result,
        );
        expect(remove._tag).toBe("Failure");
        if (remove._tag === "Failure") expect(remove.failure).toMatchObject({ code: "modified" });
        expect(yield* fs.exists(skillPath)).toBe(true);
        yield* removeSkillInstallation({ ...request, discardChanges: true });
        expect(yield* fs.exists(skillPath)).toBe(false);
        expect(yield* readSkillInstallations(root)).toEqual([]);
      }),
  );

  it.effect("rejects a skill directory escaping the selected checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkout = yield* fs.makeTempDirectoryScoped();
      const other = yield* fs.makeTempDirectoryScoped();
      const result = yield* resolveSkillDirectory(path.join(other, "skills"), checkout).pipe(
        Effect.result,
      );
      expect(result._tag).toBe("Failure");
    }),
  );
});
