import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessRuntime } from "../src/harnesses/domain/execution.js";
import { dockerCommand } from "../src/sessions/infrastructure/docker-command.js";
import {
  LocalDockerResources,
  reserveDockerContainer,
} from "../src/sessions/infrastructure/docker-resources.js";
import { DefaultWorkspaceRuntimeFactory } from "../src/sessions/infrastructure/workspace-runtime-factory.js";
import {
  canCleanContainer,
  type DockerContainerUsage,
} from "../src/settings/domain/docker-resources.js";

test("older containers become eligible only after Docker stops them", () => {
  const row: DockerContainerUsage = {
    id: "a".repeat(64),
    name: "old",
    state: "running",
    owner: "legacy",
    sessionId: null,
    harness: null,
    cpu: null,
    memory: null,
    disk: null,
  };
  assert.equal(canCleanContainer(row), false);
  assert.equal(canCleanContainer({ ...row, state: "paused" }), false);
  assert.equal(canCleanContainer({ ...row, state: "exited" }), true);
  assert.equal(
    canCleanContainer({ ...row, state: "exited", owner: "session" }),
    false,
  );
});

test(
  "Docker cleanup rechecks ownership and only removes the selected unused container",
  {
    skip: !process.env.STUNTHOG_DOCKER_TEST,
    timeout: 60000,
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "stunthog-docker-monitor-"));
    const previous = process.env.STUNTHOG_DATA_DIR;
    process.env.STUNTHOG_DATA_DIR = root;
    const workspace = join(root, "workspace"),
      sessionId = crypto.randomUUID();
    const monitor = new LocalDockerResources();
    const reservation = reserveDockerContainer("pi");
    let fixture = "";
    let runtime: HarnessRuntime | undefined;
    try {
      await mkdir(workspace);
      runtime = await new DefaultWorkspaceRuntimeFactory().create(
        {
          executionMode: "docker",
          title: "Test",
          workspacePath: null,
          repositoryUrl: null,
          dockerfilePath: null,
          dockerfileContent: "FROM node:22-bookworm-slim",
        },
        root,
        workspace,
        AbortSignal.timeout(30000),
        "pi",
        sessionId,
      );
      assert.ok(runtime.imageId);
      fixture = (
        await dockerCommand([
          "run",
          "--rm",
          "--detach",
          "--network=none",
          ...reservation.labels.flatMap((label) => ["--label", label]),
          "--mount",
          `type=bind,source=${root},target=/stunthog`,
          runtime.imageId,
          "sleep",
          "60",
        ])
      ).trim();
      const first = await monitor.usage();
      const active = first.containers.find((c) => c.sessionId === sessionId);
      assert.ok(active?.cpu && active.memory);
      assert.equal(active.owner, "session");
      assert.equal(
        first.containers.find((c) => c.id === fixture)?.owner,
        "session",
      );
      reservation.release();
      assert.equal(
        (await monitor.usage()).containers.find((c) => c.id === fixture)?.owner,
        "unused",
      );
      assert.deepEqual(
        await monitor.clean([active.id, fixture, fixture, "0".repeat(64)]),
        { removed: 1, skipped: 2, failed: 0 },
      );
      assert.deepEqual(await monitor.clean([fixture]), {
        removed: 0,
        skipped: 1,
        failed: 0,
      });
    } finally {
      reservation.release();
      if (fixture)
        await dockerCommand(["rm", "--force", fixture]).catch(() => {});
      await runtime?.close();
      if (previous === undefined) delete process.env.STUNTHOG_DATA_DIR;
      else process.env.STUNTHOG_DATA_DIR = previous;
      await rm(root, { recursive: true, force: true });
    }
  },
);
