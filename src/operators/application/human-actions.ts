import { setTimeout } from "node:timers/promises";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { AnalyticsService } from "../../analytics/analytics-service.js";
import { CredentialStore, providers } from "../../credentials/provider.js";
import { redactEvent } from "../../harnesses/domain/redact-secrets.js";
import { SessionRepository } from "../../sessions/domain/session-repository.js";
import {
  type HumanActionRequest,
  humanActionResolutionSchema,
} from "../domain/human-action.js";
import { HumanActionRepository } from "../domain/human-action-repository.js";

@Injectable()
export class HumanActions {
  constructor(
    @Inject(HumanActionRepository)
    private readonly actions: HumanActionRepository,
    @Inject(SessionRepository) private readonly sessions: SessionRepository,
    @Inject(CredentialStore) private readonly keys: CredentialStore,
    @Optional()
    @Inject(AnalyticsService)
    private readonly analytics?: AnalyticsService,
  ) {}

  pending(filter: { sessionId?: string; evalId?: string }) {
    return this.actions.pending(filter);
  }

  async resolve(id: string, input: unknown) {
    const stored = await Promise.all(
      Object.keys(providers).map((provider) =>
        this.keys.read(provider as keyof typeof providers),
      ),
    );
    const secrets = [
      ...stored,
      ...Object.values(providers).map((name) => process.env[name]),
    ].filter((value): value is string => !!value);
    return this.actions.resolve(
      id,
      humanActionResolutionSchema.parse(redactEvent(input, secrets)),
    );
  }

  async requestAndWait(
    sessionId: string,
    decisionId: string,
    request: HumanActionRequest,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const action = await this.actions.request(sessionId, decisionId, request);
    try {
      await this.sessions.event(sessionId, "operator", {
        type: "human_action_requested",
        actionId: action.id,
        decisionId,
      });
      this.analytics?.capture("human action requested", {
        session_id: sessionId,
      });
      // The saved action is authoritative, including responses from another open browser view.
      while (true) {
        signal.throwIfAborted();
        const current = await this.actions.find(action.id);
        if (!current || current.status === "cancelled")
          throw new Error("The human action was cancelled.");
        if (current.status !== "pending") {
          await this.sessions.event(sessionId, "operator", {
            type: "human_action_resolved",
            actionId: current.id,
            decisionId,
            status: current.status,
            response: current.response,
            durationMs: Date.now() - new Date(current.createdAt).getTime(),
          });
          this.analytics?.capture("human action resolved", {
            session_id: sessionId,
            status: current.status,
          });
          return {
            id: current.id,
            title: current.title,
            status: current.status,
            response: current.response,
          };
        }
        await setTimeout(300, undefined, { signal });
      }
    } catch (error) {
      await this.actions.cancelPending(
        sessionId,
        "The session stopped before the human action finished.",
      );
      await this.sessions.event(sessionId, "operator", {
        type: "human_action_wait_stopped",
        actionId: action.id,
        decisionId,
      });
      throw error;
    }
  }

  cancelInactive() {
    return this.actions.cancelInactive();
  }
}
