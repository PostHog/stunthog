import {
  IconArrowRight,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconCircleDashed,
  IconFlask,
  IconTerminal,
  IconTrending,
  IconXCircle,
} from "@posthog/icons";
import { Button } from "@posthog/quill";
import { useId, useState } from "react";
import { Choice } from "../Choice.js";
import { CardHeading, Field } from "../components.js";
import { useModelName } from "../models/ModelReference.js";
import { isActive } from "../sessions/session-filters.js";
import type { EvaluationData, Session } from "../types.js";

export function experimentGroups(sessions: Session[]) {
  const groups = new Map<
    string,
    {
      arm: NonNullable<Session["snapshot"]["experimentArm"]>;
      sessions: Session[];
    }
  >();
  for (const session of sessions) {
    const arm = session.snapshot.experimentArm;
    if (!arm || session.origin !== "synthetic" || session.parentSessionId)
      continue;
    const group = groups.get(arm.id) ?? { arm, sessions: [] };
    group.sessions.push(session);
    groups.set(arm.id, group);
  }
  return [...groups.values()].sort((a, b) => a.arm.position - b.arm.position);
}

export function ExperimentResults({
  groups,
  criteria,
}: {
  groups: ReturnType<typeof experimentGroups>;
  criteria: EvaluationData["criteria"];
}) {
  const [selected, setSelected] = useState("");
  const models = [
    ...new Set(
      groups.flatMap((group) =>
        group.sessions.map((s) => `${s.harness}/${s.model}`),
      ),
    ),
  ];
  const columns = groups.map((group) => ({
    ...group,
    sessions: group.sessions.filter(
      (s) => !selected || `${s.harness}/${s.model}` === selected,
    ),
  }));
  return (
    <section className="panel">
      <CardHeading
        icon={IconFlask}
        title="Experiment results"
        description="Pass rates include assessed sessions. Differences from control use percentage points."
      >
        <Field label="Model">
          <Choice
            value={selected || "all"}
            onValueChange={(v) => setSelected(v === "all" ? "" : v)}
            options={[
              { value: "all", label: "All models" },
              ...models.map((model) => ({ value: model, label: model })),
            ]}
          />
        </Field>
      </CardHeading>
      {criteria.map((criterion) => {
        const results = columns.map(({ arm, sessions }) => {
          const outcomes = sessions.map((session) => ({
            session,
            passed: session.decisions.find(
              (d) => d.criterionSnapshotId === criterion.id,
            )?.passed,
          }));
          const passed = outcomes.filter((o) => o.passed === true).length;
          const failed = outcomes.filter((o) => o.passed === false).length;
          const assessed = passed + failed;
          return {
            arm,
            outcomes,
            passed,
            failed,
            rate: assessed ? (100 * passed) / assessed : null,
          };
        });
        const baseline = results.find(({ arm }) => arm.position === 0)?.rate;
        return (
          <section key={criterion.id} className="experiment-criterion">
            <h3>{criterion.description}</h3>
            <div className="experiment-arms">
              {results.map(({ arm, outcomes, passed, failed, rate }) => {
                const delta =
                  arm.position > 0 && baseline != null && rate !== null
                    ? Number((rate - baseline).toFixed(1))
                    : null;
                return (
                  <ArmResult
                    key={`${arm.id}/${selected}`}
                    arm={arm}
                    outcomes={outcomes}
                    passed={passed}
                    failed={failed}
                    rate={rate}
                    delta={delta}
                  />
                );
              })}
            </div>
          </section>
        );
      })}
    </section>
  );
}

function ArmResult({
  arm,
  outcomes,
  passed,
  failed,
  rate,
  delta,
}: {
  arm: NonNullable<Session["snapshot"]["experimentArm"]>;
  outcomes: { session: Session; passed: boolean | undefined }[];
  passed: number;
  failed: number;
  rate: number | null;
  delta: number | null;
}) {
  const [show, setShow] = useState<
    "all" | "passed" | "failed" | "unassessed" | null
  >(null);
  const listId = useId();
  const displayName = useModelName();
  const total = outcomes.length;
  const finished = outcomes.filter(({ session }) => !isActive(session)).length;
  const failures = outcomes.filter(
    ({ session }) => session.status === "failed",
  ).length;
  const passedEnd = total ? (100 * passed) / total : 0;
  const assessedEnd = total ? (100 * (passed + failed)) / total : 0;
  const categories = [
    { key: "passed", label: "passed", count: passed, icon: IconCheckCircle },
    { key: "failed", label: "failed", count: failed, icon: IconXCircle },
    {
      key: "unassessed",
      label: "not assessed",
      count: total - passed - failed,
      icon: IconCircleDashed,
    },
  ] as const;
  return (
    <section className="experiment-arm-result">
      <header>
        <h4>{arm.name}</h4>
        {arm.position === 0 && arm.name !== "Control" && (
          <span className="muted">Control</span>
        )}
        {delta !== null && (
          <span
            className={`arm-delta ${delta > 0 ? "pass" : delta < 0 ? "fail" : "muted"}`}
          >
            {delta === 0 ? (
              <IconArrowRight aria-hidden="true" />
            ) : (
              <IconTrending aria-hidden="true" />
            )}
            {delta > 0 ? "+" : ""}
            {delta} pp vs. control
          </span>
        )}
      </header>
      <div className="arm-outcomes">
        <div
          className="outcome-ring"
          aria-hidden="true"
          style={{
            background: `conic-gradient(var(--success-foreground) 0 ${passedEnd}%, var(--destructive-foreground) ${passedEnd}% ${assessedEnd}%, var(--outcome-pending) ${assessedEnd}% 100%)`,
          }}
        >
          <span>
            {total}
            <small>{total === 1 ? "session" : "sessions"}</small>
          </span>
        </div>
        <div>
          <small>Assessed pass rate</small>
          <strong className="arm-pass-rate">
            {rate === null ? "Not assessed" : `${Number(rate.toFixed(1))}%`}
          </strong>
        </div>
      </div>
      <fieldset
        className="outcome-counts"
        aria-label={`${arm.name} session outcomes`}
      >
        {categories.map(({ key, label, count, icon: Icon }) => (
          <Button
            key={key}
            size="sm"
            className={key}
            disabled={!count}
            aria-controls={listId}
            aria-pressed={show === key}
            aria-label={`Show ${count} ${label} ${count === 1 ? "session" : "sessions"} for ${arm.name}`}
            onClick={() => setShow(show === key ? null : key)}
          >
            <Icon aria-hidden="true" />
            {count} {label}
          </Button>
        ))}
      </fieldset>
      <footer className="arm-sessions">
        {total > 0 ? (
          <>
            <Button
              type="button"
              size="inline"
              variant="link-foreground"
              aria-expanded={show !== null}
              aria-controls={listId}
              onClick={() => setShow(show === null ? "all" : null)}
            >
              {show === null ? (
                <IconChevronRight aria-hidden="true" />
              ) : (
                <IconChevronDown aria-hidden="true" />
              )}
              {show === null ? "View sessions" : "Hide sessions"}
            </Button>
            <small>
              {finished}/{total} finished
              {failures > 0 &&
                ` · ${failures} execution ${failures === 1 ? "failure" : "failures"}`}
            </small>
          </>
        ) : (
          <small>No sessions for this model.</small>
        )}
      </footer>
      <ul id={listId} hidden={show === null} className="arm-traces">
        {show &&
          outcomes.map(({ session, passed }) => {
            const key =
              passed === undefined
                ? "unassessed"
                : passed
                  ? "passed"
                  : "failed";
            if (show !== "all" && show !== key) return null;
            return (
              <li key={session.id}>
                <a href={`#sessions/${session.id}`}>
                  <IconTerminal aria-hidden="true" />
                  <span>
                    {displayName(session.harness, session.model)} ·{" "}
                    {session.id.slice(0, 8)}
                  </span>
                  <small>
                    {passed === undefined
                      ? "Not assessed"
                      : passed
                        ? "Passed"
                        : "Failed"}
                  </small>
                </a>
              </li>
            );
          })}
      </ul>
    </section>
  );
}
