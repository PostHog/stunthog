import "reflect-metadata";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NotFoundException } from "@nestjs/common";
import { EvaluationsService } from "../src/evaluations/application/evaluations-service.js";
import { ModelSettings } from "../src/evaluations/domain/model-settings.js";
import { PrismaEvaluationRepository } from "../src/evaluations/infrastructure/prisma-evaluation-repository.js";
import { SessionsController } from "../src/http/sessions-controller.js";
import { Database } from "../src/infrastructure/database.js";
import { migrateDatabase } from "../src/infrastructure/migrations.js";
import type { StartSessions } from "../src/sessions/application/start-sessions.js";
import type { ExecutionSnapshot } from "../src/sessions/domain/execution-snapshot.js";
import {
  type NetworkInterceptionEvent,
  summarizeNetworkInterceptions,
} from "../src/sessions/domain/network-interception.js";
import { Session } from "../src/sessions/domain/session.js";
import { PrismaSessionRepository } from "../src/sessions/infrastructure/prisma-session-repository.js";

const sourceUrl = "https://cloud.example.test/oauth/token/";
const targetUrl = "http://dev.example.test:8000/oauth/token/";

function event(
  requestId: string,
  status: number | null,
  values: Partial<NetworkInterceptionEvent> = {},
): NetworkInterceptionEvent {
  return {
    type: "network_interception",
    requestId,
    sourceUrl,
    targetUrl,
    status,
    ...values,
  };
}

test("URL summaries count requests once and keep pending requests separate from failures", () => {
  assert.deepEqual(
    summarizeNetworkInterceptions([
      event("success", null),
      event("success", 200),
      event("success", 200),
      event("client-error", null),
      event("client-error", 400),
      event("server-error", 503),
      event("network-error", null, { error: "Connection refused." }),
      event("pending", null),
    ]),
    [{ sourceUrl, targetUrl, count: 5, failedCount: 3, lastStatus: null }],
  );
});

test("URL summaries separate destinations and follow completion order for the last status", () => {
  const otherTarget = "http://other-dev.example.test:8000/oauth/token/";
  assert.deepEqual(
    summarizeNetworkInterceptions([
      event("slow", null),
      event("fast", null),
      event("fast", 404),
      event("different-destination", 201, { targetUrl: otherTarget }),
      event("slow", 200),
    ]),
    [
      { sourceUrl, targetUrl, count: 2, failedCount: 1, lastStatus: 200 },
      {
        sourceUrl,
        targetUrl: otherTarget,
        count: 1,
        failedCount: 0,
        lastStatus: 201,
      },
    ],
  );
  assert.deepEqual(summarizeNetworkInterceptions([]), []);
});

test("the URL summary endpoint restores all requests after restart and isolates sessions and phases", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stunthog-network-summary-"));
  const previousDirectory = process.env.STUNTHOG_DATA_DIR;
  const previousUrl = process.env.DATABASE_URL;
  let db: Database | undefined;
  try {
    await migrateDatabase(directory);
    db = new Database();
    const model = ModelSettings.create({ model: "controlled" }).value;
    const evaluation = await new EvaluationsService(
      new PrismaEvaluationRepository(db),
    ).save({
      title: "Request routing",
      prompt: "Check the development endpoint.",
      criteria: [{ description: "The request reaches development." }],
      models: [model],
      judge: model,
    });
    const snapshot: ExecutionSnapshot = {
      evaluation,
      environment: null,
      persona: null,
      skills: [],
      mcps: [],
    };
    const sessions = new PrismaSessionRepository(db);
    const first = new Session(evaluation, model);
    const second = new Session(evaluation, model);
    const empty = new Session(evaluation, model);
    const batchId = crypto.randomUUID();
    for (const session of [first, second, empty])
      await sessions.insert(session, snapshot, batchId);

    for (let index = 0; index < 61; index++) {
      await sessions.event(first.id, "network", event(String(index), null));
      await sessions.event(first.id, "network", event(String(index), 200));
    }
    await sessions.event(first.id, "network", event("pending", null));
    await sessions.event(first.id, "agent", event("not-network", 503));
    await sessions.event(first.id, "response", event("not-network", 503));
    await sessions.event(second.id, "network", event("0", null));
    await sessions.event(second.id, "network", event("0", 403));

    const expectedFirst = [
      { sourceUrl, targetUrl, count: 62, failedCount: 0, lastStatus: null },
    ];
    const controller = new SessionsController(db, {} as StartSessions);
    assert.deepEqual(
      await controller.networkInterceptions(first.id),
      expectedFirst,
    );
    await db.$disconnect();
    await migrateDatabase(directory);
    db = new Database();
    const restarted = new SessionsController(db, {} as StartSessions);

    assert.deepEqual(
      await restarted.networkInterceptions(first.id),
      expectedFirst,
    );
    assert.deepEqual(await restarted.networkInterceptions(second.id), [
      { sourceUrl, targetUrl, count: 1, failedCount: 1, lastStatus: 403 },
    ]);
    assert.deepEqual(await restarted.networkInterceptions(empty.id), []);
    await assert.rejects(
      restarted.networkInterceptions(crypto.randomUUID()),
      (error: unknown) =>
        error instanceof NotFoundException && error.getStatus() === 404,
    );
  } finally {
    await db?.$disconnect();
    if (previousDirectory === undefined) delete process.env.STUNTHOG_DATA_DIR;
    else process.env.STUNTHOG_DATA_DIR = previousDirectory;
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    await rm(directory, { recursive: true, force: true });
  }
});
