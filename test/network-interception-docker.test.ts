import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessRuntime } from "../src/harnesses/domain/execution.js";
import {
  type NetworkInterceptionEvent,
  summarizeNetworkInterceptions,
} from "../src/sessions/domain/network-interception.js";
import { DefaultWorkspaceRuntimeFactory } from "../src/sessions/infrastructure/workspace-runtime-factory.js";

test(
  "Docker intercepts original HTTP and HTTPS URLs and records real request counts",
  {
    skip: !process.env.STUNTHOG_DOCKER_TEST,
    timeout: 300000,
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "stunthog-network-test-"));
    const workspace = join(root, "workspace");
    const events: NetworkInterceptionEvent[] = [];
    const received: {
      host: string | null;
      path: string;
      body: string;
      proxyAuthorization: string | null;
    }[] = [];
    const server = Bun.serve({
      hostname: "0.0.0.0",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        received.push({
          host: request.headers.get("host"),
          path: url.pathname + url.search,
          body: await request.text(),
          proxyAuthorization: request.headers.get("proxy-authorization"),
        });
        return Response.json({ intercepted: true, path: url.pathname });
      },
    });
    let runtime: HarnessRuntime | undefined;
    try {
      await mkdir(workspace);
      runtime = await new DefaultWorkspaceRuntimeFactory().create(
        {
          title: "Interception test",
          workspacePath: null,
          repositoryUrl: null,
          executionMode: "docker",
          dockerfilePath: null,
          dockerfileContent: "FROM node:22-bookworm-slim\n",
          networkInterceptions: [
            {
              sourceOrigin: "https://service.stunthog.test",
              targetOrigin: `http://localhost:${server.port}`,
            },
            {
              sourceOrigin: "http://service.stunthog.test",
              targetOrigin: `http://localhost:${server.port}`,
            },
          ],
        },
        root,
        workspace,
        AbortSignal.timeout(240000),
        "pi",
        undefined,
        async (event) => {
          events.push(event);
        },
      );
      let output = "";
      const result = await runtime.shell(
        `node --input-type=module -e 'for (const url of ["https://service.stunthog.test/api/?token=fixture-secret", "https://service.stunthog.test/api/?token=fixture-secret", "http://service.stunthog.test/health"]) { const response = await fetch(url, {method: "POST", body: "fixture-body"}); console.log(response.status, await response.text()); }'`,
        workspace,
        {
          timeout: 20,
          onData: (data) => {
            output += data.toString();
          },
        },
      );
      assert.equal(result.exitCode, 0, output);
      assert.equal((output.match(/intercepted/g) ?? []).length, 3, output);
      assert.equal(received.length, 3);
      assert.equal(received[0]?.host, "service.stunthog.test");
      assert.equal(received[0]?.path, "/api/?token=fixture-secret");
      assert.equal(received[0]?.body, "fixture-body");
      const command = await runtime.process(
        {
          binary: "node",
          args: [
            "--input-type=module",
            "-e",
            'const response = await fetch("https://service.stunthog.test./native"); console.log(await response.text());',
          ],
          env: {},
        },
        workspace,
      );
      const child = Bun.spawn([command.binary, ...command.args], {
        env: command.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const nativeOutput = await new Response(child.stdout).text();
      const nativeError = await new Response(child.stderr).text();
      assert.equal(await child.exited, 0, nativeError);
      assert.match(nativeOutput, /intercepted/);
      assert(runtime.fetch);
      const previousNoProxy = process.env.NO_PROXY;
      try {
        process.env.NO_PROXY = "*";
        assert.equal(
          (await runtime.fetch("https://service.stunthog.test/host-fetch"))
            .status,
          200,
        );
      } finally {
        if (previousNoProxy === undefined) delete process.env.NO_PROXY;
        else process.env.NO_PROXY = previousNoProxy;
      }
      assert(received.every((request) => request.proxyAuthorization === null));
      server.stop(true);
      assert.equal(
        (await runtime.fetch("https://service.stunthog.test/offline")).status,
        502,
      );
      await runtime.close();
      runtime = undefined;
      const counts = summarizeNetworkInterceptions(events);
      assert.equal(
        counts.find((row) => row.sourceUrl.endsWith("/api/"))?.count,
        2,
      );
      assert.equal(
        counts.find((row) => row.sourceUrl.endsWith("/host-fetch"))?.count,
        1,
      );
      assert.equal(
        counts.find((row) => row.sourceUrl.endsWith("/native"))?.count,
        1,
      );
      assert.equal(
        counts.find((row) => row.sourceUrl.endsWith("/offline"))?.failedCount,
        1,
      );
      assert.doesNotMatch(
        JSON.stringify(events),
        /fixture-secret|fixture-body|token=/,
      );
    } finally {
      await runtime?.close();
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
);
