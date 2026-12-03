import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Database } from "../src/infrastructure/database.js";
import { migrateDatabase } from "../src/infrastructure/migrations.js";
import {
  humanActionRequestSchema,
  humanActionResolutionSchema,
} from "../src/operators/domain/human-action.js";
import { PrismaHumanActionRepository } from "../src/operators/infrastructure/prisma-human-action-repository.js";

const request = {
  title: "Approve the development login",
  instructions: "Open the link and approve the displayed code.",
  url: "https://cloud.example.test./oauth/authorize?code=TEST",
};

test("human action input accepts only bounded text and HTTP links without credentials", () => {
  assert.equal(humanActionRequestSchema.parse(request).url, request.url);
  assert.equal(
    humanActionRequestSchema.parse({ ...request, url: null }).url,
    null,
  );
  for (const url of [
    "invalid",
    "ftp://example.test",
    "javascript:alert(1)",
    "https://user:secret@example.test",
  ])
    assert.equal(
      humanActionRequestSchema.safeParse({ ...request, url }).success,
      false,
    );
  for (const fields of [
    { title: " " },
    { title: "x".repeat(201) },
    { instructions: "x".repeat(4001) },
  ])
    assert.equal(
      humanActionRequestSchema.safeParse({ ...request, ...fields }).success,
      false,
    );
  assert.deepEqual(humanActionResolutionSchema.parse({ status: "declined" }), {
    status: "declined",
    response: "",
  });
  assert.equal(
    humanActionResolutionSchema.safeParse({
      status: "completed",
      response: "x".repeat(16001),
    }).success,
    false,
  );
});

test("human actions persist, isolate sessions, and resolve once under concurrent requests", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stunthog-human-actions-"));
  const previousDirectory = process.env.STUNTHOG_DATA_DIR;
  const previousUrl = process.env.DATABASE_URL;
  let db: Database | undefined;
  try {
    await migrateDatabase(directory);
    db = new Database();
    let actions = new PrismaHumanActionRepository(db);
    const evaluation = await db.eval.create({
      data: {
        title: "Development login",
        prompt: "Install the SDK.",
        judge: {},
      },
    });
    const otherEvaluation = await db.eval.create({
      data: {
        title: "Other evaluation",
        prompt: "Install the SDK.",
        judge: {},
      },
    });
    const snapshot = {
      operator: { allowHumanActions: true },
      environment: {
        networkInterceptions: [
          {
            sourceOrigin: "https://cloud.example.test",
            targetOrigin: "http://dev.example.test:8000",
          },
        ],
      },
    };
    const session = await db.session.create({
      data: {
        evalId: evaluation.id,
        batchId: randomUUID(),
        model: "test-model",
        harness: "claude-code",
        status: "running",
        snapshot,
      },
    });
    const branch = await db.session.create({
      data: {
        evalId: evaluation.id,
        batchId: randomUUID(),
        parentSessionId: session.id,
        rootSessionId: session.id,
        model: "branch-model",
        status: "running",
        snapshot,
      },
    });
    const otherSession = await db.session.create({
      data: {
        evalId: otherEvaluation.id,
        batchId: randomUUID(),
        model: "other-model",
        status: "running",
        snapshot,
      },
    });
    const inactive = await db.session.create({
      data: {
        evalId: evaluation.id,
        batchId: randomUUID(),
        model: "inactive",
        status: "queued",
        snapshot,
      },
    });
    const disabled = await db.session.create({
      data: {
        evalId: evaluation.id,
        batchId: randomUUID(),
        model: "disabled",
        status: "running",
        snapshot: { operator: { allowHumanActions: false } },
      },
    });
    const legacy = await db.session.create({
      data: {
        evalId: evaluation.id,
        batchId: randomUUID(),
        model: "legacy",
        status: "running",
        snapshot: {},
      },
    });
    await assert.rejects(
      actions.request(inactive.id, "inactive", request),
      /no longer running/,
    );
    await assert.rejects(
      actions.request(disabled.id, "disabled", request),
      /disabled/,
    );
    await assert.rejects(
      actions.request(legacy.id, "legacy", request),
      /disabled/,
    );
    await assert.rejects(
      actions.request(randomUUID(), "missing", request),
      /not found/,
    );

    const sameDecision = await Promise.all([
      actions.request(session.id, "first", request),
      actions.request(session.id, "first", request),
    ]);
    const first = sameDecision[0];
    assert.equal(sameDecision[1].id, first.id);
    assert.equal(first.intercepted, true);
    assert.equal(first.evalId, evaluation.id);
    assert.equal(first.model, session.model);
    assert.equal(first.harness, session.harness);
    assert.equal(first.response, null);
    assert.equal(first.resolvedAt, null);
    await assert.rejects(
      actions.request(session.id, "first", {
        ...request,
        title: "A different action",
      }),
      /different human action/,
    );
    await assert.rejects(
      actions.request(session.id, "second", request),
      /pending human action/,
    );
    const branchAction = await actions.request(branch.id, "first", {
      ...request,
      url: "https://different.example.test/approve",
    });
    const otherAction = await actions.request(otherSession.id, "first", {
      ...request,
      url: null,
    });
    assert.equal(branchAction.intercepted, false);
    assert.equal(otherAction.intercepted, false);
    assert.deepEqual(
      (await actions.pending({ evalId: evaluation.id }))
        .map((action) => action.id)
        .sort(),
      [first.id, branchAction.id].sort(),
    );
    assert.deepEqual(
      (await actions.pending({ sessionId: session.id })).map(
        (action) => action.id,
      ),
      [first.id],
    );
    assert.deepEqual(
      await actions.pending({
        sessionId: session.id,
        evalId: otherEvaluation.id,
      }),
      [],
    );
    await assert.rejects(actions.pending({}), /Select a session or evaluation/);

    await db.$disconnect();
    await migrateDatabase(directory);
    db = new Database();
    actions = new PrismaHumanActionRepository(db);
    assert.deepEqual(await actions.find(first.id), first);
    assert.equal((await actions.pending({ evalId: evaluation.id })).length, 2);

    const resolved = await Promise.all([
      actions.resolve(first.id, {
        status: "completed",
        response: "Approved in development.",
      }),
      actions.resolve(first.id, {
        status: "completed",
        response: "Approved in development.",
      }),
    ]);
    assert.deepEqual(resolved[0], resolved[1]);
    assert.ok(resolved[0].resolvedAt);
    await assert.rejects(
      actions.resolve(first.id, { status: "declined", response: "No." }),
      /different result/,
    );
    await assert.rejects(
      actions.resolve(randomUUID(), { status: "completed", response: "" }),
      /not found/,
    );
    const next = await actions.request(session.id, "second", request);
    const competing = await Promise.allSettled([
      actions.resolve(next.id, { status: "completed", response: "Done." }),
      actions.resolve(next.id, { status: "declined", response: "No." }),
    ]);
    assert.equal(
      competing.filter((result) => result.status === "fulfilled").length,
      1,
    );
    assert.equal(
      competing.filter((result) => result.status === "rejected").length,
      1,
    );

    const competingRequests = await Promise.allSettled([
      actions.request(session.id, "third", request),
      actions.request(session.id, "fourth", request),
    ]);
    assert.equal(
      competingRequests.filter((result) => result.status === "fulfilled")
        .length,
      1,
    );
    assert.equal(
      competingRequests.filter((result) => result.status === "rejected").length,
      1,
    );
    assert.equal((await actions.pending({ sessionId: session.id })).length, 1);
    await actions.cancelPending(session.id, "The user cancelled the session.");
    assert.equal((await actions.pending({ sessionId: session.id })).length, 0);
    assert.equal((await actions.find(branchAction.id))?.status, "pending");
    await db.session.update({
      where: { id: branch.id },
      data: { status: "cancelled" },
    });
    await assert.rejects(
      actions.resolve(branchAction.id, {
        status: "completed",
        response: "Too late.",
      }),
      /no longer running/,
    );
    await actions.cancelInactive();
    assert.equal((await actions.find(branchAction.id))?.status, "cancelled");
    assert.equal((await actions.find(otherAction.id))?.status, "pending");
    await db.session.delete({ where: { id: otherSession.id } });
    assert.equal(await actions.find(otherAction.id), null);
  } finally {
    await db?.$disconnect();
    if (previousDirectory === undefined) delete process.env.STUNTHOG_DATA_DIR;
    else process.env.STUNTHOG_DATA_DIR = previousDirectory;
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    await rm(directory, { recursive: true, force: true });
  }
});
