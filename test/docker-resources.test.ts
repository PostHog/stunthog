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

test(
  "Docker cleanup removes only a selected sidecar's empty owned networks",
  { skip: !process.env.STUNTHOG_DOCKER_TEST, timeout: 60000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "stunthog-network-cleanup-"));
    const previous = process.env.STUNTHOG_DATA_DIR;
    process.env.STUNTHOG_DATA_DIR = root;
    const first = reserveDockerContainer("network", crypto.randomUUID());
    const second = reserveDockerContainer("network", crypto.randomUUID());
    const networks: string[] = [];
    const containers: string[] = [];
    const createNetwork = async (labels: string[]) => {
      const id = (
        await dockerCommand([
          "network",
          "create",
          ...labels.flatMap((label) => ["--label", label]),
          `stunthog-cleanup-${crypto.randomUUID()}`,
        ])
      ).trim();
      networks.push(id);
      return id;
    };
    const createContainer = async (network: string, labels: string[]) => {
      const id = (
        await dockerCommand([
          "run",
          "--rm",
          "--detach",
          "--network",
          network,
          ...labels.flatMap((label) => ["--label", label]),
          "--mount",
          `type=bind,source=${root},target=/stunthog-proxy`,
          "node:22-bookworm-slim",
          "sleep",
          "120",
        ])
      ).trim();
      containers.push(id);
      return id;
    };
    try {
      const owned = await createNetwork(first.labels);
      const unrelated = await createNetwork([]);
      const shared = await createNetwork(second.labels);
      const firstContainer = await createContainer(owned, first.labels);
      await dockerCommand(["network", "connect", unrelated, firstContainer]);
      const secondContainer = await createContainer(shared, second.labels);
      const peer = await createContainer(shared, []);
      first.release();
      second.release();
      const monitor = new LocalDockerResources();
      const listed = (await monitor.usage()).containers;
      assert.equal(
        listed.find((row) => row.id === firstContainer)?.owner,
        "unused",
      );
      assert.equal(
        listed.find((row) => row.id === secondContainer)?.owner,
        "unused",
      );
      assert.equal(
        listed.some((row) => row.id === peer),
        false,
      );
      assert.deepEqual(await monitor.clean([firstContainer, secondContainer]), {
        removed: 2,
        skipped: 0,
        failed: 0,
      });
      await assert.rejects(
        dockerCommand(["network", "inspect", owned]),
        /not found|No such network/i,
      );
      for (const id of [unrelated, shared])
        assert.equal(
          JSON.parse(await dockerCommand(["network", "inspect", id])).length,
          1,
        );
      assert.equal(
        (
          await dockerCommand([
            "inspect",
            "--format",
            "{{.State.Running}}",
            peer,
          ])
        ).trim(),
        "true",
      );
    } finally {
      first.release();
      second.release();
      for (const id of containers)
        await dockerCommand(["rm", "--force", id]).catch(() => {});
      for (const id of networks)
        await dockerCommand(["network", "rm", id]).catch(() => {});
      if (previous === undefined) delete process.env.STUNTHOG_DATA_DIR;
      else process.env.STUNTHOG_DATA_DIR = previous;
      await rm(root, { recursive: true, force: true });
    }
  },
);
