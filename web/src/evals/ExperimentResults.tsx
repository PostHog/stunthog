import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@posthog/quill";
import { useState } from "react";
import { Choice } from "../Choice.js";
import { Field } from "../components.js";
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
  const displayName = useModelName();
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
    <section className="section">
      <div className="section-heading">
        <h2>Experiment results</h2>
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
      </div>
      <div className="table-scroll">
        <Table fullWidth size="sm">
          <TableHeader>
            <TableRow>
              <TableHead>Criterion</TableHead>
              {columns.map(({ arm, sessions }) => (
                <TableHead key={arm.id}>
                  {arm.name}
                  <small>
                    {arm.position === 0 ? "Control" : "Variant"} ·{" "}
                    {sessions.filter((s) => !isActive(s)).length}/
                    {sessions.length} finished ·{" "}
                    {sessions.filter((s) => s.status === "failed").length}{" "}
                    failed
                  </small>
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {criteria.map((criterion) => {
              const cells = columns.map(({ sessions }) => {
                const assessed = sessions.flatMap((s) => {
                  const decision = s.decisions.find(
                    (d) => d.criterionSnapshotId === criterion.id,
                  );
                  return decision
                    ? [{ session: s, passed: decision.passed }]
                    : [];
                });
                const passed = assessed.filter((item) => item.passed).length;
                return {
                  assessed,
                  passed,
                  rate: assessed.length
                    ? (100 * passed) / assessed.length
                    : null,
                };
              });
              const baseline =
                columns[0]?.arm.position === 0 ? cells[0]?.rate : null;
              return (
                <TableRow key={criterion.id}>
                  <TableCell>{criterion.description}</TableCell>
                  {cells.map(({ assessed, passed, rate }, index) => {
                    const delta =
                      baseline != null && rate !== null && index > 0
                        ? Number((rate - baseline).toFixed(1))
                        : null;
                    return (
                      <TableCell key={columns[index]?.arm.id}>
                        {rate === null ? (
                          "Not assessed"
                        ) : (
                          <details>
                            <summary>
                              {passed}/{assessed.length} ·{" "}
                              {Number(rate.toFixed(1))}%{" "}
                              {delta !== null && (
                                <strong>
                                  ({delta > 0 ? "+" : ""}
                                  {delta} pp)
                                </strong>
                              )}
                            </summary>
                            <ul>
                              {assessed.map(({ session, passed }) => (
                                <li key={session.id}>
                                  <a href={`#sessions/${session.id}`}>
                                    {displayName(
                                      session.harness,
                                      session.model,
                                    )}{" "}
                                    · {session.id.slice(0, 8)} ·{" "}
                                    {passed ? "Passed" : "Failed"}
                                  </a>
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </TableCell>
                    );
                  })}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      <p className="section-note">
        Counts show passed checks out of assessed checks. Differences use
        percentage points from control.
      </p>
    </section>
  );
}
