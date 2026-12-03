import {
  IconActivity,
  IconFilter,
  IconGear,
  IconListCheck,
  IconPencil,
  IconPlay,
  IconTerminal,
  IconUpload,
} from "@posthog/icons";
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@posthog/quill";
import { useEffect, useState } from "react";
import { api, useApi } from "../api.js";
import { Choice } from "../Choice.js";
import { CardHeading, Field, Notice, PageTitle } from "../components.js";
import { ModelKey } from "../models/ModelReference.js";
import { ResponseOverrideList } from "../overrides/ResponseOverrideList.js";
import { Feedback, RequestState } from "../PageState.js";
import { HumanActionsPanel } from "../sessions/HumanActionsPanel.js";
import { SessionsTable } from "../sessions/SessionList.js";
import { isActive } from "../sessions/session-filters.js";
import { UsageSummary } from "../sessions/UsageSummary.js";
import { RunProgress } from "../status/RunProgress.js";
import { StatusIcon } from "../status/StatusIcon.js";
import type { EvaluationData, Resources, Session } from "../types.js";
import { CriteriaResults } from "./CriteriaResults.js";
import { EvalConfiguration } from "./EvalConfiguration.js";
import { ExperimentResults, experimentGroups } from "./ExperimentResults.js";
import { LoadSessionDialog } from "./LoadSessionDialog.js";
import { RunComparison } from "./RunComparison.js";

export function EvalDetail({ id }: { id: string }) {
  const {
    data: evaluation,
    error,
    refresh: refreshEval,
  } = useApi<EvaluationData>(`/evals/${id}`);
  const {
    data: allSessions,
    error: sessionsError,
    refresh,
  } = useApi<Session[]>(`/sessions?evalId=${id}`, true);
  const { data: resources } = useApi<Resources>("/resources");
  const [loadingFile, setLoadingFile] = useState(false);
  const [runError, setRunError] = useState("");
  const [starting, setStarting] = useState(false);
  const [selectedRunOnly, setSelectedRunOnly] = useState(false);
  const [batch, setBatch] = useState(
    () =>
      new URLSearchParams(location.hash.split("?")[1]).get("run") || "latest",
  );
  const [view, setView] = useState(() => {
    const tab = new URLSearchParams(location.hash.split("?")[1]).get("view");
    return tab === "sessions" || tab === "configuration" ? tab : "results";
  });

  // Keep the selected report when the user returns from a session trace.
  useEffect(() => {
    if (location.hash.split("?")[0] !== `#evals/${id}`) return;
    const query = new URLSearchParams();
    if (view !== "results") query.set("view", view);
    if (batch !== "latest") query.set("run", batch);
    window.history.replaceState(
      window.history.state,
      "",
      `#evals/${id}${query.size ? `?${query}` : ""}`,
    );
  }, [id, view, batch]);

  const [message, setMessage] = useState("");

  const [selection, setSelection] = useState<number[] | null>(null);
  async function run() {
    setStarting(true);
    setRunError("");
    setMessage("");

    try {
      await api(`/evals/${id}/run`, {
        method: "POST",
        body: JSON.stringify({
          ...((selection || evaluation?.experimentArms?.length) &&
            evaluation && {
              selection: {
                revision: evaluation.revision,
                models: selection ?? evaluation.models.map((_, index) => index),
              },
            }),
        }),
      });
      setBatch("latest");
      setMessage("Run created. Results update here as sessions finish.");
      refresh();
    } catch (error) {
      setRunError(String(error));
    } finally {
      setStarting(false);
    }
  }

  if (!evaluation) return <RequestState error={error} retry={refreshEval} />;

  const originals = allSessions ?? [];
  const batches = [...new Set(originals.map((session) => session.batchId))];
  const selectedBatch = batches.includes(batch) ? batch : "latest";
  const sessions = originals.filter(
    (session) =>
      session.batchId ===
      (selectedBatch === "latest" ? batches[0] : selectedBatch),
  );
  const definition = sessions[0]?.snapshot.evaluation ?? evaluation;
  const groups = experimentGroups(sessions);
  const armRules = sessions.length
    ? groups.map(({ arm, sessions }) => ({
        ...arm,
        responseOverrides: sessions[0]?.snapshot.evaluation.responseOverrides,
      }))
    : (evaluation.experimentArms ?? []);
  const activeElsewhere = (allSessions ?? []).filter(
    (session) => isActive(session) && session.batchId !== sessions[0]?.batchId,
  );
  const running = (allSessions ?? []).some(isActive);
  const armCount = evaluation.experimentArms?.length || 1;
  const perArm = evaluation.models.reduce(
    (sum, model, index) =>
      sum + (selection === null || selection.includes(index) ? model.count : 0),
    0,
  );
  const count = perArm * armCount;
  const models = [
    ...new Set(
      (sessions ?? []).map((session) => `${session.harness}/${session.model}`),
    ),
  ];

  return (
    <div className="eval-report">
      <PageTitle title={evaluation.title}>
        <Button
          nativeButton={false}
          variant="outline"
          render={
            <a href={`#evals/${id}/edit`}>
              <IconPencil aria-hidden="true" /> Edit evaluation
            </a>
          }
        />
        <Button
          type="button"
          variant={evaluation.models.length ? "outline" : "primary"}
          onClick={() => setLoadingFile(true)}
        >
          <IconUpload aria-hidden="true" />
          Load session file
        </Button>
        {evaluation.models.length > 1 && (
          <Popover>
            <PopoverTrigger render={<Button variant="outline" />}>
              <IconFilter aria-hidden="true" /> Select models
            </PopoverTrigger>
            <PopoverContent
              align="end"
              aria-label="Models for the next run"
              className="run-model-picker"
            >
              <fieldset disabled={starting}>
                <legend>Models for the next run</legend>
                {evaluation.models.map((config, index) => (
                  <label
                    className="checkbox"
                    key={`${config.harness}/${config.model}/${index}`}
                  >
                    <input
                      type="checkbox"
                      checked={selection === null || selection.includes(index)}
                      onChange={(event) => {
                        const current =
                          selection ?? evaluation.models.map((_, i) => i);
                        setSelection(
                          event.target.checked
                            ? [...current, index]
                            : current.filter((i) => i !== index),
                        );
                      }}
                    />
                    <ModelKey value={`${config.harness}/${config.model}`} /> ·{" "}
                    {config.effort} · {config.count}{" "}
                    {config.count === 1 ? "session" : "sessions"}
                  </label>
                ))}
              </fieldset>
            </PopoverContent>
          </Popover>
        )}
        {evaluation.models.length > 0 && (
          <Button
            type="button"
            variant="primary"
            disabled={starting || count === 0}
            onClick={() => void run()}
          >
            {starting ? (
              <StatusIcon name="spinner" />
            ) : (
              <IconPlay aria-hidden="true" />
            )}
            {starting
              ? "Preparing sessions..."
              : `Run ${count} ${running ? "more " : ""}${count === 1 ? "session" : "sessions"}`}
          </Button>
        )}
      </PageTitle>
      {loadingFile && (
        <LoadSessionDialog
          onClose={() => setLoadingFile(false)}
          onLoad={async ({ file, memo }) => {
            const body = new FormData();
            body.set("file", file);
            body.set("memo", memo);
            const { batchId } = await api<{ batchId: string }>(
              `/evals/${id}/session-file`,
              { method: "POST", body },
            );
            setLoadingFile(false);
            setBatch(batchId);
            setRunError("");
            setMessage(
              "Organic session loaded. The judge will check the recorded activity.",
            );
            refresh();
          }}
        />
      )}
      <p className="report-context">
        {armCount > 1 ? "Experiment evaluation" : "Open-ended evaluation"}
        <span>Revision {evaluation.revision}</span>
        {armCount > 1 && (
          <span>
            Next run · {perArm} sessions per arm × {armCount} arms
          </span>
        )}
      </p>
      <Notice error={runError || (allSessions ? sessionsError : undefined)} />
      <Feedback message={message} />
      <HumanActionsPanel scope="evaluation" resourceId={id} />
      {starting && (
        <output className="loading-state">
          <StatusIcon name="spinner" />
          Preparing workspaces and starting sessions…
        </output>
      )}
      {activeElsewhere.length > 0 && (
        <div className="active-run-notice">
          <span className="status-note">
            <StatusIcon name="spinner" />
            {activeElsewhere.length}{" "}
            {activeElsewhere.length === 1 ? "session is" : "sessions are"}{" "}
            active in other runs.
          </span>
          <Button
            variant="outline"
            type="button"
            onClick={() => setBatch(activeElsewhere[0]?.batchId ?? "latest")}
          >
            <IconActivity aria-hidden="true" />
            View active run
          </Button>
        </div>
      )}
      {allSessions ? (
        <>
          <section className="panel run-summary">
            <CardHeading
              icon={IconActivity}
              title="Run report"
              description={
                sessions[0]
                  ? `Revision ${definition.revision} · ${new Date(sessions[0].createdAt).toLocaleString()}`
                  : undefined
              }
            >
              {batches.length > 0 && (
                <Field label="Run">
                  <Choice
                    value={selectedBatch}
                    onValueChange={setBatch}
                    options={[
                      { value: "latest", label: "Latest run" },
                      ...batches.map((id) => {
                        const run = originals.filter(
                          (session) => session.batchId === id,
                        );
                        const [first] = run;
                        if (!first) return { value: id, label: id };
                        const count =
                          first.snapshot.evaluation.responseOverrides?.length ??
                          0;
                        return {
                          value: id,
                          label: `${new Date(first.createdAt).toLocaleString()} · ${first.origin === "organic" ? "Organic · " : ""}Revision ${first.snapshot.evaluation.revision} · ${first.snapshot.experimentArm ? `${experimentGroups(run).length} arms` : `${count} ${count === 1 ? "override" : "overrides"}`} · ${run.length} ${run.length === 1 ? "session" : "sessions"}`,
                        };
                      }),
                    ]}
                  />
                </Field>
              )}
            </CardHeading>
            <h3 className="report-label">Prompt</h3>
            <p className="report-prompt">{definition.prompt}</p>
            {definition.revision !== evaluation.revision && (
              <p className="info-note">
                You are viewing saved results from revision{" "}
                {definition.revision}. Editing or running this evaluation uses
                the current revision {evaluation.revision}.
              </p>
            )}
            <RunProgress sessions={sessions} />
            {allSessions.length === 0 && (
              <p className="run-empty">
                Run an evaluation or load a session file to see results here.
              </p>
            )}
          </section>
          <Tabs
            value={view}
            onValueChange={(value) => setView(String(value))}
            className="report-views"
          >
            <TabsList aria-label="Evaluation report views">
              <TabsTrigger value="results">
                <IconListCheck aria-hidden="true" />
                Results
              </TabsTrigger>
              <TabsTrigger value="sessions">
                <IconTerminal aria-hidden="true" />
                Agent sessions
                <span className="tab-count">{allSessions.length}</span>
              </TabsTrigger>
              <TabsTrigger value="configuration">
                <IconGear aria-hidden="true" />
                Configuration
              </TabsTrigger>
            </TabsList>
            <TabsContent value="results" className="report-stack">
              {groups.length > 0 ? (
                <ExperimentResults
                  key={sessions[0]?.batchId}
                  criteria={definition.criteria}
                  groups={groups}
                />
              ) : (
                <CriteriaResults
                  definition={definition}
                  sessions={sessions}
                  models={models}
                />
              )}
              {!groups.length && (
                <RunComparison sessions={sessions} definition={definition} />
              )}
              {sessions.length > 0 && <UsageSummary sessions={sessions} />}
            </TabsContent>
            <TabsContent
              value="configuration"
              className="report-stack report-configuration"
            >
              <EvalConfiguration
                {...(sessions[0]?.origin === "organic" && {
                  recordedModels: models,
                })}
                definition={definition}
                resources={resources}
                snapshot={sessions[0]?.snapshot}
              />
              <div className="panel override-groups">
                {armRules.length ? (
                  armRules.map((arm) => (
                    <ResponseOverrideList
                      key={arm.id}
                      title={`${arm.name} overrides`}
                      rules={arm.responseOverrides}
                      servers={sessions[0]?.snapshot.mcps ?? resources?.mcps}
                    />
                  ))
                ) : (
                  <ResponseOverrideList
                    title={
                      sessions.length
                        ? "Overrides used in this run"
                        : "Current response overrides"
                    }
                    rules={definition.responseOverrides}
                    servers={sessions[0]?.snapshot.mcps ?? resources?.mcps}
                  />
                )}
              </div>
            </TabsContent>
            <TabsContent value="sessions" className="report-stack">
              <section className="panel">
                <CardHeading
                  icon={IconTerminal}
                  title="Agent sessions"
                  description={
                    selectedRunOnly
                      ? "Sessions from the selected run."
                      : "Sessions from all runs of this evaluation."
                  }
                >
                  {batches.length > 1 && (
                    <label className="checkbox">
                      <input
                        type="checkbox"
                        checked={selectedRunOnly}
                        onChange={(event) =>
                          setSelectedRunOnly(event.target.checked)
                        }
                      />
                      Selected run only
                    </label>
                  )}
                </CardHeading>
                <SessionsTable
                  sessions={selectedRunOnly ? sessions : allSessions}
                />
              </section>
            </TabsContent>
          </Tabs>
        </>
      ) : (
        <RequestState error={sessionsError} retry={refresh} />
      )}
    </div>
  );
}
