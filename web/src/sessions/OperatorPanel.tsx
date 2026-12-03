import { IconArrowRight, IconRefresh } from "@posthog/icons";
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@posthog/quill";
import { z } from "zod";
import { duration, money, Notice, number } from "../components.js";
import { ModelReference } from "../models/ModelReference.js";
import { StatusIcon } from "../status/StatusIcon.js";
import type { EventRow, Session } from "../types.js";
import type { TranscriptEntry } from "./transcript/types.js";

const decisionSchema = z.object({
  type: z.literal("operator_decision"),
  turn: z.number(),
  action: z.enum(["reply", "stop", "request_human"]),
  humanAction: z
    .object({
      title: z.string(),
      instructions: z.string(),
      url: z.string().nullable(),
    })
    .nullish(),
  reply: z.string().nullable(),
  summary: z.string(),
  evidence: z.array(z.number()),
  contextOmitted: z.boolean(),
  durationMs: z.number(),
});
const errorSchema = z.object({
  type: z.literal("operator_error"),
  error: z.string(),
});
const humanResultSchema = z.object({
  type: z.literal("human_action_resolved"),
  status: z.enum(["completed", "declined"]),
  response: z.string().nullable(),
  durationMs: z.number(),
});

export function OperatorPanel({
  session,
  events,
  error,
  onLoad,
  onEvidence,
  agentEntries = [],
}: {
  session: Session;
  events: EventRow[];
  error: string;
  onLoad?: () => void;
  onEvidence: (sequence: number) => void;
  agentEntries?: TranscriptEntry[];
}) {
  const operator = session.snapshot.operator;
  if (!operator) return null;
  const usage = session.operatorUsage;
  const last = events.at(-1)?.event as
    | { type?: string; action?: string }
    | undefined;
  const waiting =
    session.status === "running" && last?.type === "operator_started";
  const waitingForHuman =
    session.status === "running" &&
    (last?.type === "human_action_requested" ||
      last?.action === "request_human");
  return (
    <section
      className="operator-panel ph-no-capture"
      aria-label="Synthetic operator"
      data-ph-mask
    >
      <h2>{operator.persona.title}</h2>
      <ModelReference harness="openrouter" model={operator.model} />
      <p className="preserve-lines">{operator.persona.description}</p>
      <div className="stats-row">
        <span>
          Tokens <strong>{number(usage?.total ?? null)}</strong>
        </span>
        <span>
          Estimated USD <strong>{money(usage?.costUsd ?? null)}</strong>
        </span>
      </div>
      {waiting && (
        <output className="operator-status">
          <StatusIcon name="spinner" /> Operator is preparing a reply.
        </output>
      )}
      {waitingForHuman && (
        <output className="operator-status">
          Waiting for a human action. Open Agent logs to respond.
        </output>
      )}
      <Notice error={error} />
      {!events.length && (
        <p className="muted">
          {session.status === "running"
            ? "The operator waits for the agent."
            : "This session has no operator decisions."}
        </p>
      )}
      <ol className="operator-decisions">
        {events.map((row) => {
          const humanResult = humanResultSchema.safeParse(row.event);
          if (humanResult.success)
            return (
              <li key={row.id}>
                <header>
                  <strong>
                    {humanResult.data.status === "completed"
                      ? "Human reported completion"
                      : "Human declined the action"}
                  </strong>
                  <span className="muted">
                    {duration(humanResult.data.durationMs)}
                  </span>
                </header>
                {humanResult.data.response && (
                  <p className="preserve-lines">{humanResult.data.response}</p>
                )}
              </li>
            );
          if (
            (row.event as { type?: string })?.type === "human_action_cancelled"
          )
            return <li key={row.id}>Human action cancelled.</li>;
          const failure = errorSchema.safeParse(row.event);
          if (failure.success)
            return (
              <li key={row.id}>
                <Notice error={failure.data.error} />
              </li>
            );
          const parsed = decisionSchema.safeParse(row.event);
          if (!parsed.success) return null;
          const decision = parsed.data;
          const delivered = agentEntries.some(
            (entry) =>
              entry.kind === "user" &&
              entry.sequence > row.sequence &&
              entry.text === decision.reply,
          );
          return (
            <li key={row.id}>
              <header>
                <strong>
                  {decision.action === "reply"
                    ? delivered
                      ? "Reply sent"
                      : "Reply recorded"
                    : decision.action === "request_human"
                      ? "Human action requested"
                      : "Conversation ended"}
                </strong>
                <span className="muted">{duration(decision.durationMs)}</span>
              </header>
              {decision.reply && (
                <p className="preserve-lines">{decision.reply}</p>
              )}
              {decision.action === "request_human" && decision.humanAction && (
                <>
                  <h3 className="operator-decision-heading">
                    {decision.humanAction.title}
                  </h3>
                  <p className="preserve-lines">
                    {decision.humanAction.instructions}
                  </p>
                  {decision.humanAction.url && (
                    <p className="human-action-url">
                      <code>{decision.humanAction.url}</code>
                    </p>
                  )}
                </>
              )}
              <h3 className="operator-decision-heading">Decision summary</h3>
              <p>{decision.summary}</p>
              {decision.evidence.map((sequence) => (
                <Button
                  key={sequence}
                  type="button"
                  size="inline"
                  variant="link"
                  className="operator-evidence-link"
                  onClick={() => onEvidence(sequence)}
                >
                  <IconArrowRight aria-hidden="true" /> Trace #{sequence}
                </Button>
              ))}
              {decision.contextOmitted && (
                <p className="muted">
                  The operator received part of the earlier trace because the
                  context reached its limit.
                </p>
              )}
              <Collapsible>
                <CollapsibleTrigger>Raw operator event</CollapsibleTrigger>
                <CollapsibleContent>
                  <pre className="configuration">
                    {JSON.stringify(row.event, null, 2)}
                  </pre>
                </CollapsibleContent>
              </Collapsible>
            </li>
          );
        })}
      </ol>
      {onLoad && (
        <Button type="button" onClick={onLoad}>
          <IconRefresh aria-hidden="true" />{" "}
          {error ? "Retry operator events" : "Load more operator events"}
        </Button>
      )}
    </section>
  );
}
