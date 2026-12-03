import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { providers } from "../../../credentials/provider.js";
import type { HarnessRequest } from "../../domain/execution.js";
import { redactEvent } from "../../domain/redact-secrets.js";
import { printTrace } from "./trace.js";

export function monitorSession(
  session: Pick<AgentSession, "subscribe" | "abort">,
  request: HarnessRequest,
) {
  const secrets = [
    request.apiKey,
    ...(request.mcps ?? []).map((server) => server.accessToken),
    ...Object.values(providers).map((key) => process.env[key]),
  ].filter((value): value is string => Boolean(value));
  let failure: string | undefined;

  let turns = 0;

  let pendingEvents = Promise.resolve();

  const stop = (reason: string) => {
    failure ??= reason;

    void session.abort();
  };

  const cancel = () =>
    stop(
      request.signal.reason?.name === "TimeoutError"
        ? "The session reached the time limit."
        : "The run was interrupted.",
    );

  const unsubscribe = session.subscribe((event) => {
    try {
      printTrace(
        `${request.label} ${request.model} ${turns + 1}/${request.maxTurns}`,
        redactEvent(event, secrets) as typeof event,
      );

      if (request.onRawEvent)
        pendingEvents = pendingEvents
          .then(() => request.onRawEvent?.(event))
          .catch((error: unknown) =>
            stop(`Cannot save the trace: ${String(error)}`),
          );
    } catch (error) {
      stop(`Cannot save the trace: ${String(error)}`);
    }

    if (
      event.type === "turn_end" &&
      ++turns >= request.maxTurns &&
      event.message.role === "assistant" &&
      event.message.stopReason === "toolUse"
    ) {
      stop("The session reached the turn limit.");
    }
  });

  request.signal.addEventListener("abort", cancel, { once: true });

  return {
    flush: () => pendingEvents,
    check: (continuing = false) => {
      if (failure) throw new Error(failure);
      if (continuing && turns >= request.maxTurns)
        throw new Error("The session reached the turn limit.");
    },
    dispose: () => {
      request.signal.removeEventListener("abort", cancel);

      unsubscribe();
    },
  };
}
