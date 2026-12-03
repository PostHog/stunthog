import "reflect-metadata";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { KeyVault } from "../src/credentials/key-vault.js";
import { Evaluation } from "../src/evaluations/domain/evaluation.js";
import { ModelSettings } from "../src/evaluations/domain/model-settings.js";
import { PrismaEvaluationRepository } from "../src/evaluations/infrastructure/prisma-evaluation-repository.js";
import type { Harness, HarnessInput } from "../src/harnesses/domain/harness.js";
import { Database } from "../src/infrastructure/database.js";
import { migrateDatabase } from "../src/infrastructure/migrations.js";
import { SyntheticOperator } from "../src/operators/application/synthetic-operator.js";
import type { SingleCallLlm } from "../src/overrides/application/model-ports.js";
import { SessionWorker } from "../src/sessions/application/session-worker.js";
import type { ExecutionSnapshot } from "../src/sessions/domain/execution-snapshot.js";
import { Session } from "../src/sessions/domain/session.js";
import { ArtifactStore } from "../src/sessions/infrastructure/artifact-store.js";
import { PrismaSessionRepository } from "../src/sessions/infrastructure/prisma-session-repository.js";
import { DefaultWorkspaceRuntimeFactory } from "../src/sessions/infrastructure/workspace-runtime-factory.js";

const usage = {
  input: 10,
  output: 5,
  total: 15,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd: 0.01,
};

test("worker saves operator exchanges, judges delivered replies, and restores usage after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "stunthog-operator-worker-"));
  const previousDirectory = process.env.STUNTHOG_DATA_DIR;
  const previousUrl = process.env.DATABASE_URL;
  let db: Database | undefined;
  try {
    await migrateDatabase(root);
    db = new Database();
    const model = ModelSettings.create({ model: "controlled" }).value;
    const evaluation = Evaluation.create({
      title: "User input",
      prompt: "Build a page",
      criteria: [{ id: crypto.randomUUID(), description: "Uses orange" }],
      environmentId: null,
      personaId: null,
      skillIds: [],
      mcpIds: [],
      judgeSkillIds: [],
      judgeMcpIds: [],
      judgeMcpTools: {},
      models: [model],
      judge: model,
    });
    await new PrismaEvaluationRepository(db).save(evaluation);
    const value = evaluation.snapshot();
    const snapshot: ExecutionSnapshot = {
      evaluation: value,
      persona: null,
      environment: null,
      mcps: [],
      skills: [],
      operator: {
        persona: { title: "Designer", description: "Prefers orange" },
        model: "controlled-operator",
      },
    };
    const sessions = new PrismaSessionRepository(db);
    const artifacts = new ArtifactStore(db);
    const keys = new KeyVault(db);
    let requests = 0;
    const operator = new SyntheticOperator(
      sessions,
      {
        complete: async () => ({
          text: JSON.stringify(
            ++requests === 1
              ? {
                  action: "reply",
                  reply: "Use orange.",
                  summary: "PRIVATE_DECISION_SUMMARY",
                  evidence: [1],
                }
              : {
                  action: "stop",
                  reply: null,
                  summary: "The page is done.",
                  evidence: [],
                },
          ),
          usage,
        }),
      } as unknown as SingleCallLlm,
      keys,
    );
    let judged = false;
    const harness: Harness = {
      id: "pi",
      title: "Controlled",
      provider: "openrouter",
      binary: null,
      supportsMcp: true,
      judgeSupportsMcp: true,
      models: async () => [],
      async run(input: HarnessInput) {
        if (input.label === "judge") {
          judged = true;
          assert.match(input.prompt, /Use orange/);
          assert.doesNotMatch(input.prompt, /PRIVATE_DECISION_SUMMARY/);
          return {
            label: input.label,
            status: "completed",
            text: JSON.stringify({
              summary: "Done",
              decisions: value.criteria.map((criterion) => ({
                criterionId: criterion.id,
                passed: true,
                feedback: "The user chose orange.",
              })),
            }),
            durationMs: 1,
            usage,
          };
        }
        assert.equal(input.persona, undefined);
        const emit = (role: string, content: string) =>
          input.onRawEvent({
            type: "message_end",
            message: { role, content: [{ type: "text", text: content }] },
          });
        await emit("assistant", "Which color?");
        const reply = await input.onAssistantTurn?.(
          "Which color?",
          input.signal,
        );
        assert.equal(reply, "Use orange.");
        await emit("user", reply ?? "");
        await emit("assistant", "The page uses orange.");
        assert.equal(
          await input.onAssistantTurn?.("The page uses orange.", input.signal),
          null,
        );
        return {
          label: input.label,
          status: "completed",
          text: "The page uses orange.",
          durationMs: 1,
          usage,
        };
      },
    };
    const worker = new SessionWorker(
      sessions,
      artifacts,
      { get: () => harness, catalog: async () => [] },
      keys,
      new DefaultWorkspaceRuntimeFactory(),
      undefined,
      undefined,
      undefined,
      operator,
    );
    const session = new Session(value, model);
    await sessions.insert(session, snapshot, crypto.randomUUID());
    await artifacts.prepare([session.id], snapshot);
    await worker.execute(session, snapshot, new AbortController().signal);
    assert.equal(session.status, "completed");
    assert.equal(judged, true);
    await db.$disconnect();
    db = new Database();
    const saved = await db.session.findUniqueOrThrow({
      where: { id: session.id },
    });
    assert.equal(saved.costUsd, 0.04);
    assert.equal(saved.totalTokens, 60);
    const restarted = new PrismaSessionRepository(db);
    await restarted.save(session);
    assert.equal(
      (await db.session.findUniqueOrThrow({ where: { id: session.id } }))
        .totalTokens,
      60,
    );
    await restarted.event(session.id, "operator", {
      type: "operator_error",
      error: "Usage unavailable",
    });
    await restarted.save(session);
    const partial = await db.session.findUniqueOrThrow({
      where: { id: session.id },
    });
    assert.equal(partial.operatorUsage, null);
    assert.equal(partial.costUsd, null);

    assert.deepEqual(saved.operatorUsage, {
      ...usage,
      input: 20,
      output: 10,
      total: 30,
      costUsd: 0.02,
    });
    assert.equal(
      (
        await db.sessionEvent.findMany({
          where: { sessionId: session.id, phase: "operator" },
        })
      ).length,
      5,
    );
  } finally {
    await db?.$disconnect();
    if (previousDirectory === undefined) delete process.env.STUNTHOG_DATA_DIR;
    else process.env.STUNTHOG_DATA_DIR = previousDirectory;
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    await rm(root, { recursive: true, force: true });
  }
});
