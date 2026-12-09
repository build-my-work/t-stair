import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  resolveProviderSkillsForCwd,
  resolveProviderSkillSourceKind,
} from "@t3tools/client-runtime/providerSkills";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  SKILL_PACKAGE_UPLOAD_LIMIT,
  SkillMarketplaceError,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type SkillCatalogEntry,
  type SkillCheckout,
  type SkillInstallTarget,
  type SkillManagedInstallation,
  type SkillMarket,
  type SkillPreview,
  type SkillPreviewInput,
  type SkillTargetOptions,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { T, Var, msg, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useProviderWorkspaceSnapshotRefresh } from "../chat/useProviderWorkspaceSnapshotRefresh";
import { skillArchiveFromFolder, uploadSkillArchive } from "../../rpc/skillUpload";
import { useProjects, useThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { formatProviderDriverKindLabel } from "../../providerModels";
import { skillCatalogQuery, skillCommands, skillTargetsQuery } from "../../state/skillMarketplace";
import { useAtomCommand } from "../../state/use-atom-command";
import { SkillPackageDialog, SkillUninstallDialog } from "./SkillPackageDialog";

const sourceLabels = {
  app: msg("Plugin"),
  repo: msg("Project"),
  project: msg("Project"),
  personal: msg("Personal"),
  system: msg("System"),
  other: msg("Agent"),
};
const isSkillError = Schema.is(SkillMarketplaceError);

type Target = SkillTargetOptions["targets"][number];

function agentName(agent: ServerProvider | undefined): string {
  return agent ? (agent.displayName ?? formatProviderDriverKindLabel(agent.driver)) : "";
}

function previewCommandValue<A>(result: AtomCommandResult<A, unknown>): A {
  if (result._tag === "Failure") {
    throw Option.getOrUndefined(Cause.findErrorOption(result.cause)) ?? result.cause;
  }
  return result.value;
}

function skillPathKey(path: string) {
  return path
    .replaceAll("\\", "/")
    .replace(/\/SKILL\.md$/i, "")
    .normalize("NFC");
}

function matchesCatalog(entry: SkillCatalogEntry, installation: SkillManagedInstallation) {
  if (entry.source.kind === "eduhub") {
    return installation.originId.startsWith("eduhub:" + entry.source.slug + ":");
  }
  const repository = new URL(entry.source.url).pathname.slice(1).toLowerCase();
  return (
    installation.originId.startsWith("github:" + repository + ":") &&
    (entry.source.skill === undefined ||
      [installation.name, installation.slug, installation.originId.split("/").at(-1)].includes(
        entry.source.skill,
      ))
  );
}

function useSkillCheckouts(environmentId: EnvironmentId) {
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId && !project.archivedAt && !project.isScratch,
  );
  const threads = useThreadShells();
  const options: Array<{ key: string; title: string; path: string; checkout: SkillCheckout }> =
    projects.map((project) => ({
      key: "project:" + project.id,
      title: project.title,
      path: project.workspaceRoot,
      checkout: { projectId: project.id },
    }));
  const seen = new Set(options.map((option) => option.path));
  const projectsById = new Map(projects.map((project) => [project.id, project]));
  for (const thread of threads) {
    const project = projectsById.get(thread.projectId);
    if (
      !project ||
      !thread.worktreePath ||
      thread.environmentId !== environmentId ||
      seen.has(thread.worktreePath)
    )
      continue;
    seen.add(thread.worktreePath);
    options.push({
      key: "thread:" + thread.id,
      title: project.title + " · " + (thread.branch ?? thread.title),
      path: thread.worktreePath,
      checkout: { projectId: project.id, threadId: thread.id },
    });
  }
  return options;
}

function InstalledSkills(props: {
  readonly provider: ServerProvider | undefined;
  readonly cwd: string | null;
  readonly target: Target | undefined;
  readonly scanning: boolean;
  readonly canEdit: boolean;
  readonly onUpdate: (installation: SkillManagedInstallation) => void;
  readonly onRemove: (installation: SkillManagedInstallation) => void;
}) {
  const m = useMessages();
  const discovered = props.provider ? resolveProviderSkillsForCwd(props.provider, props.cwd) : [];
  const managed = props.target?.installed ?? [];
  const managedByPath = new Map(
    managed.map((installation) => [skillPathKey(installation.path), installation]),
  );
  const discoveredPaths = new Set<string>();
  const rows = discovered.map((skill) => {
    const key = skillPathKey(skill.path);
    discoveredPaths.add(key);
    return {
      path: skill.path,
      name: skill.displayName ?? skill.name,
      description: skill.description ?? "",
      source: m(sourceLabels[resolveProviderSkillSourceKind(skill)]),
      status: m(
        skill.enabled
          ? skill.userInvocable === false
            ? msg("Agent only")
            : msg("Enabled")
          : msg("Disabled"),
      ),
      installation: managedByPath.get(key),
    };
  });
  for (const installation of managed) {
    if (discoveredPaths.has(skillPathKey(installation.path))) continue;
    rows.push({
      path: installation.path,
      name: installation.name,
      description: "",
      source: installation.source === "upload" ? m(msg("Local import")) : installation.source,
      status: m(msg("Installed, waiting for agent discovery")),
      installation,
    });
  }

  if (!rows.length) {
    return (
      <p className="py-6 text-sm text-muted-foreground">
        {props.scanning ? (
          <T>Scanning agent skills…</T>
        ) : (
          <T>No skills reported by this agent in this scope.</T>
        )}
      </p>
    );
  }

  return (
    <ul className="divide-y rounded-md border">
      {rows.map(({ path, name, description, source, status, installation }) => (
        <li key={path} className="flex flex-wrap items-start justify-between gap-3 p-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-medium">{name}</span>
              <span className="text-xs text-muted-foreground">
                {source} · {status}
              </span>
            </div>
            {description ? (
              <p className="wrap-anywhere text-sm text-muted-foreground">{description}</p>
            ) : null}
            <p className="wrap-anywhere font-mono text-xs text-muted-foreground">
              {path}
              {installation?.revision ? " · " + installation.revision.slice(0, 12) : ""}
            </p>
          </div>
          {installation && props.canEdit ? (
            <div className="flex gap-2">
              {installation.update ? (
                <Button size="sm" variant="outline" onClick={() => props.onUpdate(installation)}>
                  <T>Check for update</T>
                </Button>
              ) : null}
              <Button size="sm" variant="outline" onClick={() => props.onRemove(installation)}>
                <T>Uninstall</T>
              </Button>
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function Marketplace(props: {
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly targets: ReadonlyArray<Target>;
  readonly selectedInstance: ProviderInstanceId | undefined;
  readonly canEdit: boolean;
  readonly onPreview: (target: ProviderInstanceId, source: SkillPreviewInput["source"]) => void;
  readonly onUpload: (files: ReadonlyArray<File>, folder: boolean) => void;
}) {
  const gt = useGT();
  const [market, setMarket] = useState<SkillMarket>("skills-sh");
  const [query, setQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [github, setGithub] = useState("");
  const zipInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const catalog = skillCatalogQuery({
    environmentId: props.environmentId,
    input: { market, query: submittedQuery },
  });
  const result = useAtomValue(catalog);
  const refresh = useAtomRefresh(catalog);
  const entries = AsyncResult.getOrElse(result, () => []);
  const canImport = props.canEdit && props.selectedInstance !== undefined;

  function selectLocalPackage(input: HTMLInputElement, folder: boolean) {
    const files = [...(input.files ?? [])];
    input.value = "";
    if (files.length) props.onUpload(files, folder);
  }

  return (
    <div className="space-y-4">
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (submittedQuery === query.trim()) refresh();
          else setSubmittedQuery(query.trim());
        }}
      >
        <Select
          value={market}
          onValueChange={(value) => {
            if (value === "skills-sh" || value === "eduhub") setMarket(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt("Skill catalog")}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="skills-sh">skills.sh</SelectItem>
            <SelectItem value="eduhub">EduHub</SelectItem>
          </SelectPopup>
        </Select>
        <Input
          className="min-w-40 flex-1"
          value={query}
          maxLength={200}
          aria-label={gt("Search skills")}
          placeholder={gt("Search skills")}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setQuery(value);
            if (!value.trim()) setSubmittedQuery("");
          }}
        />
        <Button type="submit" variant="outline">
          <T>Search</T>
        </Button>
      </form>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (props.selectedInstance && props.canEdit && github.trim()) {
            props.onPreview(props.selectedInstance, { kind: "github", url: github.trim() });
          }
        }}
      >
        <Input
          className="min-w-40 flex-1"
          value={github}
          disabled={!canImport}
          placeholder={gt("GitHub repository or skill URL")}
          aria-label={gt("GitHub repository or skill URL")}
          maxLength={4096}
          onChange={(event) => setGithub(event.currentTarget.value)}
        />
        <Button type="submit" variant="outline" disabled={!canImport || !github.trim()}>
          <T>Preview import</T>
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={!canImport}
          onClick={() => zipInput.current?.click()}
        >
          <T>Import ZIP</T>
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={!canImport}
          onClick={() => folderInput.current?.click()}
        >
          <T>Import folder</T>
        </Button>
        <input
          type="file"
          accept=".zip,application/zip"
          hidden
          ref={zipInput}
          onChange={(event) => selectLocalPackage(event.currentTarget, false)}
        />
        <input
          type="file"
          {...{ webkitdirectory: "" }}
          multiple
          hidden
          ref={folderInput}
          onChange={(event) => selectLocalPackage(event.currentTarget, true)}
        />
      </form>
      {result._tag === "Failure" ? (
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm text-destructive" role="alert">
            <T>Could not load this catalog.</T>
          </p>
          <Button variant="outline" size="sm" onClick={refresh}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}
      {entries.length ? (
        <ul className="divide-y rounded-md border">
          {entries.map((entry) => (
            <li key={entry.id} className="space-y-2 p-3">
              <div className="min-w-0">
                <a
                  href={entry.url}
                  target="_blank"
                  rel="noreferrer"
                  className="wrap-anywhere text-sm font-medium hover:underline"
                >
                  {entry.name}
                </a>
                <p className="wrap-anywhere text-xs text-muted-foreground">{entry.description}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {props.targets.map((target) => {
                  const provider = props.providers.find(
                    (entry) => entry.instanceId === target.instanceId,
                  );
                  const name = agentName(provider);
                  if (!name) return null;
                  const installed = target.installed.some((installation) =>
                    matchesCatalog(entry, installation),
                  );
                  return installed ? (
                    <span
                      key={target.instanceId}
                      className="place-self-center text-xs text-muted-foreground"
                    >
                      <T>
                        Installed for <Var>{name}</Var>
                      </T>
                    </span>
                  ) : (
                    <Button
                      key={target.instanceId}
                      size="sm"
                      variant="outline"
                      disabled={!props.canEdit}
                      onClick={() => props.onPreview(target.instanceId, entry.source)}
                    >
                      <T>
                        Install for <Var>{name}</Var>
                      </T>
                    </Button>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
      ) : result._tag !== "Failure" ? (
        <p className="py-3 text-sm text-muted-foreground">
          {result.waiting ? (
            <T>Loading catalog…</T>
          ) : market === "skills-sh" && submittedQuery.length === 1 ? (
            <T>Enter at least two characters.</T>
          ) : (
            <T>No skills found.</T>
          )}
        </p>
      ) : null}
    </div>
  );
}

export function SkillsSettingsPanel({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const options = useSkillCheckouts(environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const [tab, setTab] = useState<"installed" | "marketplace">("installed");
  const [checkoutKey, setCheckoutKey] = useState("personal");
  const [instanceId, setInstanceId] = useState<ProviderInstanceId>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<{ target: SkillInstallTarget; data: SkillPreview } | null>(
    null,
  );
  const [removal, setRemoval] = useState<{
    target: SkillInstallTarget;
    directory: string;
    installation: SkillManagedInstallation;
  } | null>(null);
  const selectedCheckout = options.find((entry) => entry.key === checkoutKey);
  const checkout = selectedCheckout?.checkout;
  const provider = providers.find((entry) => entry.instanceId === instanceId) ?? providers[0];
  const query = skillTargetsQuery({ environmentId, input: checkout ? { checkout } : {} });
  const status = useAtomValue(query);
  const refreshTargets = useAtomRefresh(query);
  const data = AsyncResult.getOrElse(status, () => null);
  const targets = checkoutKey === "personal" || checkout ? (data?.targets ?? []) : [];
  const selectedTarget = targets.find((entry) => entry.instanceId === provider?.instanceId);
  const scan = useProviderWorkspaceSnapshotRefresh({
    environmentId,
    instanceId: provider?.instanceId,
    gitCwd: data?.cwd ?? null,
  });
  const requestPreview = useAtomCommand(skillCommands.preview, { reportFailure: false });
  const issueUpload = useAtomCommand(skillCommands.createUpload, { reportFailure: false });
  const target = provider ? installTarget(provider.instanceId) : null;
  const allowed = useAtomValue(
    skillCommands.preview.permissionAtom(environmentId, target ? { target } : undefined),
  );
  const canEdit = !!selectedTarget && allowed && !busy;

  function installTarget(id: ProviderInstanceId): SkillInstallTarget {
    return { instanceId: id, ...(checkout ? { checkout } : {}) };
  }

  function refresh() {
    refreshTargets();
    scan.refresh();
  }

  async function showPreview(target: SkillInstallTarget, load: () => Promise<SkillPreview>) {
    setProblem("");
    setNotice("");
    setBusy(true);
    try {
      const data = await load();
      setPreview({ target, data });
    } catch (failure) {
      if (isSkillError(failure) && failure.code === "current") {
        setNotice(gt("This skill is up to date."));
      } else {
        setProblem(errorDisplayMessage(failure, m) ?? gt("Could not prepare this skill."));
      }
    }
    setBusy(false);
  }

  function openPreview(id: ProviderInstanceId, source: SkillPreviewInput["source"]) {
    if (busy || !allowed || !targets.some((entry) => entry.instanceId === id)) return;
    const target = installTarget(id);
    void showPreview(target, async () =>
      previewCommandValue(await requestPreview({ environmentId, input: { target, source } })),
    );
  }

  function upload(files: ReadonlyArray<File>, folder: boolean) {
    if (!target || !canEdit) return;
    void showPreview(target, async () => {
      const archive = folder ? await skillArchiveFromFolder(files) : files[0];
      if (!archive || archive.size < 1 || archive.size > SKILL_PACKAGE_UPLOAD_LIMIT) {
        throw new SkillMarketplaceError({ detail: "Select a skill package of at most 8 MiB." });
      }
      const { relativeUrl } = previewCommandValue(
        await issueUpload({ environmentId, input: { target, sizeBytes: archive.size } }),
      );
      return uploadSkillArchive(environmentId, relativeUrl, archive);
    });
  }

  function otherAgents(ids: ReadonlyArray<ProviderInstanceId>, current: ProviderInstanceId) {
    return providers
      .filter((entry) => entry.instanceId !== current && ids.includes(entry.instanceId))
      .map(agentName)
      .join(", ");
  }

  return (
    <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
      <section className="mx-auto max-w-4xl space-y-4 p-5">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant={tab === "installed" ? "secondary" : "ghost"}
            aria-pressed={tab === "installed"}
            onClick={() => setTab("installed")}
          >
            <T>Installed</T>
          </Button>
          <Button
            size="sm"
            variant={tab === "marketplace" ? "secondary" : "ghost"}
            aria-pressed={tab === "marketplace"}
            onClick={() => setTab("marketplace")}
          >
            <T>Marketplace</T>
          </Button>
          <span className="ms-auto text-xs text-muted-foreground">{label}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={provider?.instanceId ?? null}
            disabled={busy}
            onValueChange={(value) => {
              const selected = providers.find((entry) => entry.instanceId === value);
              if (selected) setInstanceId(selected.instanceId);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Agent instance")}>
              <SelectValue>{() => agentName(provider) || gt("Select an agent")}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {providers.map((entry) => (
                <SelectItem key={entry.instanceId} value={entry.instanceId}>
                  {agentName(entry)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Select
            value={checkoutKey}
            disabled={busy}
            onValueChange={(value) => {
              if (value !== null) setCheckoutKey(value);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Skill installation scope")}>
              <SelectValue>{() => selectedCheckout?.title ?? gt("Personal")}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="personal">
                <T>Personal</T>
              </SelectItem>
              {options.map((entry) => (
                <SelectItem key={entry.key} value={entry.key} title={entry.path}>
                  {entry.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button size="sm" variant="outline" disabled={busy} onClick={refresh}>
            <T>Refresh</T>
          </Button>
        </div>
        {selectedTarget ? (
          <p className="wrap-anywhere font-mono text-xs text-muted-foreground">
            {selectedTarget.directory}
          </p>
        ) : status._tag === "Success" && provider ? (
          <p className="text-sm text-muted-foreground">
            <T>Installation is unavailable for this agent and scope.</T>
          </p>
        ) : null}
        {status._tag === "Failure" ? (
          <p role="alert" className="text-sm text-destructive">
            {errorDisplayMessage(
              Option.getOrUndefined(Cause.findErrorOption(status.cause)) ?? status.cause,
              m,
            )}
          </p>
        ) : null}
        {busy ? (
          <p role="status" className="text-sm text-muted-foreground">
            <T>Preparing skill preview…</T>
          </p>
        ) : null}
        {problem ? (
          <p role="alert" className="wrap-anywhere text-sm text-destructive">
            {problem}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="text-sm text-muted-foreground">
            {notice}
          </p>
        ) : null}
        {tab === "installed" ? (
          <InstalledSkills
            provider={provider}
            cwd={data?.cwd ?? null}
            scanning={status.waiting || scan.scanning}
            target={selectedTarget}
            canEdit={canEdit}
            onUpdate={(entry) => {
              if (target) openPreview(target.instanceId, { kind: "installed", slug: entry.slug });
            }}
            onRemove={(entry) => {
              if (target && selectedTarget)
                setRemoval({ target, directory: selectedTarget.directory, installation: entry });
            }}
          />
        ) : (
          <Marketplace
            environmentId={environmentId}
            providers={providers}
            targets={targets}
            canEdit={allowed && !busy && targets.length > 0}
            selectedInstance={selectedTarget?.instanceId}
            onPreview={openPreview}
            onUpload={upload}
          />
        )}
      </section>
      {preview ? (
        <SkillPackageDialog
          key={preview.data.token}
          environmentId={environmentId}
          target={preview.target}
          preview={preview.data}
          agent={agentName(
            providers.find((entry) => entry.instanceId === preview.target.instanceId),
          )}
          affected={otherAgents(preview.data.affectedInstances, preview.target.instanceId)}
          onClose={() => setPreview(null)}
          onChange={refresh}
        />
      ) : null}
      {removal ? (
        <SkillUninstallDialog
          environmentId={environmentId}
          {...removal}
          agent={agentName(
            providers.find((entry) => entry.instanceId === removal.target.instanceId),
          )}
          affected={otherAgents(
            targets
              .filter((entry) => entry.directory === removal.directory)
              .map((entry) => entry.instanceId),
            removal.target.instanceId,
          )}
          onClose={() => setRemoval(null)}
          onChange={refresh}
        />
      ) : null}
    </div>
  );
}
