import { createFileRoute } from "@tanstack/react-router";
import { T } from "gt-react";

import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { SkillsSettingsPanel } from "../components/settings/SkillsSettingsPanel";

function SettingsSkillsRoute() {
  const { environment } = useSettingsScope();
  return environment ? (
    <SkillsSettingsPanel
      key={environment.environmentId}
      environmentId={environment.environmentId}
      label={environment.label}
    />
  ) : (
    <p className="p-8 text-sm text-muted-foreground">
      <T>Connect an environment to manage its skills.</T>
    </p>
  );
}

export const Route = createFileRoute("/_chat/settings/skills")({
  component: SettingsSkillsRoute,
});
