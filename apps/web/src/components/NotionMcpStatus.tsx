import type { ProviderNotionMcpServer } from "@t3tools/contracts";
import { useGT } from "gt-react";

export function NotionMcpStatus({
  status,
}: {
  readonly status: ProviderNotionMcpServer["status"];
}) {
  const gt = useGT();
  return (
    <span className="text-sm text-muted-foreground">
      {status === "authorized"
        ? gt("Authorized")
        : status === "sign-in-required"
          ? gt("Sign-in required")
          : gt("Unavailable")}
    </span>
  );
}
