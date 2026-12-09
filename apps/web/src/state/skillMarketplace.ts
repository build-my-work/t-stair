import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";

export const skillTargetsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:skills:targets",
  tag: WS_METHODS.skillsTargets,
  staleTimeMs: 5_000,
  idleTtlMs: 60_000,
});

export const skillCatalogQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:skills:catalog",
  tag: WS_METHODS.skillsCatalog,
  staleTimeMs: 60_000,
  idleTtlMs: 60_000,
});

export const skillCommands = {
  preview: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:skills:preview",
    tag: WS_METHODS.skillsPreview,
  }),
  createUpload: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:skills:create-upload",
    tag: WS_METHODS.skillsCreateUpload,
  }),
  install: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:skills:install",
    tag: WS_METHODS.skillsInstall,
  }),
  uninstall: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:skills:uninstall",
    tag: WS_METHODS.skillsUninstall,
  }),
};
