import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { HarnessRequest } from "../../domain/execution.js";
import { executionTimeout } from "../execution-timeout.js";
import { monitorSession } from "./limits.js";

type ExecutableSession = Pick<
  AgentSession,
  "subscribe" | "abort" | "prompt" | "messages" | "getLastAssistantText"
>;

function responseText(session: ExecutableSession): string {
  const last = session.messages
    .filter((message) => message.role === "assistant")
    .at(-1);

  if (last?.stopReason === "error" || last?.stopReason === "aborted") {
    throw new Error(last.errorMessage ?? last.stopReason);
  }

  const text = session.getLastAssistantText();

  if (!text?.trim()) throw new Error("The session returned no text.");

  return text;
}

export async function executeSession(
  session: ExecutableSession,
  request: HarnessRequest,
): Promise<string> {
  const deadline = executionTimeout(request.timeout, request.signal);
  const { signal } = deadline;
  const monitor = monitorSession(session, { ...request, signal });

  try {
    request.signal.throwIfAborted();

    let prompt = request.prompt;
    while (true) {
      await session.prompt(prompt, { expandPromptTemplates: false });
      await monitor.flush();
      monitor.check();
      const text = responseText(session);
      const reply = await request.onAssistantTurn?.(
        text,
        signal,
        deadline.control,
      );
      monitor.check();
      if (reply == null) return text;
      if (!reply.trim()) throw new Error("The user reply is empty.");
      monitor.check(true);
      prompt = reply;
    }
  } finally {
    deadline.dispose();
    monitor.dispose();

    await monitor.flush();
  }
}
