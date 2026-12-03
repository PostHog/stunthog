import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod/v4";
import {
  CredentialStore,
  type Provider,
  providers,
} from "../../credentials/provider.js";
import type { HarnessUsage } from "../../harnesses/domain/harness.js";
import { DecisionModel, SingleCallLlm } from "../application/model-ports.js";

async function post(
  keys: CredentialStore,
  provider: Provider,
  name: string,
  url: string,
  body: unknown,
  signal: AbortSignal,
) {
  const key = await keys.read(provider);
  if (!key) throw new Error(`Add a ${name} key in API keys.`);
  const payload = JSON.stringify(body);
  if (
    [key, ...Object.values(providers).map((name) => process.env[name])].some(
      (secret) => secret && payload.includes(secret),
    )
  )
    throw new Error(
      "The sample contains a provider key. The tool kept the original response.",
    );
  try {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: payload,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as unknown;
  } catch (error) {
    const status =
      error instanceof Error && /^HTTP \d{3}$/.test(error.message)
        ? ` (${error.message})`
        : "";
    throw new Error(
      `The ${name} request failed${status}. The tool kept the original response.`,
    );
  }
}

@Injectable()
export class JevDecisionModel extends DecisionModel {
  constructor(@Inject(CredentialStore) private readonly keys: CredentialStore) {
    super();
  }
  async decide(condition: string, state: unknown, signal: AbortSignal) {
    const data = await post(
      this.keys,
      "typesafe",
      "TypeSafe",
      "https://api.typesafe.ai/v1/systemone",
      {
        model: "jev-latest",
        state,
        questions: { intercept: { type: "noul", instructions: condition } },
      },
      signal,
    );
    const parsed = z
      .object({
        model: z.string().min(1).max(160),
        answers: z.object({
          intercept: z.object({
            type: z.literal("noul"),
            noul: z.number().min(0).max(1),
          }),
        }),
      })
      .safeParse(data);
    if (!parsed.success) throw new Error("Jev returned an invalid decision.");
    return {
      model: parsed.data.model,
      probability: parsed.data.answers.intercept.noul,
    };
  }
}

@Injectable()
export class OpenRouterLlm extends SingleCallLlm {
  constructor(@Inject(CredentialStore) private readonly keys: CredentialStore) {
    super();
  }
  async text(
    model: string,
    instructions: string,
    input: unknown,
    signal: AbortSignal,
    schema?: z.ZodType,
  ): Promise<string> {
    return (await this.complete(model, instructions, input, signal, schema))
      .text;
  }

  override async complete(
    model: string,
    instructions: string,
    input: unknown,
    signal: AbortSignal,
    schema?: z.ZodType,
  ): Promise<{ text: string; usage?: HarnessUsage }> {
    const data = await post(
      this.keys,
      "openrouter",
      "OpenRouter",
      "https://openrouter.ai/api/v1/chat/completions",
      {
        model,
        messages: [
          { role: "system", content: instructions },
          { role: "user", content: JSON.stringify(input) },
        ],
        ...(schema && {
          provider: { require_parameters: true },
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "result",
              strict: true,
              schema: z.toJSONSchema(schema),
            },
          },
        }),
      },
      signal,
    );
    const completion = z
      .object({
        choices: z
          .array(
            z.object({
              finish_reason: z.literal("stop"),
              message: z.object({ content: z.string() }),
            }),
          )
          .nonempty(),
      })
      .safeParse(data);
    if (completion.success && completion.data.choices[0]) {
      const usage = openRouterUsage(data);
      return {
        text: completion.data.choices[0].message.content,
        ...(usage && { usage }),
      };
    }
    throw new Error("The language model returned an invalid result.");
  }
}

function openRouterUsage(data: unknown): HarnessUsage | undefined {
  const count = z.number().int().nonnegative();
  const parsed = z
    .object({
      usage: z.object({
        prompt_tokens: count,
        completion_tokens: count,
        total_tokens: count,
        cost: z.number().nonnegative().nullish(),
        prompt_tokens_details: z
          .object({
            cached_tokens: count.optional(),
            cache_write_tokens: count.optional(),
          })
          .optional(),
      }),
    })
    .safeParse(data);
  if (!parsed.success) return undefined;
  const usage = parsed.data.usage;
  return {
    input: usage.prompt_tokens,
    output: usage.completion_tokens,
    total: usage.total_tokens,
    cacheRead: usage.prompt_tokens_details?.cached_tokens ?? 0,
    cacheWrite: usage.prompt_tokens_details?.cache_write_tokens ?? 0,
    costUsd: usage.cost ?? null,
  };
}
