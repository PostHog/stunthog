import { IconFlask, IconPlus, IconTrash } from "@posthog/icons";
import {
  Button,
  Input,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@posthog/quill";
import { type ComponentProps, useState } from "react";
import type { ExperimentArm } from "../../../src/evaluations/domain/evaluation.js";
import { CardHeading, Field } from "../components.js";
import { EvalOverrides } from "../overrides/EvalOverrides.js";
import type { EvalDraft } from "../types.js";

function newArm(
  name: string,
  rules: ExperimentArm["responseOverrides"],
): ExperimentArm {
  return {
    id: crypto.randomUUID(),
    name,
    responseOverrides: rules.map((rule) => ({
      ...rule,
      id: crypto.randomUUID(),
    })),
  };
}

export function EvaluationMode({
  value,
  onChange,
}: Pick<ComponentProps<typeof EvalOverrides>, "value" | "onChange">) {
  const control = value.experimentArms?.[0];
  function select(experiment: boolean) {
    if (experiment === !!control) return;
    if (
      control &&
      !window.confirm(
        "Remove all variants? The open-ended evaluation will keep the control overrides.",
      )
    )
      return;
    const rules = control?.responseOverrides ?? value.responseOverrides ?? [];
    onChange({
      ...value,
      responseOverrides: experiment ? [] : rules,
      experimentArms: experiment
        ? [newArm("Control", rules), newArm("Variant A", rules)]
        : [],
    });
  }
  return (
    <fieldset className="experiment-mode">
      <legend>Evaluation mode</legend>
      {(
        [
          [false, "Open-ended evaluation", "Run one configuration."],
          [
            true,
            "Experiment evaluation",
            "Compare response overrides across arms.",
          ],
        ] as const
      ).map(([experiment, label, description]) => (
        <label key={label}>
          <input
            type="radio"
            name="evaluation-mode"
            checked={!!control === experiment}
            onChange={() => select(experiment)}
          />
          <span>
            <strong>{label}</strong>
            <small>{description}</small>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

export function ExperimentArms(props: ComponentProps<typeof EvalOverrides>) {
  const { value, onChange } = props;
  const arms = value.experimentArms ?? [];
  const [selected, setSelected] = useState("");
  const control = arms[0];
  const arm = arms.find((a) => a.id === selected) ?? control;
  if (!arm || !control) return <EvalOverrides {...props} />;
  function replace(
    updated: ExperimentArm,
    mcpIds: EvalDraft["mcpIds"] = value.mcpIds,
  ) {
    onChange({
      ...value,
      mcpIds,
      experimentArms: arms.map((a) => (a.id === updated.id ? updated : a)),
    });
  }
  function add() {
    let index = 0;
    let name: string;
    do {
      name =
        "Variant " +
        (index < 26 ? String.fromCharCode(65 + index) : String(index + 1));
      index++;
    } while (
      arms.some((a) => a.name.trim().toLowerCase() === name.toLowerCase())
    );
    const next = newArm(name, control?.responseOverrides ?? []);
    onChange({ ...value, experimentArms: [...arms, next] });
    setSelected(next.id);
  }
  return (
    <section data-editor-section="eval-overrides" tabIndex={-1}>
      <CardHeading
        icon={IconFlask}
        title="Experiment arms"
        description={
          "Each arm uses the same task, models, resources, and judge. Select an arm to edit its overrides."
        }
      >
        <Button type="button" variant="outline" onClick={add}>
          <IconPlus aria-hidden="true" />
          Add variant
        </Button>
      </CardHeading>
      <Tabs value={arm.id} onValueChange={(id) => setSelected(String(id))}>
        <TabsList aria-label="Experiment arms">
          {arms.map((a) => (
            <TabsTrigger key={a.id} value={a.id}>
              {a.name || "Unnamed arm"} ({a.responseOverrides.length})
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={arm.id}>
          <div className="experiment-arm-fields">
            <Field
              label={arm.id === control.id ? "Control name" : "Variant name"}
            >
              <Input
                required
                maxLength={80}
                value={arm.name}
                onChange={(e) => replace({ ...arm, name: e.target.value })}
              />
            </Field>
            {arm.id !== control.id && arms.length > 2 && (
              <Button
                variant="destructive-outline"
                type="button"
                onClick={() => {
                  onChange({
                    ...value,
                    experimentArms: arms.filter((a) => a.id !== arm.id),
                  });
                  setSelected(control.id);
                }}
              >
                <IconTrash aria-hidden="true" />
                Remove variant
              </Button>
            )}
          </div>
          <EvalOverrides
            {...props}
            key={arm.id}
            value={{ ...value, responseOverrides: arm.responseOverrides }}
            onChange={(next) =>
              replace(
                { ...arm, responseOverrides: next.responseOverrides ?? [] },
                next.mcpIds,
              )
            }
          />
        </TabsContent>
      </Tabs>
    </section>
  );
}
