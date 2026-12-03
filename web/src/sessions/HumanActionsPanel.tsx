import {
  IconArrowRight,
  IconCheck,
  IconPerson,
  IconRefresh,
  IconX,
} from "@posthog/icons";
import { Button, Textarea } from "@posthog/quill";
import { useState } from "react";
import type { HumanAction } from "../../../src/operators/domain/human-action.js";
import { api, useApi } from "../api.js";
import { Field, Notice } from "../components.js";
import { ModelReference } from "../models/ModelReference.js";
import { StatusIcon } from "../status/StatusIcon.js";

export function HumanActionsPanel({
  scope,
  resourceId,
}: {
  scope: "session" | "evaluation";
  resourceId: string;
}) {
  const { data, error, refresh } = useApi<HumanAction[]>(
    `/human-actions?${scope === "session" ? "sessionId" : "evalId"}=${encodeURIComponent(resourceId)}`,
    true,
  );
  const owner = `${scope}:${resourceId}`;
  const [outcome, setOutcome] = useState({
    owner,
    resolved: [] as string[],
    message: "",
  });
  const resolved = outcome.owner === owner ? outcome.resolved : [];
  const message = outcome.owner === owner ? outcome.message : "";
  const pending =
    data?.filter(
      (action) => action.status === "pending" && !resolved.includes(action.id),
    ) ?? [];
  if (!pending.length && !error && !message) return null;

  return (
    <section
      className="human-actions ph-no-capture"
      aria-label="Human actions"
      data-ph-mask
    >
      <header>
        <h2>
          <IconPerson aria-hidden="true" /> Human actions
          {pending.length > 0 && ` · ${pending.length} pending`}
        </h2>
        {scope === "evaluation" && (
          <span className="muted">Across all sessions and runs</span>
        )}
      </header>
      <Notice error={error} />
      {error && (
        <Button variant="outline" onClick={refresh}>
          <IconRefresh aria-hidden="true" /> Retry human actions
        </Button>
      )}
      {message && <output>{message}</output>}
      {pending.length > 0 && (
        <ul className="human-action-list">
          {pending.map((action) => (
            <HumanActionRow
              key={action.id}
              action={action}
              showSession={scope === "evaluation"}
              onResolved={(status) => {
                setOutcome((previous) => ({
                  owner,
                  resolved: [
                    ...(previous.owner === owner ? previous.resolved : []),
                    action.id,
                  ],
                  message:
                    status === "completed"
                      ? "Action marked complete."
                      : "Action declined.",
                }));
                refresh();
              }}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function HumanActionRow({
  action,
  showSession,
  onResolved,
}: {
  action: HumanAction;
  showSession: boolean;
  onResolved: (status: "completed" | "declined") => void;
}) {
  const [response, setResponse] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const url = action.url ? URL.parse(action.url) : null;
  const safeUrl =
    url &&
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password;

  async function resolve(status: "completed" | "declined") {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await api(`/human-actions/${encodeURIComponent(action.id)}/resolve`, {
        method: "POST",
        body: JSON.stringify({ status, response: response.trim() }),
      });
      onResolved(status);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <li aria-label={action.title}>
      <div className="human-action-heading">
        <h3>{action.title}</h3>
        <time dateTime={action.createdAt}>
          {new Date(action.createdAt).toLocaleString()}
        </time>
      </div>
      {showSession && (
        <a
          className="human-action-session"
          href={`#sessions/${action.sessionId}`}
        >
          <ModelReference harness={action.harness} model={action.model} />
          <span>
            Open session <IconArrowRight aria-hidden="true" />
          </span>
        </a>
      )}
      <p className="preserve-lines">{action.instructions}</p>
      {action.url && (
        <div className="human-action-url">
          {safeUrl && !action.intercepted ? (
            <a href={url.href} target="_blank" rel="noopener noreferrer">
              {action.url}
            </a>
          ) : (
            <code>{action.url}</code>
          )}
          {action.intercepted && (
            <p className="info-note">
              This session redirects this URL. Your normal browser does not use
              the session's routing rules.
            </p>
          )}
        </div>
      )}
      <Field label="Response (optional)">
        <Textarea
          value={response}
          onChange={(event) => setResponse(event.target.value)}
          rows={2}
          maxLength={16000}
          disabled={saving}
          placeholder="Add the result or explain why you cannot complete this action."
        />
      </Field>
      <p className="muted">
        Mark complete only after you perform the action. Your response returns
        to this session only.
      </p>
      <Notice error={error} />
      <div className="human-action-controls">
        <Button
          variant="primary"
          disabled={saving}
          onClick={() => void resolve("completed")}
        >
          {saving ? (
            <StatusIcon name="spinner" />
          ) : (
            <IconCheck aria-hidden="true" />
          )}{" "}
          Mark complete
        </Button>
        <Button
          variant="outline"
          disabled={saving}
          onClick={() => void resolve("declined")}
        >
          <IconX aria-hidden="true" /> Cannot complete
        </Button>
      </div>
    </li>
  );
}
