import "reflect-metadata";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import type {
  HumanAction as StoredHumanAction,
  Session as StoredSession,
} from "@prisma/client";
import { KeyVault } from "../src/credentials/key-vault.js";
import { Evaluation } from "../src/evaluations/domain/evaluation.js";
import { ModelSettings } from "../src/evaluations/domain/model-settings.js";
import { PrismaEvaluationRepository } from "../src/evaluations/infrastructure/prisma-evaluation-repository.js";
import type { Harness, HarnessInput } from "../src/harnesses/domain/harness.js";
import { Database } from "../src/infrastructure/database.js";
import { migrateDatabase } from "../src/infrastructure/migrations.js";
import { HumanActions } from "../src/operators/application/human-actions.js";
import { SyntheticOperator } from "../src/operators/application/synthetic-operator.js";
import { PrismaHumanActionRepository } from "../src/operators/infrastructure/prisma-human-action-repository.js";
import { SingleCallLlm } from "../src/overrides/application/model-ports.js";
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

test("human actions wait, resume the same sessions, and keep operator results isolated", async () => {
  const root = await mkdtemp(join(tmpdir(), "stunthog-human-action-worker-"));
  const previousDirectory = process.env.STUNTHOG_DATA_DIR;
  const previousUrl = process.env.DATABASE_URL;
  const cancellation = new AbortController();
  let db: Database | undefined;
  let executions: Promise<void>[] = [];
  try {
    await migrateDatabase(root);
    db = new Database();
    const settings = ModelSettings.create({ model: "controlled" }).value;
    const evaluation = Evaluation.create({
      title: "Browser approval",
      prompt: "Set up the CLI after browser approval.",
      criteria: [
        { id: crypto.randomUUID(), description: "Uses the user response" },
      ],
      environmentId: null,
      personaId: null,
      skillIds: [],
      mcpIds: [],
      judgeSkillIds: [],
      judgeMcpIds: [],
      judgeMcpTools: {},
      models: [settings],
      judge: settings,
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
        persona: {
          title: "Developer",
          description: "Requests help with browser approval.",
        },
        model: "controlled-operator",
        allowHumanActions: true,
      },
    };
    const sessions = new PrismaSessionRepository(db);
    const artifacts = new ArtifactStore(db);
    const keys = new KeyVault(db);
    const actions = new PrismaHumanActionRepository(db);
    const humanActions = new HumanActions(actions, sessions, keys);
    const jobs = [new Session(value, settings), new Session(value, settings)];
    const calls = new Map<string, number>();
    const replies = new Map<string, string>();
    const paused = new Set<string>();
    const resumed = new Set<string>();
    const judged = new Set<string>();
    const runs = new Map<string, number>();
    const expectedReply = (id: string) =>
      id === jobs[0]?.id
        ? `The browser approval is complete for ${id}. Continue.`
        : `I declined browser approval for ${id}. Stop setup.`;

    class ControlledOperator extends SingleCallLlm {
      async text(): Promise<string> {
        throw new Error("Use the controlled complete method.");
      }

      async complete(_model: string, _instructions: string, input: unknown) {
        const context = input as {
          entries: { sequence: number; text: string }[];
          humanResults: { id: string; status: string; response: string }[];
        };
        const serialized = JSON.stringify(context.entries);
        const visible = jobs.filter((job) => serialized.includes(job.id));
        assert.equal(visible.length, 1, "The operator sees one session only.");
        const job = visible[0];
        assert.ok(job);
        const turn = (calls.get(job.id) ?? 0) + 1;
        calls.set(job.id, turn);
        assert.equal(paused.has(job.id), false, "Model calls use active time.");
        if (turn === 1) {
          assert.deepEqual(context.humanResults, []);
          return {
            text: JSON.stringify({
              action: "request_human",
              reply: null,
              humanAction: {
                title: "Approve the CLI login",
                instructions: `PRIVATE_INSTRUCTIONS_${job.id}`,
                url: `https://posthog.example/approve/${job.id}`,
              },
              summary: `PRIVATE_SUMMARY_${job.id}`,
              evidence: [context.entries[0]?.sequence],
            }),
            usage,
          };
        }
        assert.equal(context.humanResults.length, 1);
        const result = context.humanResults[0];
        assert.ok(result);
        assert.equal(result.response, `HUMAN_RESULT_${job.id}`);
        assert.equal(
          result.status,
          job.id === jobs[0]?.id ? "completed" : "declined",
        );
        assert.equal((await actions.find(result.id))?.sessionId, job.id);
        assert.ok(resumed.has(job.id));
        assert.ok(turn <= 3);
        return {
          text: JSON.stringify({
            action: turn === 2 ? "reply" : "stop",
            reply: turn === 2 ? expectedReply(job.id) : null,
            humanAction: null,
            summary: `PRIVATE_SUMMARY_${job.id}`,
            evidence: [],
          }),
          usage,
        };
      }
    }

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
          const job = jobs.find((item) =>
            input.prompt.includes(expectedReply(item.id)),
          );
          assert.ok(job, "The judge sees the delivered user reply.");
          assert.doesNotMatch(
            input.prompt,
            /PRIVATE_INSTRUCTIONS|PRIVATE_SUMMARY|HUMAN_RESULT/,
          );
          judged.add(job.id);
          return {
            label: input.label,
            status: "completed",
            text: JSON.stringify({
              summary: "The agent used the user response.",
              decisions: value.criteria.map((criterion) => ({
                criterionId: criterion.id,
                passed: true,
                feedback: "The agent continued after the user replied.",
              })),
            }),
            durationMs: 1,
            usage,
          };
        }
        const id = input.label;
        runs.set(id, (runs.get(id) ?? 0) + 1);
        const emit = (role: string, text: string) =>
          input.onRawEvent({
            type: "message_end",
            message: { role, content: [{ type: "text", text }] },
          });
        const question = `Open https://posthog.example/approve/${id} and approve the CLI login.`;
        await emit("assistant", question);
        assert.ok(input.onAssistantTurn);
        const reply = await input.onAssistantTurn(question, input.signal, {
          pauseTimeout: () => {
            paused.add(id);
            return () => {
              paused.delete(id);
              resumed.add(id);
            };
          },
        });
        assert.equal(reply, expectedReply(id));
        replies.set(id, reply);
        await emit("user", reply);
        await emit("assistant", "I followed your response.");
        assert.equal(
          await input.onAssistantTurn(
            "I followed your response.",
            input.signal,
          ),
          null,
        );
        return {
          label: input.label,
          status: "completed",
          text: "I followed your response.",
          durationMs: 1,
          usage,
        };
      },
    };
    const operator = new SyntheticOperator(
      sessions,
      new ControlledOperator(),
      keys,
      undefined,
      humanActions,
    );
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
    for (const job of jobs)
      await sessions.insert(job, snapshot, crypto.randomUUID());
    await artifacts.prepare(
      jobs.map((job) => job.id),
      snapshot,
    );
    executions = jobs.map((job) =>
      worker.execute(job, snapshot, cancellation.signal),
    );

    let pending = await humanActions.pending({ evalId: value.id });
    const deadline = Date.now() + 5000;
    while (pending.length < 2 && Date.now() < deadline) {
      assert.ok(
        jobs.every((job) => job.status !== "failed"),
        JSON.stringify(jobs.map((job) => job.snapshot())),
      );
      await setTimeout(20);
      pending = await humanActions.pending({ evalId: value.id });
    }
    assert.equal(pending.length, 2);
    assert.equal(replies.size, 0);
    assert.equal(judged.size, 0);
    assert.equal(paused.size, 2);
    for (const job of jobs) {
      const own = await humanActions.pending({ sessionId: job.id });
      assert.equal(own.length, 1);
      assert.equal(own[0]?.sessionId, job.id);
      assert.equal(calls.get(job.id), 1);
      const trace = await sessions.events(job.id, "agent");
      assert.doesNotMatch(JSON.stringify(trace), /"role":"user"/);
    }

    for (const [index, job] of jobs.entries()) {
      const action = pending.find((item) => item.sessionId === job.id);
      assert.ok(action);
      await humanActions.resolve(action.id, {
        status: index === 0 ? "completed" : "declined",
        response: `HUMAN_RESULT_${job.id}`,
      });
      await executions[index];
      assert.equal(job.status, "completed");
      assert.equal(replies.get(job.id), expectedReply(job.id));
      assert.equal(runs.get(job.id), 1);
      assert.equal(calls.get(job.id), 3);
      assert.ok(judged.has(job.id));
      assert.equal(
        (await humanActions.pending({ evalId: value.id })).length,
        1 - index,
      );
      if (index === 0) {
        assert.equal(replies.has(jobs[1]?.id ?? ""), false);
        assert.equal(calls.get(jobs[1]?.id ?? ""), 1);
      }
    }

    await db.$disconnect();
    db = new Database();
    const restarted = new PrismaSessionRepository(db);
    for (const job of jobs) {
      await restarted.save(job);
      const saved: StoredSession = await db.session.findUniqueOrThrow({
        where: { id: job.id },
      });
      assert.equal(saved.totalTokens, 75);
      assert.equal(saved.costUsd, 0.05);
      assert.deepEqual(saved.operatorUsage, {
        ...usage,
        input: 30,
        output: 15,
        total: 45,
        costUsd: 0.03,
      });
      const savedAction: StoredHumanAction =
        await db.humanAction.findFirstOrThrow({
          where: { sessionId: job.id },
        });
      assert.equal(
        savedAction.status,
        job.id === jobs[0]?.id ? "completed" : "declined",
      );
      assert.equal(savedAction.response, `HUMAN_RESULT_${job.id}`);
      assert.equal(
        (await restarted.events(job.id, "agent")).filter((event) =>
          JSON.stringify(event).includes('"role":"user"'),
        ).length,
        1,
      );
    }
  } finally {
    cancellation.abort();
    await Promise.allSettled(executions);
    await db?.$disconnect();
    if (previousDirectory === undefined) delete process.env.STUNTHOG_DATA_DIR;
    else process.env.STUNTHOG_DATA_DIR = previousDirectory;
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    await rm(root, { recursive: true, force: true });
  }
});
