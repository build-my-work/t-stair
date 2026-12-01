import { DEFAULT_HOSTED_APP_URL } from "./connectAuth.ts";

const path = "/stair/mindmap";
const maxLinkLength = 2_048;

export interface StairMindmapLink {
  readonly repository: string;
  readonly projectPath: string;
  readonly file: string;
}

function portableRelativePath(value: string): boolean {
  return (
    value.length <= 1_024 &&
    !/[\\:\u0000-\u001f]/u.test(value) &&
    value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

function validLink(link: StairMindmapLink): boolean {
  return (
    portableRelativePath(link.repository) &&
    link.repository.includes("/") &&
    (link.projectPath === "" || portableRelativePath(link.projectPath)) &&
    portableRelativePath(link.file) &&
    /\.drawnix$/iu.test(link.file)
  );
}

function parseMindmapAddress(value: string): URL | null {
  const url = URL.parse(value);
  if (
    url === null ||
    url.origin !== DEFAULT_HOSTED_APP_URL ||
    url.pathname !== path ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return null;
  }
  return url;
}

export function isStairMindmapUrl(value: string): boolean {
  return parseMindmapAddress(value) !== null;
}

export function stairMindmapUrl(link: StairMindmapLink): string | null {
  if (!validLink(link)) return null;
  const url = new URL(path, DEFAULT_HOSTED_APP_URL);
  url.hash = new URLSearchParams({
    repository: link.repository,
    project: link.projectPath,
    file: link.file,
  }).toString();
  return url.href.length <= maxLinkLength ? url.href : null;
}

export function parseStairMindmapUrl(value: string): StairMindmapLink | null {
  if (value.length > maxLinkLength) return null;
  const url = parseMindmapAddress(value);
  if (url === null || url.search !== "") return null;
  const params = new URLSearchParams(url.hash.slice(1));
  const repository = params.get("repository");
  const projectPath = params.get("project");
  const file = params.get("file");
  if (params.size !== 3 || repository === null || projectPath === null || file === null)
    return null;
  const link = { repository, projectPath, file };
  return validLink(link) ? link : null;
}
