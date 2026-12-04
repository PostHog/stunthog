import { link, lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Injectable } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { Command, CommandRunner, Option } from "nest-commander";
import { StandaloneEvalModule } from "../application.module.js";
import type { EvaluationData } from "../evaluations/domain/evaluation.js";
import type { HarnessResult } from "../harnesses/domain/harness.js";
import { resolveDataDirectory } from "../infrastructure/data-directory.js";
import { Database } from "../infrastructure/database.js";
import { migrateDatabase } from "../infrastructure/migrations.js";
import { StartSessions } from "../sessions/application/start-sessions.js";
import type { ExecutionSnapshot } from "../sessions/domain/execution-snapshot.js";
import { loadEvalFile } from "./eval-file.js";

function createContext() {
  return NestFactory.createApplicationContext(StandaloneEvalModule, {
    logger: false,
    abortOnError: false,
  });
}

async function report(db: Database, evaluation: EvaluationData) {
  const records = await db.session.findMany({
    where: { evalId: evaluation.id },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: { decisions: true },
  });
  const sessions = records.map((row) => {
    const decisions = new Map(
      row.decisions.map((decision) => [decision.criterionSnapshotId, decision]),
    );
    return {
      id: row.id,
      model: row.model,
      harness: row.harness,
      arm: (row.snapshot as unknown as ExecutionSnapshot).experimentArm ?? null,
      status: row.status,
      verdict: row.verdict,
      error: row.error,
      durationMs: row.durationMs,
      costUsd: row.costUsd,
      usage: {
        agent: (row.agentResult as HarnessResult | null)?.usage ?? null,
        judge: (row.judgeResult as HarnessResult | null)?.usage ?? null,
        operator: row.operatorUsage,
      },
      criteria: evaluation.criteria.map(({ id }) => ({
        id,
        passed: decisions.get(id)?.passed ?? null,
        feedback: decisions.get(id)?.feedback ?? null,
      })),
      behaviorDrift: row.behaviorDrift,
    };
  });
  const passed = sessions.filter(
    (session) =>
      session.status === "completed" &&
      session.criteria.every((criterion) => criterion.passed === true),
  ).length;
  return {
    version: 1,
    title: evaluation.title,
    criteria: evaluation.criteria.map((criterion, index) => ({
      ...criterion,
      acceptance: sessions.length
        ? sessions.filter((session) => session.criteria[index]?.passed === true)
            .length / sessions.length
        : null,
    })),
    acceptance: sessions.length ? passed / sessions.length : null,
    passed,
    sessions,
  };
}

export async function runEvalFile(
  filename: string,
  output?: string,
  bootstrap = createContext,
) {
  const controller = new AbortController();
  const interrupt = () =>
    controller.abort(new Error("The evaluation was interrupted."));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);

  const previous = {
    STUNTHOG_DATA_DIR: process.env.STUNTHOG_DATA_DIR,
    DATABASE_URL: process.env.DATABASE_URL,
    PRISMA_QUERY_ENGINE_LIBRARY: process.env.PRISMA_QUERY_ENGINE_LIBRARY,
  };
  let directory: string | undefined;
  let reportDirectory: string | undefined;
  let app: Awaited<ReturnType<typeof createContext>> | undefined;
  let running = false;
  try {
    const { evaluation, resources, concurrency } = await loadEvalFile(
      filename,
      controller.signal,
    );
    const data = evaluation.snapshot();
    const destination = output === undefined ? undefined : resolve(output);
    if (destination !== undefined) {
      const exists = await lstat(destination).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        },
      );
      if (exists)
        throw new Error(`The report already exists at ${destination}.`);
      reportDirectory = await mkdtemp(
        join(dirname(destination), ".stunthog-report-"),
      );
    }
    const excludedDirectory = resolveDataDirectory();
    directory = await mkdtemp(join(tmpdir(), "stunthog-eval-"));
    await migrateDatabase(directory);
    app = await bootstrap();
    const db = app.get(Database);
    // Only the session foreign key needs a parent record in the temporary database.
    await db.eval.create({
      data: {
        id: data.id,
        title: data.title,
        prompt: data.prompt,
        judge: data.judge,
      },
    });

    let failure: unknown;
    try {
      await app
        .get(StartSessions)
        .runStandalone(
          evaluation,
          resources,
          concurrency,
          controller.signal,
          excludedDirectory,
        );
    } catch (error) {
      failure = error;
    }
    const result = await report(db, data);
    running = result.sessions.length > 0;
    if (!running && failure) throw failure;
    if (failure && !controller.signal.aborted)
      console.error(
        failure instanceof Error ? failure.message : String(failure),
      );

    const json = `${JSON.stringify(result, null, 2)}\n`;
    if (destination !== undefined && reportDirectory !== undefined) {
      const staged = join(reportDirectory, "report.json");
      await writeFile(staged, json, { mode: 0o600 });
      // Publish the complete report without replacing a file created during the run.
      await link(staged, destination);
      console.error(`Report saved to ${destination}.`);
    } else {
      process.stdout.write(json);
    }
    for (const session of result.sessions) {
      const outcome =
        session.status === "completed"
          ? session.criteria.every((criterion) => criterion.passed === true)
            ? "passed"
            : "criteria failed"
          : session.status;
      console.error(
        `${session.harness} / ${session.model}${session.arm ? ` / ${session.arm.name}` : ""} ${outcome}`,
      );
    }
    console.error(
      `${result.passed} of ${result.sessions.length} sessions passed.`,
    );
    if (controller.signal.aborted) return 130;
    return !failure && result.acceptance === 1 ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return controller.signal.aborted ? 130 : running ? 1 : 2;
  } finally {
    try {
      await app?.close();
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);
      await Promise.all(
        [directory, reportDirectory]
          .filter((path): path is string => !!path)
          .map((path) => rm(path, { recursive: true, force: true })),
      );
    }
  }
}

@Injectable()
@Command({
  name: "eval",
  arguments: "[file.yaml|-]",
  description: "Run an evaluation from a YAML file or stdin",
})
export class EvalCommand extends CommandRunner {
  override setCommand(command: Parameters<CommandRunner["setCommand"]>[0]) {
    command.exitOverride((error) => process.exit(error.exitCode === 0 ? 0 : 2));
    return super.setCommand(command);
  }

  async run([filename, ...extra]: string[], options: { output?: string }) {
    if (extra.length) {
      console.error("Specify one YAML file.");
      process.exitCode = 2;
      return;
    }
    if (filename === undefined && process.stdin.isTTY) {
      console.error("Specify a YAML file or pipe YAML to stdin.");
      process.exitCode = 2;
      return;
    }
    process.exitCode = await runEvalFile(filename ?? "-", options.output);
  }

  @Option({
    flags: "-o, --output <file.json>",
    description: "Write the JSON report to a file instead of stdout",
  })
  output(value: string) {
    return value;
  }
}
