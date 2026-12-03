import "reflect-metadata";
import { Database as SQLite } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Resource } from "../src/catalog/domain/resource.js";
import { PrismaCatalog } from "../src/catalog/infrastructure/prisma-catalog.js";
import { KeyVault } from "../src/credentials/key-vault.js";
import { EvaluationsService } from "../src/evaluations/application/evaluations-service.js";
import { Evaluation } from "../src/evaluations/domain/evaluation.js";
import { ModelSettings } from "../src/evaluations/domain/model-settings.js";
import { PrismaEvaluationRepository } from "../src/evaluations/infrastructure/prisma-evaluation-repository.js";
import type { HarnessRegistry } from "../src/harnesses/domain/harness-registry.js";
import { resolveDatabasePath } from "../src/infrastructure/data-directory.js";
import { Database } from "../src/infrastructure/database.js";
import { migrateDatabase } from "../src/infrastructure/migrations.js";
import { OpenRouterOperatorModels } from "../src/operators/infrastructure/openrouter-operator-models.js";
import { SessionQueue } from "../src/sessions/application/session-queue.js";
import type { SessionWorker } from "../src/sessions/application/session-worker.js";
import { StartSessions } from "../src/sessions/application/start-sessions.js";
import type { ExecutionSnapshot } from "../src/sessions/domain/execution-snapshot.js";
import { ArtifactStore } from "../src/sessions/infrastructure/artifact-store.js";
import { PrismaSessionRepository } from "../src/sessions/infrastructure/prisma-session-repository.js";
import { SettingsService } from "../src/settings/application/settings-service.js";
import { PrismaSettingsRepository } from "../src/settings/infrastructure/prisma-settings-repository.js";

test("human actions default to disabled and require an operator", () => {
  const input = {
    id: crypto.randomUUID(),
    title: "Human action",
    prompt: "Configure the project.",
    criteria: [{ id: crypto.randomUUID(), description: "The project works." }],
    environmentId: null,
    personaId: null,
    skillIds: [],
    mcpIds: [],
    models: [],
    judge: { model: "test" },
    revision: 1,
  };
  assert.equal(
    Evaluation.restore(input).snapshot().operatorAllowHumanActions,
    false,
  );
  assert.throws(
    () => Evaluation.restore({ ...input, operatorAllowHumanActions: true }),
    /Add an operator/,
  );
  assert.throws(
    () =>
      Evaluation.restore({
        ...input,
        personaId: crypto.randomUUID(),
        operatorAllowHumanActions: true,
      }),
    /Add an operator/,
  );
  assert.equal(
    Evaluation.restore({
      ...input,
      personaId: crypto.randomUUID(),
      operatorModel: "operator",
      operatorAllowHumanActions: true,
    }).snapshot().operatorAllowHumanActions,
    true,
  );
});

test("operator configuration preserves old records and freezes each session's persona", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stunthog-operator-config-"));
  const previousDirectory = process.env.STUNTHOG_DATA_DIR;
  const previousUrl = process.env.DATABASE_URL;
  let db: Database | undefined;
  let starter: StartSessions | undefined;
  try {
    const old = new SQLite(resolveDatabasePath(directory), { create: true });
    const legacyId = crypto.randomUUID();
    const legacyPersonaId = crypto.randomUUID();
    const legacySessionId = crypto.randomUUID();
    const legacySnapshot = {
      persona: {
        title: "Previous persona",
        description: "Original agent instructions",
      },
    };
    try {
      old.exec("CREATE TABLE _stunthog_migrations(name TEXT PRIMARY KEY)");
      const path = join(import.meta.dir, "../prisma/migrations");
      for (const name of (await readdir(path))
        .sort()
        .filter((name) => name < "202612020001")) {
        old.exec(await readFile(join(path, name, "migration.sql"), "utf8"));
        old
          .query("INSERT INTO _stunthog_migrations(name) VALUES (?)")
          .run(name);
      }
      old
        .query(
          "INSERT INTO Persona(id,title,description,updatedAt) VALUES (?,'Previous persona','Original agent instructions',CURRENT_TIMESTAMP)",
        )
        .run(legacyPersonaId);
      old
        .query(
          "INSERT INTO Eval(id,title,prompt,personaId,judge,updatedAt) VALUES (?,'Existing','Existing task',?,'{}',CURRENT_TIMESTAMP)",
        )
        .run(legacyId, legacyPersonaId);
      old
        .query(
          "INSERT INTO Session(id,evalId,batchId,model,harness,status,snapshot) VALUES (?,?,'previous-batch','previous-model','pi','completed',?)",
        )
        .run(legacySessionId, legacyId, JSON.stringify(legacySnapshot));
    } finally {
      old.close();
    }
    await migrateDatabase(directory);
    db = new Database();
    const oldRecord = await db.eval.findUniqueOrThrow({
      where: { id: legacyId },
    });
    assert.equal(oldRecord.prompt, "Existing task");
    assert.equal(oldRecord.operatorModel, null);
    assert.equal(oldRecord.operatorAllowHumanActions, false);
    assert.equal(oldRecord.personaId, legacyPersonaId);
    const oldSession = await db.session.findUniqueOrThrow({
      where: { id: legacySessionId },
    });
    assert.deepEqual(oldSession.snapshot, legacySnapshot);
    assert.equal(oldSession.operatorUsage, null);

    const catalog = new PrismaCatalog(db);
    const persona = Resource.create({
      kind: "persona",
      title: "Developer",
      description: "I prefer simple commands.",
    });
    await catalog.save(persona);
    const vault = new KeyVault(db);
    await vault.save("openrouter", "controlled-test-key");
    const repository = new PrismaEvaluationRepository(db);
    const evals = new EvaluationsService(repository);
    const model = {
      ...ModelSettings.create({ model: "agent-model" }).value,
      count: 2,
    };
    const evaluation = await evals.save({
      title: "Ask the user",
      prompt: "Build a page",
      criteria: [{ description: "The page works" }],
      models: [model],
      judge: { ...model, count: 1 },
      personaId: persona.value.id,
      operatorModel: "operator-model",
      operatorAllowHumanActions: true,
    });
    assert.deepEqual(
      (await evals.get(evaluation.id)).snapshot().operatorModel,
      evaluation.operatorModel,
    );
    assert.equal(
      (await evals.get(evaluation.id)).snapshot().operatorAllowHumanActions,
      true,
    );
    await assert.rejects(catalog.delete("persona", persona.value.id));
    assert.deepEqual(
      (await evals.duplicate(evaluation.id)).operatorModel,
      evaluation.operatorModel,
    );
    assert.equal(
      (await evals.duplicate(evaluation.id)).operatorAllowHumanActions,
      true,
    );
    assert.equal((await db.session.findMany()).length, 1);
    const {
      id: _id,
      operatorModel: _operatorModel,
      operatorAllowHumanActions: _operatorAllowHumanActions,
      ...legacyUpdate
    } = evaluation;
    const revised = await evals.save(legacyUpdate, evaluation.id);
    assert.deepEqual(revised.operatorModel, evaluation.operatorModel);
    assert.equal(revised.operatorAllowHumanActions, true);
    assert.throws(() =>
      Evaluation.restore({
        ...evaluation,
        operatorModel: " ",
      }),
    );

    const snapshots: ExecutionSnapshot[] = [];
    const harnesses: HarnessRegistry = {
      get: () =>
        ({ provider: "openrouter" }) as ReturnType<HarnessRegistry["get"]>,
      catalog: async () => [
        {
          id: "pi",
          title: "Pi",
          installed: true,
          provider: "openrouter",
          supportsMcp: true,
          judgeSupportsMcp: true,
          models: [{ id: model.model, name: "Agent" }],
        },
      ],
    };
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
      harnesses,
      vault,
      new SettingsService(new PrismaSettingsRepository(db)),
      new SessionQueue(),
      undefined,
      { list: async () => [{ id: "operator-model", name: "Operator" }] },
    );
    const legacyEvaluation = await evals.duplicate(evaluation.id);
    await db.eval.update({
      where: { id: legacyEvaluation.id },
      data: { operatorModel: null, operatorAllowHumanActions: false },
    });
    const {
      id: legacyEvalId,
      operatorModel: _legacyModel,
      ...legacyFields
    } = (await evals.get(legacyEvaluation.id)).snapshot();
    const preserved = await evals.save(legacyFields, legacyEvalId);
    assert.equal(preserved.personaId, persona.value.id);
    assert.equal(preserved.operatorModel, null);
    await assert.rejects(
      starter.start(legacyEvalId),
      /both a persona and an operator model/,
    );
    await assert.rejects(
      evals.save({ ...legacyFields, criteria: [{ description: "Criterion" }] }),
      /both a persona and an operator model/,
    );
    const batch = await starter.start(evaluation.id);
    await starter.onModuleDestroy();
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[0]?.persona, null);
    assert.notEqual(snapshots[0]?.operator, snapshots[1]?.operator);
    assert.equal(snapshots[0]?.operator?.allowHumanActions, true);
    assert.equal(
      snapshots[0]?.operator?.persona.description,
      "I prefer simple commands.",
    );
    const saved = await db.session.findFirstOrThrow({
      where: { batchId: batch.batchId },
    });
    const { id: _enabledId, ...enabledFields } = revised;
    const disabled = await evals.save(
      { ...enabledFields, operatorAllowHumanActions: false },
      evaluation.id,
    );
    assert.equal(disabled.operatorAllowHumanActions, false);
    assert.equal(disabled.operatorModel, "operator-model");
    await catalog.save(
      Resource.restore({ ...persona.value, description: "Changed persona" }),
    );
    const { id: _revisedId, ...fields } = disabled;
    await evals.save(
      {
        ...fields,
        personaId: null,
        operatorModel: null,
        operatorAllowHumanActions: false,
      },
      evaluation.id,
    );
    const reopened = new Database();
    try {
      const restored = await reopened.session.findUniqueOrThrow({
        where: { id: saved.id },
      });
      assert.equal(
        (restored.snapshot as unknown as ExecutionSnapshot).operator?.persona
          .description,
        "I prefer simple commands.",
      );
      assert.equal(
        (restored.snapshot as unknown as ExecutionSnapshot).operator
          ?.allowHumanActions,
        true,
      );
      assert.equal(
        (
          await new PrismaEvaluationRepository(reopened).find(evaluation.id)
        )?.snapshot().operatorAllowHumanActions,
        false,
      );
      assert.equal(
        (
          await new PrismaEvaluationRepository(reopened).find(evaluation.id)
        )?.snapshot().operatorModel,
        null,
      );
    } finally {
      await reopened.$disconnect();
    }
    const invalid = await evals.save({
      ...legacyUpdate,
      criteria: [{ description: "The page works" }],
      operatorModel: "unsupported",
    });
    const before = await db.session.count();
    await assert.rejects(
      starter.start(invalid.id),
      /supported OpenRouter model/,
    );
    assert.equal(await db.session.count(), before);
    const imported = await starter.loadFiles(invalid.id, [
      {
        filename: "recording.json",
        content: JSON.stringify([
          {
            role: "assistant",
            model: "agent-model",
            content: [{ type: "text", text: "Done" }],
          },
        ]),
      },
    ]);
    await starter.onModuleDestroy();
    const recording = await db.session.findFirstOrThrow({
      where: { batchId: imported.batchId },
    });
    assert.equal(
      (recording.snapshot as unknown as ExecutionSnapshot).operator,
      null,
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

test("operator model catalog filters capabilities and shares cached reads", async (context) => {
  const fetchMock = context.mock.method(globalThis, "fetch", async () =>
    Response.json({
      data: [
        {
          id: "structured",
          name: "Structured",
          supported_parameters: ["structured_outputs"],
        },
        {
          id: "text-only",
          name: "Text",
          supported_parameters: ["response_format"],
        },
        { id: "unknown", name: "Unknown" },
      ],
    }),
  );
  const catalog = new OpenRouterOperatorModels();
  const [first, second] = await Promise.all([catalog.list(), catalog.list()]);
  assert.deepEqual(first, [{ id: "structured", name: "Structured" }]);
  first.length = 0;
  assert.equal(second.length, 1);
  assert.equal((await catalog.list()).length, 1);
  assert.equal(fetchMock.mock.callCount(), 1);
});
