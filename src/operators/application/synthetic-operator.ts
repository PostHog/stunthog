import { randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { AnalyticsService } from "../../analytics/analytics-service.js";
import { CredentialStore, providers } from "../../credentials/provider.js";
import type { ConversationControl } from "../../harnesses/domain/execution.js";
import type { HarnessUsage } from "../../harnesses/domain/harness.js";
import { redactEvent } from "../../harnesses/domain/redact-secrets.js";
import { SingleCallLlm } from "../../overrides/application/model-ports.js";
import type { ExecutionSnapshot } from "../../sessions/domain/execution-snapshot.js";
import { SessionRepository } from "../../sessions/domain/session-repository.js";
import {
  humanActionInstructions,
  operatorContext,
  operatorDecisionSchema,
  operatorHumanDecisionSchema,
  operatorInstructions,
} from "../domain/operator.js";
import { HumanActions } from "./human-actions.js";

@Injectable()
export class SyntheticOperator {
  constructor(
    @Inject(SessionRepository) private readonly sessions: SessionRepository,
    @Inject(SingleCallLlm) private readonly model: SingleCallLlm,
    @Inject(CredentialStore) private readonly keys: CredentialStore,
    @Optional()
    @Inject(AnalyticsService)
    private readonly analytics?: AnalyticsService,
    @Optional()
    @Inject(HumanActions)
    private readonly humanActions?: HumanActions,
  ) {}

  forSession(sessionId: string, snapshot: ExecutionSnapshot) {
    const configuration = snapshot.operator;
    if (!configuration)
      throw new Error("Select an operator before starting this conversation.");
    let replies = 0;
    let turn = 0;
    const humanResults: Awaited<ReturnType<HumanActions["requestAndWait"]>>[] =
      [];
    // Each closure owns one conversation. The operator receives only an explicit projection of that session.
    const decide = async (conversationSignal: AbortSignal) => {
      const started = new Date();
      const decisionId = randomUUID();
      turn++;
      let usage: HarnessUsage | undefined;
      let failed = true;
      await this.sessions.event(sessionId, "operator", {
        type: "operator_started",
        decisionId,
        turn,
      });
      try {
        const signal = AbortSignal.any([
          conversationSignal,
          AbortSignal.timeout(30000),
        ]);
        signal.throwIfAborted();
        const stored = await Promise.all(
          Object.keys(providers).map((provider) =>
            this.keys.read(provider as keyof typeof providers),
          ),
        );
        const secrets = [
          ...stored,
          ...Object.values(providers).map((key) => process.env[key]),
        ].filter((key): key is string => !!key);
        const rows = (await this.sessions.trace(sessionId)).map((row) => ({
          ...row,
          event: redactEvent(row.event, secrets),
        }));
        const context = operatorContext(rows, snapshot);
        const schema = configuration.allowHumanActions
          ? operatorHumanDecisionSchema
          : operatorDecisionSchema;
        const result = await this.model.complete(
          configuration.model,
          operatorInstructions +
            (configuration.allowHumanActions
              ? `\n${humanActionInstructions}`
              : "\nHuman actions are disabled. Say when you cannot perform an external action."),
          redactEvent(
            {
              persona: configuration.persona,
              task: snapshot.evaluation.prompt,
              ...context,
              ...(configuration.allowHumanActions && { humanResults }),
            },
            secrets,
          ),
          signal,
          schema,
        );
        usage = result.usage;
        signal.throwIfAborted();
        const payload = redactEvent(JSON.parse(result.text), secrets);
        const decision = configuration.allowHumanActions
          ? operatorHumanDecisionSchema.parse(payload)
          : { ...operatorDecisionSchema.parse(payload), humanAction: null };
        const references = new Set(
          context.entries.map((entry) => entry.sequence),
        );
        if (decision.evidence.some((sequence) => !references.has(sequence)))
          throw new Error("The operator cited unavailable activity.");
        if ((decision.action === "reply") !== (decision.reply !== null))
          throw new Error("The operator returned an invalid reply.");
        if (
          (decision.action === "request_human") !==
          (decision.humanAction !== null)
        )
          throw new Error("The operator returned an invalid human action.");
        if (decision.action === "request_human" && humanResults.length >= 5)
          throw new Error("The conversation reached the human action limit.");
        if (decision.action === "reply" && replies >= 5)
          throw new Error("The conversation reached the operator reply limit.");
        await this.sessions.event(sessionId, "operator", {
          type: "operator_decision",
          decisionId,
          turn,
          ...decision,
          contextOmitted: context.contextOmitted,
          durationMs: Date.now() - started.getTime(),
          ...(usage && { usage }),
        });
        failed = false;
        return { decisionId, decision };
      } catch (error) {
        const message =
          error instanceof Error &&
          [
            "The operator cited unavailable activity.",
            "The operator returned an invalid reply.",
            "The conversation reached the operator reply limit.",
            "The operator returned an invalid human action.",
            "The conversation reached the human action limit.",
          ].includes(error.message)
            ? error.message
            : conversationSignal.aborted
              ? "The operator was interrupted."
              : "The operator request failed or timed out.";
        await this.sessions.event(sessionId, "operator", {
          type: "operator_error",
          decisionId,
          turn,
          error: message,
          durationMs: Date.now() - started.getTime(),
          ...(usage && { usage }),
        });
        throw new Error(message);
      } finally {
        this.analytics?.captureAi(
          "$ai_generation",
          {
            $ai_trace_id: sessionId,
            $ai_span_id: decisionId,
            $ai_span_name: "Synthetic operator",
            $ai_model: configuration.model,
            $ai_cache_reporting_exclusive: false,
            $ai_provider: "openrouter",
            phase: "operator",
            $ai_is_error: failed,
            $ai_latency: (Date.now() - started.getTime()) / 1000,
            ...(usage && {
              $ai_input_tokens: usage.input,
              $ai_output_tokens: usage.output,
              $ai_cache_read_input_tokens: usage.cacheRead,
              $ai_cache_creation_input_tokens: usage.cacheWrite,
              ...(usage.costUsd !== null && {
                $ai_total_cost_usd: usage.costUsd,
                $ai_cost_passthrough: true,
              }),
            }),
          },
          started,
        );
      }
    };
    return async (
      _text: string,
      conversationSignal: AbortSignal,
      control?: ConversationControl,
    ): Promise<string | null> => {
      while (true) {
        const { decisionId, decision } = await decide(conversationSignal);
        if (decision.action === "stop") return null;
        if (decision.action === "reply") {
          replies++;
          return decision.reply;
        }
        if (!this.humanActions || !decision.humanAction)
          throw new Error("The human action service is unavailable.");
        const resume = control?.pauseTimeout();
        try {
          humanResults.push(
            await this.humanActions.requestAndWait(
              sessionId,
              decisionId,
              decision.humanAction,
              conversationSignal,
            ),
          );
        } finally {
          resume?.();
        }
      }
    };
  }
}
