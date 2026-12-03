import { IconFolder, IconRefresh } from "@posthog/icons";
import { Button } from "@posthog/quill";
import { useState } from "react";
import { CardHeading } from "../components.js";
import type { ResourceKind } from "../resources/resource-info.js";
import type { EvalDraft, Harness, Resource, Resources } from "../types.js";
import { ResourceDialog } from "./ResourceDialog.js";
import {
  ResourceSelection,
  type ResourceTarget,
  selectionField,
} from "./ResourceSelection.js";

const kinds = ["environments", "skills", "mcps"] as const;
const judgeKinds = ["skills", "mcps"] as const;

export function EvalResources({
  value,
  onChange,
  resources,
  refreshResources,
  resourcesLoading,
  judgeHarness,
}: {
  value: EvalDraft;
  onChange: (value: EvalDraft) => void;
  resources?: Resources;
  refreshResources: () => void;
  resourcesLoading: boolean;
  judgeHarness?: Harness;
}) {
  const [creating, setCreating] = useState<{
    kind: Exclude<ResourceKind, "personas">;
    target: ResourceTarget;
  } | null>(null);
  const [created, setCreated] = useState<Resources>({
    environments: [],
    personas: [],
    skills: [],
    mcps: [],
  });

  function saved(
    kind: Exclude<ResourceKind, "personas">,
    target: ResourceTarget,
    resource: Resource,
  ) {
    // Keep the new option visible while the catalog refresh is in flight.
    setCreated((current) => ({
      ...current,
      [kind]: [...current[kind], resource],
    }));

    if (kind === "skills" || kind === "mcps") {
      const field = selectionField(kind, target);

      onChange({ ...value, [field]: [...value[field], resource.id] });
    } else
      onChange({
        ...value,
        environmentId: resource.id,
      });

    setCreating(null);
    refreshResources();
  }

  function options(kind: Exclude<ResourceKind, "personas">) {
    const listed = resources?.[kind] ?? [];

    return [
      ...listed,
      ...created[kind].filter(
        (resource) => !listed.some((option) => option.id === resource.id),
      ),
    ];
  }

  const judgeMcpUnavailable =
    judgeHarness && !judgeHarness.judgeSupportsMcp
      ? `The ${judgeHarness.title} judge cannot use MCP servers. Choose another judge harness to add them.`
      : undefined;

  return (
    <section data-editor-section="eval-resources" tabIndex={-1}>
      <CardHeading
        icon={IconFolder}
        title="Environment and resources"
        description={
          "Choose a workspace and optional tools for the agent and judge."
        }
      >
        <Button
          type="button"
          disabled={resourcesLoading}
          onClick={refreshResources}
        >
          <IconRefresh aria-hidden="true" />
          {resourcesLoading ? "Refreshing…" : "Refresh resources"}
        </Button>
      </CardHeading>
      <h3 className="eval-resource-subheading">Agent resources</h3>
      <div className="form-grid eval-resource-grid">
        {kinds.map((kind) => (
          <ResourceSelection
            key={kind}
            kind={kind}
            resources={options(kind)}
            value={value}
            onChange={onChange}
            onCreate={() => setCreating({ kind, target: "agent" })}
            loading={resourcesLoading}
          />
        ))}
      </div>
      <h3 className="judge-resources-heading">Judge resources</h3>
      <p className="muted">
        Judge resources are optional. Judge skills add instructions. MCP tools
        let the judge check evidence. The judge calls only the tools you name,
        without asking. Name read-only tools. The judge has no file, shell, or
        web tools and cannot access the agent resources above.
      </p>
      <div className="form-grid eval-resource-grid">
        {judgeKinds.map((kind) => (
          <ResourceSelection
            key={`judge-${kind}`}
            kind={kind}
            target="judge"
            resources={options(kind)}
            value={value}
            onChange={onChange}
            onCreate={() => setCreating({ kind, target: "judge" })}
            loading={resourcesLoading}
            unavailable={kind === "mcps" ? judgeMcpUnavailable : undefined}
          />
        ))}
      </div>
      {creating && (
        <ResourceDialog
          kind={creating.kind}
          onClose={() => setCreating(null)}
          onSaved={(resource) =>
            saved(creating.kind, creating.target, resource)
          }
        />
      )}
    </section>
  );
}
