import { IconBolt, IconCheck, IconGear, IconRefresh } from "@posthog/icons";
import { Button, Input } from "@posthog/quill";
import { type FormEvent, useState } from "react";
import {
  ApplicationSettings,
  type ApplicationSettingsData,
} from "../../../src/settings/domain/application-settings.js";
import { api, useApi } from "../api.js";
import { CardHeading, Field, Notice, PageTitle } from "../components.js";
import { EvalModels } from "../evals/EvalModels.js";
import { Feedback, RequestState } from "../PageState.js";
import { StatusIcon } from "../status/StatusIcon.js";
import type { Harness } from "../types.js";
import { DockerResourcesSection } from "./DockerResourcesSection.js";

export function SettingsPage() {
  const { data, error, refresh } = useApi<ApplicationSettingsData>("/settings");

  return (
    <>
      <PageTitle title="Settings" />
      <p className="description">
        Manage session execution, Docker resources, and evaluation defaults.
      </p>
      {data ? (
        <SettingsForm initial={data} />
      ) : (
        <RequestState error={error} retry={refresh} />
      )}
    </>
  );
}

function SettingsForm({ initial }: { initial: ApplicationSettingsData }) {
  const [value, setValue] = useState(initial);
  const { data: harnesses, error, refresh } = useApi<Harness[]>("/harnesses");
  const [saveError, setSaveError] = useState("");
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setSaveError("");
    setMessage("");

    try {
      const settings = ApplicationSettings.create(value).value;

      await api("/settings", {
        method: "PUT",
        body: JSON.stringify(settings),
      });
      setMessage(
        "Settings saved. The new limit now applies to queued sessions. Model and judge defaults apply to new evaluations.",
      );
    } catch (error) {
      setSaveError(String(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="settings-form" onSubmit={(event) => void save(event)}>
      <section className="panel settings-section">
        <CardHeading
          icon={IconBolt}
          title="Session execution"
          description="Set how many agent sessions can run at the same time."
        />
        <Field label="Concurrent agent sessions">
          <Input
            type="number"
            min="1"
            max="32"
            step="1"
            required
            value={value.sessionConcurrency}
            onChange={(event) => {
              setValue({
                ...value,
                sessionConcurrency: event.target.valueAsNumber,
              });
              setMessage("");
            }}
          />
        </Field>
        <p className="settings-help">
          Default: 2. A higher limit completes large runs faster, but it uses
          more CPU, memory, Docker capacity, and provider quota.
        </p>
      </section>
      <DockerResourcesSection />
      <section className="panel settings-section">
        <CardHeading
          icon={IconGear}
          title="Evaluation defaults"
          description="Choose the models and judge for new evaluations."
        />
        <Notice error={error} />
        {error && (
          <Button variant="outline" type="button" onClick={refresh}>
            <IconRefresh aria-hidden="true" />
            Retry loading harnesses
          </Button>
        )}
        <EvalModels
          value={value.evaluationDefaults}
          onChange={(evaluationDefaults) => {
            setValue({ ...value, evaluationDefaults });
            setMessage("");
          }}
          harnesses={harnesses}
          saveTarget="settings"
        />
        <p className="section-note">
          You can remove all models or the judge to start with an empty
          selection.
        </p>
      </section>
      <Notice error={saveError} />
      <Feedback message={message} />
      <div className="settings-actions">
        <Button type="submit" variant="primary" disabled={saving}>
          {saving ? (
            <StatusIcon name="spinner" />
          ) : (
            <IconCheck aria-hidden="true" />
          )}
          {saving ? "Saving…" : "Save settings"}
        </Button>
      </div>
    </form>
  );
}
