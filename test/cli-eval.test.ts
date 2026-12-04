import "reflect-metadata";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NestFactory } from "@nestjs/core";
import { StandaloneEvalModule } from "../src/application.module.js";
import { runEvalFile } from "../src/cli/eval-command.js";
import { loadEvalFile } from "../src/cli/eval-file.js";
import type { Harness } from "../src/harnesses/domain/harness.js";
import { HarnessRegistry } from "../src/harnesses/domain/harness-registry.js";
import { resolveDatabasePath } from "../src/infrastructure/data-directory.js";
import { Database } from "../src/infrastructure/database.js";

const yaml = `version: 1
title: Check workspace
prompt: Read the workspace.
criteria: [The expected file exists.]
environment:
  workspacePath: ./project
skills:
  inspect:
    title: Inspect
    filePath: ./instructions.md
agentSkills: [inspect]
mcpServers:
  docs:
    title: Docs
    url: https://docs.example.test/mcp
agentMcps: [docs]
models:
  - model: controlled
    count: 2
judge:
  model: controlled
  skills: [inspect]
  mcps:
    - server: docs
      allowedTools: [read]
sessionConcurrency: 1
experimentArms:
  - name: Control
  - name: Variant
    responseOverrides:
      - target: {kind: mcp, server: docs}
        find: old
        replacement: new
`;

test("YAML resolves file paths and maps MCP keys to shared session IDs", async () => {
  const root = await mkdtemp(join(tmpdir(), "stunthog-yaml-test-"));
  try {
    const filename = join(root, "evaluation.yaml");
    await mkdir(join(root, "project"));
    await writeFile(join(root, "instructions.md"), "Inspect the project.");
    await writeFile(filename, yaml);
    const { evaluation, resources } = await loadEvalFile(filename);
    const data = evaluation.snapshot();
    assert.equal(
      resources.environments[0]?.workspacePath,
      join(root, "project"),
    );
    assert.equal(resources.skills[0]?.content, "Inspect the project.");
    assert.equal(
      data.experimentArms?.[1]?.responseOverrides[0]?.target.kind,
      "mcp",
    );
    const target = data.experimentArms?.[1]?.responseOverrides[0]?.target;
    assert.equal(target?.kind === "mcp" && target.serverId, data.mcpIds[0]);
    for (const [source, message] of [
      [`${yaml}\nversion: 1`, /unique/],
      [`${yaml}\n---\nversion: 1`, /multiple|single/i],
      [
        yaml.replace("agentMcps: [docs]", "agentMcps: [missing]"),
        /agentMcps\.0.*missing/,
      ],
      [
        `${yaml}\noperator:\n  model: controlled\n  persona: {title: Dev, description: Inspect}\n  allowHumanActions: true`,
        /operator\.allowHumanActions/,
      ],
      [`${yaml}\nextra: true`, /extra/],
    ] as const) {
      await writeFile(filename, source);
      await assert.rejects(loadEvalFile(filename), message);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "eval accepts piped YAML with either stdin syntax and resolves paths from the working directory",
  { timeout: 45000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "stunthog-yaml-stdin-"));
    try {
      const cli = [
        `--tsconfig-override=${join(import.meta.dir, "../tsconfig.json")}`,
        join(import.meta.dir, "../src/cli.ts"),
        "eval",
      ];
      await mkdir(join(root, "project"));
      await writeFile(join(root, "instructions.md"), "Inspect the project.");
      await writeFile(join(root, "existing.json"), "Keep this report.");
      for (const input of [[], ["-"]]) {
        const result = spawnSync(
          process.execPath,
          [...cli, ...input, "--output", "existing.json"],
          { cwd: root, input: yaml, encoding: "utf8", timeout: 10000 },
        );
        assert.equal(result.status, 2, result.stderr);
        assert.match(result.stderr, /The report already exists/);
        assert.equal(result.stdout, "");
      }
      const empty = spawnSync(process.execPath, cli, {
        cwd: root,
        input: "",
        encoding: "utf8",
        timeout: 10000,
      });
      assert.equal(empty.status, 2);
      assert.match(empty.stderr, /Enter a YAML evaluation/);
      assert.equal(empty.stdout, "");
      assert.equal(
        await readFile(join(root, "existing.json"), "utf8"),
        "Keep this report.",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "CLI evaluates, reports failures and interruptions, and leaves the UI database untouched",
  { timeout: 30000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "stunthog-cli-test-"));
    const previous = {
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
      STUNTHOG_DATA_DIR: process.env.STUNTHOG_DATA_DIR,
    };
    try {
      const project = join(root, "project");
      const ui = join(project, "app-state");
      await mkdir(ui, { recursive: true });
      const uiDatabase = resolveDatabasePath(ui);
      await writeFile(uiDatabase, "existing UI data");
      await writeFile(join(project, "app.txt"), "workspace input");
      await writeFile(join(root, "instructions.md"), "Inspect the project.");
      const filename = join(root, "evaluation.yml");
      await writeFile(filename, yaml);
      process.env.STUNTHOG_DATA_DIR = ui;
      process.env.OPENROUTER_API_KEY = "controlled-key";

      let mode: "pass" | "fail" | "interrupt" = "pass";
      let temporary = "";
      let agentCalls = 0;
      const harness: Harness = {
        id: "pi",
        title: "Pi",
        provider: "openrouter",
        binary: null,
        supportsMcp: true,
        judgeSupportsMcp: true,
        models: async () => [{ id: "controlled", name: "Controlled" }],
        async run(input) {
          const result = {
            label: input.label,
            status: "completed" as const,
            durationMs: 1,
          };
          if (input.label === "judge") {
            assert.deepEqual(input.mcps?.[0]?.allowedTools, ["read"]);
            const raw = input.prompt.match(/^Criteria: (.+)$/m)?.[1];
            assert.ok(raw);
            const criteria = JSON.parse(raw) as { id: string }[];
            return {
              ...result,
              text: JSON.stringify({
                summary: "Workspace assessed.",
                decisions: criteria.map(({ id }) => ({
                  criterionId: id,
                  passed: mode === "pass",
                  feedback: "Checked the fixture.",
                })),
              }),
            };
          }
          agentCalls++;
          assert.equal(
            await readFile(join(input.workspace, "app.txt"), "utf8"),
            "workspace input",
          );
          await assert.rejects(
            readFile(join(input.workspace, "app-state", "stunthog_dev.db")),
            { code: "ENOENT" },
          );
          assert.equal(input.apiKey, "controlled-key");
          assert.equal(input.skills.length, 1);
          if (mode === "interrupt") {
            process.emit("SIGINT");
            input.signal.throwIfAborted();
          }
          return { ...result, text: "Read the fixture." };
        },
      };
      const bootstrap = async () => {
        temporary = process.env.STUNTHOG_DATA_DIR ?? "";
        const app = await NestFactory.createApplicationContext(
          StandaloneEvalModule,
          { logger: false, abortOnError: false },
        );
        assert.equal(await app.get(Database).eval.count(), 0);
        Object.assign(app.get(HarnessRegistry), {
          get: () => harness,
          catalog: async () => [
            {
              id: harness.id,
              title: harness.title,
              provider: harness.provider,
              installed: true,
              models: await harness.models(),
              judgeSupportsMcp: true,
            },
          ],
        });
        return app;
      };
      const reportPath = join(root, "evaluation.results.json");
      let stdout = "";
      const write = process.stdout.write;
      process.stdout.write = ((chunk: string) => {
        stdout += chunk;
        return true;
      }) as typeof write;
      try {
        assert.equal(await runEvalFile(filename, undefined, bootstrap), 0);
        await assert.rejects(readFile(reportPath), { code: "ENOENT" });
        const printed = JSON.parse(stdout);
        assert.equal(printed.acceptance, 1);
        assert.equal(printed.sessions.length, 4);

        stdout = "";
        assert.equal(await runEvalFile(filename, reportPath, bootstrap), 0);
        assert.equal(stdout, "");
      } finally {
        process.stdout.write = write;
      }
      const saved = JSON.parse(await readFile(reportPath, "utf8"));
      assert.equal(saved.acceptance, 1);
      assert.equal(saved.sessions.length, 4);
      assert.deepEqual(
        new Set(
          saved.sessions.map(
            (session: { arm: { name: string } }) => session.arm.name,
          ),
        ),
        new Set(["Control", "Variant"]),
      );
      assert.equal(saved.sessions[0].usage.agent, null);
      assert.equal(
        saved.sessions[0].criteria[0].feedback,
        "Checked the fixture.",
      );
      assert.equal(await runEvalFile(filename, reportPath, bootstrap), 2);
      assert.deepEqual(JSON.parse(await readFile(reportPath, "utf8")), saved);
      mode = "fail";
      assert.equal(
        await runEvalFile(filename, join(root, "failed.json"), bootstrap),
        1,
      );
      mode = "interrupt";
      const partial = join(root, "partial.json");
      assert.equal(await runEvalFile(filename, partial, bootstrap), 130);
      const cancelled = JSON.parse(await readFile(partial, "utf8"));
      assert.equal(cancelled.sessions.length, 4);
      assert.ok(
        cancelled.sessions.every(
          (session: { status: string }) => session.status === "cancelled",
        ),
      );
      assert.equal(cancelled.sessions[0].criteria[0].passed, null);
      assert.equal(agentCalls, 13);
      assert.equal(await readFile(uiDatabase, "utf8"), "existing UI data");
      assert.equal(process.env.STUNTHOG_DATA_DIR, ui);
      await assert.rejects(readFile(resolveDatabasePath(temporary)), {
        code: "ENOENT",
      });
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  },
);
