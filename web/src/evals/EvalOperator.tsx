import {
  IconCheck,
  IconPencil,
  IconPerson,
  IconPlus,
  IconTrash,
  IconX,
} from "@posthog/icons";
import { Button, Checkbox, Input } from "@posthog/quill";
import { type FormEvent, useId, useState } from "react";
import { useApi } from "../api.js";
import { CardHeading, Field } from "../components.js";
import { Dialog } from "../Dialog.js";
import { ModelReference } from "../models/ModelReference.js";
import { ModelSelect } from "../models/ModelSelect.js";
import { RequestState } from "../PageState.js";
import type { EvalDraft, Resource, Resources } from "../types.js";
import { ResourceDialog } from "./ResourceDialog.js";

type Operator = {
  personaId: string;
  model: string;
  allowHumanActions: boolean;
};

export function EvalOperator({
  value,
  onChange,
  resources,
  refreshResources,
}: {
  value: EvalDraft;
  onChange: (value: EvalDraft) => void;
  resources?: Resources;
  refreshResources: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [created, setCreated] = useState<Resource[]>([]);
  const personas = [
    ...(resources?.personas ?? []),
    ...created.filter(
      (item) => !resources?.personas.some((p) => p.id === item.id),
    ),
  ];
  const persona = personas.find((item) => item.id === value.personaId);
  return (
    <section data-editor-section="eval-operator" tabIndex={-1}>
      <CardHeading
        icon={IconPerson}
        title="Synthetic operator"
        description="The operator acts as the user. Each session has its own conversation."
      >
        <Button
          type="button"
          variant="outline"
          onClick={() => setEditing(true)}
        >
          {value.personaId ? (
            <IconPencil aria-hidden="true" />
          ) : (
            <IconPlus aria-hidden="true" />
          )}
          {value.personaId
            ? value.operatorModel
              ? "Edit operator"
              : "Add operator model"
            : "Add operator"}
        </Button>
      </CardHeading>
      {value.personaId && (
        <div className="operator-selection">
          <div>
            <strong>{persona?.title ?? "Unavailable persona"}</strong>
            {value.operatorModel ? (
              <ModelReference
                harness="openrouter"
                model={value.operatorModel}
              />
            ) : (
              <span className="muted">
                Choose a model before running a new session.
              </span>
            )}
            <span className="muted">
              Human actions{" "}
              {value.operatorAllowHumanActions ? "allowed" : "disabled"}
            </span>
          </div>
          <Button
            type="button"
            aria-label="Remove operator"
            onClick={() =>
              onChange({
                ...value,
                personaId: null,
                operatorModel: null,
                operatorAllowHumanActions: false,
              })
            }
          >
            <IconTrash aria-hidden="true" />
          </Button>
        </div>
      )}
      {editing && (
        <OperatorDialog
          initial={{
            personaId: value.personaId ?? "",
            model: value.operatorModel ?? "",
            allowHumanActions: value.operatorAllowHumanActions ?? false,
          }}
          personas={personas}
          onCreated={(resource) => {
            setCreated((items) => [...items, resource]);
            refreshResources();
          }}
          onClose={() => setEditing(false)}
          onApply={(operator) => {
            onChange({
              ...value,
              personaId: operator.personaId,
              operatorModel: operator.model,
              operatorAllowHumanActions: operator.allowHumanActions,
            });
            setEditing(false);
          }}
        />
      )}
    </section>
  );
}

function OperatorDialog({
  initial,
  personas,
  onCreated,
  onApply,
  onClose,
}: {
  initial?: Operator | null;
  personas: Resource[];
  onCreated: (resource: Resource) => void;
  onApply: (operator: Operator) => void;
  onClose: () => void;
}) {
  const humanActionsId = useId();
  const [value, setValue] = useState<Operator>(
    initial ?? { personaId: "", model: "", allowHumanActions: false },
  );
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const catalog = useApi<{ id: string; name: string }[]>("/operator/models");
  const matches = personas.filter((persona) =>
    persona.title.toLowerCase().includes(query.toLowerCase()),
  );
  const selected = personas.find((persona) => persona.id === value.personaId);
  const canApply =
    !!selected && !!catalog.data?.some((model) => model.id === value.model);

  function apply(event: FormEvent) {
    event.preventDefault();
    if (canApply) onApply(value);
  }

  if (creating)
    return (
      <ResourceDialog
        kind="personas"
        onClose={() => setCreating(false)}
        onSaved={(resource) => {
          onCreated(resource);
          setValue({ ...value, personaId: resource.id });
          setCreating(false);
        }}
      />
    );

  return (
    <Dialog title="Synthetic operator" onClose={onClose}>
      <form onSubmit={apply}>
        <p className="muted">
          Choose the operator's personality and context. The operator sees
          activity from its own session.
        </p>
        <div className="model-search">
          <Field label="Search personas">
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </Field>
          <output className="model-result-count">
            {selected
              ? `Selected persona ${selected.title}`
              : "Choose a persona"}
          </output>
          <ul
            className="model-results operator-personas"
            aria-label="Available personas"
          >
            {matches.map((persona) => (
              <li key={persona.id}>
                <Button
                  type="button"
                  aria-pressed={value.personaId === persona.id}
                  onClick={() => setValue({ ...value, personaId: persona.id })}
                >
                  <IconPerson aria-hidden="true" />
                  <span>
                    <strong>{persona.title}</strong>
                  </span>
                  {value.personaId === persona.id && (
                    <IconCheck aria-hidden="true" />
                  )}
                </Button>
              </li>
            ))}
          </ul>
          {!matches.length && (
            <p className="muted">No personas match this search.</p>
          )}
          <Button type="button" onClick={() => setCreating(true)}>
            <IconPlus aria-hidden="true" /> Create persona
          </Button>
        </div>
        <p className="muted">
          Choose an OpenRouter model that supports structured output.
        </p>
        {catalog.data ? (
          <ModelSelect
            harness={{ models: catalog.data }}
            value={value.model}
            onChange={(model) => setValue({ ...value, model })}
          />
        ) : (
          <RequestState error={catalog.error} retry={catalog.refresh} />
        )}
        <label className="checkbox" htmlFor={humanActionsId}>
          <Checkbox
            id={humanActionsId}
            checked={value.allowHumanActions}
            onCheckedChange={(checked) =>
              setValue({ ...value, allowHumanActions: checked === true })
            }
          />
          Allow human actions
        </label>
        <p className="muted">
          The operator can pause its session and ask you to perform an action.
        </p>
        <footer className="dialog-actions">
          <Button type="button" onClick={onClose}>
            <IconX aria-hidden="true" /> Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!canApply}>
            <IconCheck aria-hidden="true" /> Apply operator
          </Button>
        </footer>
      </form>
    </Dialog>
  );
}
