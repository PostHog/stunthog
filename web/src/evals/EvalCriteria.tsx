import { IconListCheck, IconPencil, IconPlus, IconTrash } from "@posthog/icons";
import { Button } from "@posthog/quill";
import { useState } from "react";
import { CardHeading } from "../components.js";
import type { EvalDraft } from "../types.js";
import { CriterionDialog } from "./CriterionDialog.js";

export function EvalCriteria({
  value,
  onChange,
}: {
  value: EvalDraft;
  onChange: (value: EvalDraft) => void;
}) {
  const [editing, setEditing] = useState<
    EvalDraft["criteria"][number] | "new" | null
  >(null);

  return (
    <section data-editor-section="eval-criteria" tabIndex={-1}>
      <CardHeading
        icon={IconListCheck}
        title={
          <>
            Criteria <span className="muted">({value.criteria.length})</span>
          </>
        }
        description="Define the conditions for a session to pass."
      >
        <Button
          type="button"
          variant="outline"
          onClick={() => setEditing("new")}
        >
          <IconPlus aria-hidden="true" />
          Add criterion
        </Button>
      </CardHeading>
      {value.criteria.length === 0 ? (
        <div className="model-selection-empty">
          <strong>No criteria yet</strong>
          <p>
            Add a condition the judge can check. For example, the test suite
            passes.
          </p>
        </div>
      ) : (
        <ol className="criteria-editor-list model-summary-list">
          {value.criteria.map((criterion, index) => (
            <li key={criterion.id}>
              <Button
                type="button"
                className="criterion-summary"
                aria-label={`Edit criterion ${index + 1}`}
                onClick={() => setEditing(criterion)}
              >
                <span className="muted">{index + 1}</span>
                <span>
                  {criterion.description || "Add an acceptance criterion"}
                </span>
                <span className="edit-affordance">
                  <IconPencil aria-hidden="true" /> Edit
                </span>
              </Button>
              <Button
                variant="destructive-outline"
                type="button"
                aria-label={`Remove criterion ${index + 1}`}
                onClick={() =>
                  onChange({
                    ...value,
                    criteria: value.criteria.filter(
                      (item) => item.id !== criterion.id,
                    ),
                  })
                }
              >
                <IconTrash aria-hidden="true" />
                Remove
              </Button>
            </li>
          ))}
        </ol>
      )}
      {editing !== null && (
        <CriterionDialog
          initial={editing === "new" ? undefined : editing}
          onClose={() => setEditing(null)}
          onApply={(criterion) => {
            onChange({
              ...value,
              criteria:
                editing === "new"
                  ? [...value.criteria, criterion]
                  : value.criteria.map((item) =>
                      item.id === criterion.id ? criterion : item,
                    ),
            });

            setEditing(null);
          }}
        />
      )}
    </section>
  );
}
