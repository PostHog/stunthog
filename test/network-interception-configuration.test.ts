import "reflect-metadata";
import { Database as SQLite } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { networkInterceptionsSchema } from "../src/catalog/domain/network-interception.js";
import { Resource } from "../src/catalog/domain/resource.js";
import { PrismaCatalog } from "../src/catalog/infrastructure/prisma-catalog.js";
import type { CredentialStore } from "../src/credentials/provider.js";
import { EvaluationsService } from "../src/evaluations/application/evaluations-service.js";
import { ModelSettings } from "../src/evaluations/domain/model-settings.js";
import { PrismaEvaluationRepository } from "../src/evaluations/infrastructure/prisma-evaluation-repository.js";
import type { HarnessRegistry } from "../src/harnesses/domain/harness-registry.js";
import { resolveDatabasePath } from "../src/infrastructure/data-directory.js";
import { Database } from "../src/infrastructure/database.js";
import { migrateDatabase } from "../src/infrastructure/migrations.js";
import { SessionQueue } from "../src/sessions/application/session-queue.js";
import type { SessionWorker } from "../src/sessions/application/session-worker.js";
import { StartSessions } from "../src/sessions/application/start-sessions.js";
import type { ExecutionSnapshot } from "../src/sessions/domain/execution-snapshot.js";
import { ArtifactStore } from "../src/sessions/infrastructure/artifact-store.js";
import { PrismaSessionRepository } from "../src/sessions/infrastructure/prisma-session-repository.js";
import { SettingsService } from "../src/settings/application/settings-service.js";
import { PrismaSettingsRepository } from "../src/settings/infrastructure/prisma-settings-repository.js";

const route = {
  sourceOrigin: "https://us.posthog.com",
  targetOrigin: "http://host.docker.internal:8000",
};

test("network interception validates and normalizes origins", () => {
  assert.deepEqual(networkInterceptionsSchema.parse(undefined), []);
  assert.deepEqual(
    networkInterceptionsSchema.parse([
      { ...route, sourceOrigin: " HTTPS://US.POSTHOG.COM:443/ " },
    ]),
    [route],
  );
  for (const invalid of [
    "ftp://example.com",
    "https://user:password@example.com",
    "https://@example.com",
    "https://example.com/api",
    "https://example.com/.",
    "https://example.com?",
    "https://example.com#fragment",
    "https://example.\ncom",
    "https://example.com\\path",
  ]) {
    for (const field of ["sourceOrigin", "targetOrigin"])
      assert.throws(() =>
        networkInterceptionsSchema.parse([{ ...route, [field]: invalid }]),
      );
  }
  assert.throws(() =>
    networkInterceptionsSchema.parse([
      route,
      { ...route, sourceOrigin: "https://US.POSTHOG.COM:443/" },
    ]),
  );
  assert.throws(() =>
    networkInterceptionsSchema.parse([
      { ...route, targetOrigin: route.sourceOrigin },
    ]),
  );
  assert.throws(() =>
    networkInterceptionsSchema.parse([
      route,
      { sourceOrigin: route.targetOrigin, targetOrigin: "http://third.test" },
      { sourceOrigin: "http://third.test", targetOrigin: route.sourceOrigin },
    ]),
  );
  assert.throws(() =>
    networkInterceptionsSchema.parse([
      route,
      { sourceOrigin: route.targetOrigin, targetOrigin: "http://third.test" },
    ]),
  );
  assert.throws(() =>
    networkInterceptionsSchema.parse([
      { ...route, targetOrigin: "http://US.POSTHOG.COM.:8000" },
    ]),
  );
  for (const sourceOrigin of [
    "http://localhost",
    "https://test.localhost",
    "http://host.docker.internal",
    "http://127.0.0.1",
    "https://[::1]",
    "https://us.posthog.com:18080",
    "https://us.posthog.com:18081",
  ])
    assert.throws(() =>
      networkInterceptionsSchema.parse([{ ...route, sourceOrigin }]),
    );
});

test("network interception requires a Docker environment", () => {
  const environment = {
    kind: "environment",
    title: "Dev",
    workspacePath: null,
  };
  const local = Resource.create(environment);
  assert(local.value.kind === "environment");
  assert.deepEqual(local.value.networkInterceptions, []);
  assert.throws(
    () => Resource.create({ ...environment, networkInterceptions: [route] }),
    /Use Docker execution/,
  );
  const docker = Resource.create({
    ...environment,
    executionMode: "docker",
    networkInterceptions: [route],
  });
  assert(docker.value.kind === "environment");
  assert.deepEqual(docker.value.networkInterceptions, [route]);
});

test("network interception migration preserves records and freezes session routes across restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stunthog-network-config-"));
  const previousDirectory = process.env.STUNTHOG_DATA_DIR;
  const previousUrl = process.env.DATABASE_URL;
  let db: Database | undefined;
  let starter: StartSessions | undefined;
  try {
    const oldId = crypto.randomUUID();
    const old = new SQLite(resolveDatabasePath(directory), { create: true });
    try {
      old.exec("CREATE TABLE _stunthog_migrations(name TEXT PRIMARY KEY)");
      const path = join(import.meta.dir, "../prisma/migrations");
      for (const name of (await readdir(path))
        .sort()
        .filter((name) => name < "202612020002")) {
        old.exec(await readFile(join(path, name, "migration.sql"), "utf8"));
        old
          .query("INSERT INTO _stunthog_migrations(name) VALUES (?)")
          .run(name);
      }
      old
        .query(
          "INSERT INTO Environment(id,title,workspacePath,updatedAt) VALUES (?,'Existing',NULL,CURRENT_TIMESTAMP)",
        )
        .run(oldId);
    } finally {
      old.close();
    }
    await migrateDatabase(directory);
    db = new Database();
    const catalog = new PrismaCatalog(db);
    const oldEnvironment = (await catalog.list()).environments.find(
      (item) => item.id === oldId,
    );
    assert.equal(oldEnvironment?.title, "Existing");
    assert.deepEqual(oldEnvironment?.networkInterceptions, []);

    const environment = Resource.create({
      kind: "environment",
      title: "Development",
      workspacePath: null,
      executionMode: "docker",
      networkInterceptions: [route],
    });
    await catalog.save(environment);
    const repository = new PrismaEvaluationRepository(db);
    const model = ModelSettings.create({ model: "test-model", count: 2 }).value;
    const evaluation = await new EvaluationsService(repository).save({
      title: "Development routing",
      prompt: "Use the CLI",
      criteria: [{ description: "The CLI works" }],
      models: [model],
      judge: model,
      environmentId: environment.value.id,
    });
    const snapshots: ExecutionSnapshot[] = [];
    starter = new StartSessions(
      repository,
      catalog,
      new PrismaSessionRepository(db),
      new ArtifactStore(db),
      {
        execute: async (_session: unknown, snapshot: ExecutionSnapshot) => {
          snapshots.push(snapshot);
        },
      } as unknown as SessionWorker,
      {
        get: () => ({ provider: "openrouter" }),
        catalog: async () => [
          {
            id: "pi",
            title: "Pi",
            installed: true,
            provider: "openrouter",
            supportsMcp: true,
            judgeSupportsMcp: true,
            models: [{ id: model.model, name: "Test" }],
          },
        ],
      } as unknown as HarnessRegistry,
      { read: async () => "controlled-test-key" } as unknown as CredentialStore,
      new SettingsService(new PrismaSettingsRepository(db)),
      new SessionQueue(),
    );
    const batch = await starter.start(evaluation.id);
    await starter.onModuleDestroy();
    assert.equal(snapshots.length, 2);
    assert.deepEqual(snapshots[0]?.environment?.networkInterceptions, [route]);
    assert.notEqual(
      snapshots[0]?.environment?.networkInterceptions,
      snapshots[1]?.environment?.networkInterceptions,
    );
    const changedRoute = {
      ...route,
      targetOrigin: "http://host.docker.internal:9000",
    };
    await catalog.save(
      Resource.restore({
        ...environment.value,
        networkInterceptions: [changedRoute],
      }),
    );
    await db.$disconnect();
    await migrateDatabase(directory);
    db = new Database();
    assert.deepEqual(
      (await new PrismaCatalog(db).list()).environments.find(
        (item) => item.id === environment.value.id,
      )?.networkInterceptions,
      [changedRoute],
    );
    const saved = await db.session.findMany({
      where: { batchId: batch.batchId },
    });
    assert.equal(saved.length, 2);
    for (const session of saved)
      assert.deepEqual(
        (session.snapshot as unknown as ExecutionSnapshot).environment
          ?.networkInterceptions,
        [route],
      );
  } finally {
    await starter?.onModuleDestroy();
    await db?.$disconnect();
    if (previousDirectory === undefined) delete process.env.STUNTHOG_DATA_DIR;
    else process.env.STUNTHOG_DATA_DIR = previousDirectory;
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    await rm(directory, { recursive: true, force: true });
  }
});
