import {
  IconCalendar,
  IconClock,
  IconDatabase,
  IconFolder,
  IconListCheck,
  IconPerson,
  IconPlug,
  IconReceipt,
  IconShuffle,
  IconSort,
  IconStack,
} from "@posthog/icons";
import { duration, money, number } from "../components.js";
import type { Session } from "../types.js";

function DetailLabel({
  icon: Icon,
  children,
}: {
  icon: typeof IconPerson;
  children: string;
}) {
  return (
    <dt>
      <Icon aria-hidden="true" />
      {children}
    </dt>
  );
}

export function SessionMetadata({ session }: { session: Session }) {
  const snapshot = session.snapshot;
  const partialTokens =
    !!snapshot.operator &&
    !session.operatorUsage &&
    session.totalTokens != null;

  return (
    <dl className="session-metadata">
      <div>
        <DetailLabel icon={IconFolder}>Source</DetailLabel>
        <dd>{session.origin === "organic" ? "Organic" : "Synthetic"}</dd>
      </div>
      {session.memo && (
        <div>
          <DetailLabel icon={IconFolder}>Memo</DetailLabel>
          <dd>{session.memo}</dd>
        </div>
      )}
      {session.origin !== "organic" && (
        <>
          {(snapshot.operator || snapshot.persona) && (
            <div>
              <DetailLabel icon={IconPerson}>
                {snapshot.operator ? "Synthetic operator" : "Agent persona"}
              </DetailLabel>
              <dd>
                {snapshot.operator?.persona.title ?? snapshot.persona?.title}
              </dd>
            </div>
          )}
          <div>
            <DetailLabel icon={IconFolder}>Environment</DetailLabel>
            <dd>{snapshot.environment?.title ?? "Empty workspace"}</dd>
          </div>
          <div>
            <DetailLabel icon={IconPlug}>Skills / MCP servers</DetailLabel>
            <dd>
              {snapshot.skills.length} / {snapshot.mcps.length}
            </dd>
          </div>
          <div>
            <DetailLabel icon={IconShuffle}>Intercepted calls</DetailLabel>
            <dd>{number(session.interceptedCalls)}</dd>
          </div>
        </>
      )}
      <div>
        <DetailLabel icon={IconCalendar}>
          {session.origin === "organic" ? "Judge started" : "Started"}
        </DetailLabel>
        <dd>
          {session.startedAt
            ? new Date(session.startedAt).toLocaleString()
            : "Not started"}
        </dd>
      </div>
      <div>
        <DetailLabel icon={IconClock}>Duration</DetailLabel>
        <dd>{duration(session.durationMs)}</dd>
        {session.agentResult && (
          <dd className="muted">
            Agent {duration(session.agentResult.durationMs)}
          </dd>
        )}
        {session.judgeResult && (
          <dd className="muted">
            Judge {duration(session.judgeResult.durationMs)}
          </dd>
        )}
      </div>
      <div>
        <DetailLabel icon={IconSort}>Tokens in / out</DetailLabel>
        <dd>
          {number(session.inputTokens)} / {number(session.outputTokens)}
          {partialTokens && " (partial)"}
        </dd>
      </div>
      <div>
        <DetailLabel icon={IconDatabase}>Cache read / write</DetailLabel>
        <dd>
          {number(session.cacheRead)} / {number(session.cacheWrite)}
          {partialTokens && " (partial)"}
        </dd>
      </div>
      <div>
        <DetailLabel icon={IconStack}>Total tokens</DetailLabel>
        <dd>
          {number(session.totalTokens)}
          {partialTokens && " (partial)"}
        </dd>
      </div>
      <div>
        <DetailLabel icon={IconReceipt}>Estimated USD</DetailLabel>
        <dd>{money(session.costUsd)}</dd>
        {snapshot.operator && (
          <dd className="muted">
            Operator · {snapshot.operator.model} ·{" "}
            {money(session.operatorUsage?.costUsd)}
          </dd>
        )}
        {(
          [
            ["Agent", session.agentResult, session.model],
            ["Judge", session.judgeResult, snapshot.evaluation.judge.model],
          ] as const
        ).map(([phase, result, model]) => (
          <dd key={phase} className="muted">
            {phase} · {model} · {money(result?.usage?.costUsd ?? null)}
          </dd>
        ))}
      </div>
      <div>
        <DetailLabel icon={IconListCheck}>Evaluation</DetailLabel>
        <dd className="eval-outcome">
          <span className="pass">
            {session.decisions.filter((decision) => decision.passed).length}{" "}
            passed
          </span>{" "}
          ·{" "}
          <span className="fail">
            {session.decisions.filter((decision) => !decision.passed).length}{" "}
            failed
          </span>{" "}
          ·{" "}
          <span className="muted">
            {Math.max(
              0,
              snapshot.evaluation.criteria.length - session.decisions.length,
            )}{" "}
            not assessed
          </span>
        </dd>
      </div>
    </dl>
  );
}
