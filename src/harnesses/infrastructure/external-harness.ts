import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prepareResponseTools } from "../../overrides/infrastructure/native-tools.js";
import type {
  Harness,
  HarnessInput,
  HarnessResult,
} from "../domain/harness.js";
import { redactEvent, redactText } from "../domain/redact-secrets.js";
import { executionTimeout } from "./execution-timeout.js";
import { externalCommand } from "./external-command.js";
import { nativeTurnCounter, summarizeEvents } from "./external-events.js";
import { providerModels } from "./model-catalog.js";
import { printNativeTrace } from "./native-trace.js";
import { runProcess } from "./process-runner.js";

export class ExternalHarness implements Harness {
  readonly supportsMcp = true;
  readonly binary: string;
  // OpenCode's judge config denies every permission, which also blocks MCP tools.
  // Codex keeps shell reads of host files even in its read-only sandbox, so a judge
  // steered by planted transcript text could send those files out through MCP tool arguments.
  readonly judgeSupportsMcp: boolean;

  constructor(
    readonly id: "codex" | "claude" | "opencode",
    readonly title: string,
    readonly provider: "openai" | "anthropic" | "openrouter",
  ) {
    this.binary = id;
    this.judgeSupportsMcp = id === "claude";
  }

  async run(input: HarnessInput): Promise<HarnessResult> {
    const started = performance.now();
    const deadline = executionTimeout(input.timeout, input.signal);
    const { signal } = deadline;
    let failure: string | undefined;
    let turns = 0;
    const startsTurn = nativeTurnCounter();
    let conversationId: string | undefined;
    let text = "";
    let usage: HarnessResult["usage"];
    let usageComplete = true;
    const secrets = [
      input.apiKey,
      ...(input.mcps ?? []).map((server) => server.accessToken),
    ].filter((secret): secret is string => Boolean(secret));

    let prepared: Awaited<ReturnType<typeof prepareResponseTools>> | undefined;
    try {
      prepared = await prepareResponseTools({ ...input, signal });
      let prompt = `${input.persona ? `Persona:\n${input.persona}\n\n` : ""}${input.prompt}`;
      while (true) {
        signal.throwIfAborted();
        if (turns >= input.maxTurns)
          throw new Error("The session reached the turn limit.");
        const localCommand = await externalCommand(
          this.id,
          prepared.input,
          prepared.shellHook,
          conversationId,
        );
        const command = input.runtime
          ? await input.runtime.process(localCommand, input.workspace)
          : localCommand;
        await writeFile(
          join(input.directory, "effective.json"),
          JSON.stringify(
            {
              harness: this.id,
              settings: input.settings,
              binary: command.binary,
              arguments: command.args,
            },
            null,
            2,
          ),
        );
        const events: unknown[] = [];
        let currentId: string | undefined;
        let processFailure: unknown;
        try {
          await runProcess(command, {
            ...input,
            signal,
            maxTurns: input.maxTurns - turns,
            prompt,
            onRawEvent: async (raw) => {
              const event = redactEvent(raw, secrets);
              const record =
                event && typeof event === "object"
                  ? (event as Record<string, unknown>)
                  : {};
              const id = nativeConversationId(this.id, record);
              if (input.onAssistantTurn && id) {
                if (
                  (conversationId && id !== conversationId) ||
                  (currentId && id !== currentId)
                )
                  throw new Error(
                    "The harness resumed a different conversation.",
                  );
                currentId = id;
              }
              // Some native streams echo submitted messages. Store one user message per submission.
              if (conversationId && isUserEcho(record, prompt)) return;
              events.push(event);
              await input.onRawEvent(event);
              if (startsTurn(event)) turns++;
              printNativeTrace(
                `${input.label} ${input.model} ${turns}/${input.maxTurns}`,
                event,
              );
            },
          });
        } catch (error) {
          processFailure = error;
        }
        const result = summarizeEvents(events);
        text = result.text || text;
        usageComplete &&= result.usage !== undefined;
        if (result.usage) {
          usage =
            this.id === "codex" ? result.usage : addUsage(usage, result.usage);
          // Claude restores total cost from its session file; token counts cover this invocation.
          if (this.id === "claude") usage.costUsd = result.usage.costUsd;
        }
        if (result.error || processFailure)
          throw new Error(
            [
              result.error,
              processFailure instanceof Error
                ? processFailure.message
                : processFailure && String(processFailure),
            ]
              .filter(Boolean)
              .join("\n"),
          );
        if (!result.text.trim())
          throw new Error("The harness returned no final response.");
        if (conversationId && currentId !== conversationId)
          throw new Error(
            "The harness did not confirm the resumed conversation.",
          );
        const reply = await input.onAssistantTurn?.(
          text,
          signal,
          deadline.control,
        );
        signal.throwIfAborted();
        if (reply == null) break;
        if (!reply.trim()) throw new Error("The user reply is empty.");
        if (!currentId)
          throw new Error("The harness did not provide a conversation ID.");
        if (turns >= input.maxTurns)
          throw new Error("The session reached the turn limit.");
        conversationId = currentId;
        prompt = reply;
        const userEvent = redactEvent(
          { type: "user", message: { role: "user", content: reply } },
          secrets,
        );
        await input.onRawEvent(userEvent);
        printNativeTrace(
          `${input.label} ${input.model} ${turns}/${input.maxTurns}`,
          userEvent,
        );
      }
    } catch (error) {
      failure = redactText(
        error instanceof Error ? error.message : String(error),
        secrets,
      );
    } finally {
      deadline.dispose();
      try {
        await prepared?.finish();
      } catch (error) {
        failure ??= redactText(
          error instanceof Error ? error.message : String(error),
          secrets,
        );
      }
    }

    if (usage && !usageComplete) usage.costUsd = null;
    return {
      label: input.label,
      model: input.model,
      status: failure ? "failed" : "completed",
      text,
      durationMs: performance.now() - started,
      ...(failure ? { error: failure } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  async models() {
    const models = await providerModels(this.provider);

    return models.map((model) => ({
      ...model,
      id: this.id === "opencode" ? `openrouter/${model.id}` : model.id,
    }));
  }
}

function nativeConversationId(
  harness: string,
  event: Record<string, unknown>,
): string | undefined {
  let id: unknown;
  if (harness === "codex" && event.type === "thread.started")
    id = event.thread_id;
  if (
    harness === "claude" &&
    (event.type === "system" || event.type === "result")
  )
    id = event.session_id;
  if (harness === "opencode") id = event.sessionID;
  return typeof id === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(id)
    ? id
    : undefined;
}

function isUserEcho(event: Record<string, unknown>, prompt: string): boolean {
  if (
    event.type !== "user" ||
    !event.message ||
    typeof event.message !== "object"
  )
    return false;
  const content = (event.message as Record<string, unknown>).content;
  if (typeof content === "string") return content === prompt;
  return (
    Array.isArray(content) &&
    content.length === 1 &&
    content[0]?.type === "text" &&
    content[0].text === prompt
  );
}

function addUsage(
  previous: HarnessResult["usage"],
  next: NonNullable<HarnessResult["usage"]>,
) {
  if (!previous) return { ...next };
  return {
    input: previous.input + next.input,
    output: previous.output + next.output,
    cacheRead: previous.cacheRead + next.cacheRead,
    cacheWrite: previous.cacheWrite + next.cacheWrite,
    total: previous.total + next.total,
    costUsd:
      previous.costUsd === null || next.costUsd === null
        ? null
        : previous.costUsd + next.costUsd,
  };
}
