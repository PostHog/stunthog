import { IconCopy, IconPlus, IconX } from "@posthog/icons";
import {
  Button,
  Input,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@posthog/quill";
import { useState } from "react";
import stuntHedgehog from "../../../images/posthog-hedgehog-evel.png";
import { api, useApi } from "../api.js";
import { Acceptance, Notice, PageTitle } from "../components.js";
import { EmptyState, RequestState } from "../PageState.js";
import { isActive } from "../sessions/session-filters.js";
import { statusIconName } from "../status/Status.js";
import { StatusIcon } from "../status/StatusIcon.js";
import type { EvalRow, EvaluationData } from "../types.js";
import { passesSession } from "./acceptance.js";

function RecentSessions({ sessions }: { sessions: EvalRow["sessions"] }) {
  const latest = sessions[0];
  if (!latest) return <span className="muted">Not run</span>;
  return (
    <>
      <ol
        className="session-history-marks"
        aria-label="Recent sessions, oldest first"
      >
        {sessions
          .slice(0, 6)
          .reverse()
          .map((session) => {
            const label = `${session.model} · ${session.status} · ${new Date(session.createdAt).toLocaleString()}`;
            return (
              <li key={session.id}>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <a
                        href={`#sessions/${session.id}`}
                        data-state={session.status}
                        aria-label={label}
                      >
                        <StatusIcon name={statusIconName(session.status)} />
                      </a>
                    }
                  />
                  <TooltipContent>{label}</TooltipContent>
                </Tooltip>
              </li>
            );
          })}
      </ol>
      <small>{new Date(latest.createdAt).toLocaleString()}</small>
    </>
  );
}

export function EvalList() {
  const { data, error, refresh } = useApi<EvalRow[]>("/evals", true);
  const [search, setSearch] = useState("");
  const [duplicating, setDuplicating] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const filtered =
    data?.filter((item) =>
      `${item.title} ${item.prompt}`
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
    ) ?? [];

  async function duplicate(item: EvalRow) {
    setDuplicating(item.id);
    setActionError("");

    try {
      const copy = await api<EvaluationData>(`/evals/${item.id}/duplicate`, {
        method: "POST",
      });

      location.hash = `evals/${copy.id}/edit`;
    } catch (error) {
      setActionError(String(error));
      setDuplicating(null);
    }
  }

  return (
    <>
      <PageTitle title="Evaluations">
        {data?.length !== 0 && (
          <Button
            nativeButton={false}
            variant="primary"
            render={
              <a href="#evals/new">
                <IconPlus aria-hidden="true" /> New evaluation
              </a>
            }
          />
        )}
      </PageTitle>
      <p className="description">
        Define a task, choose its resources, and compare how each harness and
        model performs.
      </p>
      {data ? (
        <>
          <Notice error={error || actionError} />
          <div className="panel">
            {data.length > 0 && (
              <div className="toolbar">
                <Input
                  aria-label="Search evaluations"
                  type="search"
                  placeholder="Search evaluations"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
                <span className="muted">
                  {filtered.length} of {data.length} evaluations
                </span>
              </div>
            )}
            {filtered.length > 0 && (
              <>
                <div className="responsive-results evaluation-results">
                  <Table fullWidth size="sm">
                    <TableHeader>
                      <TableRow>
                        <TableHead className="evaluation-name-column">
                          Evaluation
                        </TableHead>
                        <TableHead>Criteria</TableHead>
                        <TableHead>Recent sessions</TableHead>
                        <TableHead>Average acceptance</TableHead>
                        <TableHead>Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filtered.map((item) => (
                        <TableRow key={item.id}>
                          <TableCell
                            data-label="Evaluation"
                            className="evaluation-name-column"
                          >
                            <a href={`#evals/${item.id}`}>{item.title}</a>
                            {item.sessions.some(isActive) && (
                              <span className="eval-active status-note">
                                <StatusIcon name="spinner" />
                                Run in progress
                              </span>
                            )}
                            <p className="cell-description">{item.prompt}</p>
                          </TableCell>
                          <TableCell data-label="Criteria">
                            {item.criteria.length}
                          </TableCell>
                          <TableCell data-label="Recent sessions">
                            <RecentSessions sessions={item.sessions} />
                          </TableCell>
                          <TableCell data-label="Average acceptance">
                            <Acceptance
                              unit="sessions"
                              decisions={item.sessions
                                .filter((session) => !isActive(session))
                                .map((session) => ({
                                  passed: passesSession(session),
                                }))}
                            />
                          </TableCell>
                          <TableCell data-label="Actions">
                            <Button
                              variant="outline"
                              type="button"
                              disabled={duplicating !== null}
                              aria-label={`Duplicate ${item.title}`}
                              onClick={() => void duplicate(item)}
                            >
                              {duplicating === item.id ? (
                                <StatusIcon name="spinner" />
                              ) : (
                                <IconCopy aria-hidden="true" />
                              )}
                              {duplicating === item.id
                                ? "Duplicating…"
                                : "Duplicate"}
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <p className="section-note">
                  Average acceptance includes finished sessions among the last
                  100 sessions for each evaluation.
                </p>
              </>
            )}
            {data.length > 0 && filtered.length === 0 && (
              <EmptyState title="No matching evaluations">
                <Button type="button" onClick={() => setSearch("")}>
                  <IconX aria-hidden="true" />
                  Clear search
                </Button>
              </EmptyState>
            )}
            {data.length === 0 && (
              <div className="eval-welcome">
                <img src={stuntHedgehog} alt="" width="180" height="180" />
                <div>
                  <h2>Create your first evaluation</h2>
                  <p>
                    Add a prompt and criteria. Choose the harnesses and models
                    to test.
                  </p>
                  <p>
                    First time here? <a href="#credentials">Add an API key</a>{" "}
                    and <a href="#harnesses">check your harness</a>.
                  </p>
                  <Button
                    nativeButton={false}
                    variant="primary"
                    render={
                      <a href="#evals/new">
                        <IconPlus aria-hidden="true" /> Create evaluation
                      </a>
                    }
                  />
                </div>
              </div>
            )}
          </div>
        </>
      ) : (
        <RequestState error={error} retry={refresh} />
      )}
    </>
  );
}
