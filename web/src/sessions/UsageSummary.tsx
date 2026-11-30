import { IconClock } from "@posthog/icons";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@posthog/quill";
import { CardHeading, duration, money, number } from "../components.js";
import { ModelKey } from "../models/ModelReference.js";
import type { Session } from "../types.js";

import { isActive } from "./session-filters.js";

export function UsageSummary({ sessions }: { sessions: Session[] }) {
  const groups = new Map<
    string,
    {
      executions: number;
      input: number;
      output: number;
      cache: number;
      total: number;
      cost: number;
      priced: number;
      measured: number;
    }
  >();

  // Group agent and judge usage by the model that actually incurred it.
  for (const session of sessions) {
    for (const [phase, result] of [
      ["agent", session.agentResult],
      ["judge", session.judgeResult],
    ] as const) {
      if (!result) continue;

      const settings =
        phase === "agent"
          ? { harness: session.harness, model: session.model }
          : session.snapshot.evaluation.judge;
      const key = `${settings.harness} / ${settings.model}`;
      const value = groups.get(key) ?? {
        executions: 0,
        input: 0,
        output: 0,
        cache: 0,
        total: 0,
        cost: 0,
        priced: 0,
        measured: 0,
      };

      value.executions++;

      if (result.usage) {
        value.measured++;
        value.input += result.usage.input;
        value.output += result.usage.output;
        value.cache += result.usage.cacheRead + result.usage.cacheWrite;
        value.total += result.usage.total;

        if (result.usage.costUsd !== null) {
          value.cost += result.usage.costUsd;
          value.priced++;
        }
      }

      groups.set(key, value);
    }
  }

  const values = [...groups.values()];
  const total = values.reduce((sum, value) => sum + value.total, 0);
  const cost = values.reduce((sum, value) => sum + value.cost, 0);
  const priced = values.reduce((sum, value) => sum + value.priced, 0);
  const measured = values.reduce((sum, value) => sum + value.measured, 0);
  const executions = values.reduce((sum, value) => sum + value.executions, 0);
  const starts = sessions.map((session) =>
    new Date(session.startedAt ?? session.createdAt).getTime(),
  );
  const elapsed =
    sessions.length && sessions.every((s) => s.finishedAt || isActive(s))
      ? Math.max(
          ...sessions.map((s) =>
            s.finishedAt ? new Date(s.finishedAt).getTime() : Date.now(),
          ),
        ) - Math.min(...starts)
      : null;

  return (
    <section className="panel">
      <CardHeading icon={IconClock} title="Run statistics" />
      <div className="stats-row">
        <span>
          Elapsed{" "}
          <strong>
            {elapsed === null ? "Unavailable" : duration(elapsed)}
          </strong>
        </span>
        <span>
          Tokens <strong>{measured ? number(total) : "Unavailable"}</strong>
          {measured > 0 && measured < executions && " (partial)"}
        </span>
        <span>
          Estimated USD <strong>{priced ? money(cost) : "Unavailable"}</strong>
          {priced > 0 && priced < executions && " (partial)"}
        </span>
        <span>
          Sessions <strong>{sessions.length}</strong>
        </span>
      </div>
      <p className="muted">
        {sessions.every((s) => s.origin === "organic")
          ? "Usage covers the judge for this import."
          : "Includes task agents and judges."}{" "}
        {executions > 0
          ? `Providers reported a cost for ${priced} of ${executions} executions. Actual charges can differ.`
          : "No usage records are available."}
      </p>
      {groups.size > 0 && (
        <Collapsible>
          <CollapsibleTrigger>Usage by harness and model</CollapsibleTrigger>
          <CollapsibleContent>
            <div className="table-scroll">
              <Table fullWidth size="sm">
                <TableHeader>
                  <TableRow>
                    <TableHead>Harness / model</TableHead>
                    <TableHead>Executions</TableHead>
                    <TableHead>Input</TableHead>
                    <TableHead>Output</TableHead>
                    <TableHead>Cached</TableHead>
                    <TableHead>Total tokens</TableHead>
                    <TableHead>Estimated USD</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {[...groups.entries()].map(([key, value]) => (
                    <TableRow key={key}>
                      <TableCell>
                        <ModelKey value={key} />
                      </TableCell>
                      <TableCell>{value.executions}</TableCell>
                      <TableCell>
                        {value.measured ? number(value.input) : "—"}
                      </TableCell>
                      <TableCell>
                        {value.measured ? number(value.output) : "—"}
                      </TableCell>
                      <TableCell>
                        {value.measured ? number(value.cache) : "—"}
                      </TableCell>
                      <TableCell>
                        {value.measured ? number(value.total) : "Unavailable"}
                        {value.measured > 0 &&
                          value.measured < value.executions && (
                            <small>Partial usage</small>
                          )}
                      </TableCell>
                      <TableCell>
                        {value.priced ? money(value.cost) : "Unavailable"}
                        {value.priced > 0 &&
                          value.priced < value.executions && (
                            <small>Partial cost</small>
                          )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
    </section>
  );
}
