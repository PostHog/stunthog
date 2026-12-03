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
import { dockerCommand } from "../src/sessions/infrastructure/docker-command.js";
import { DefaultWorkspaceRuntimeFactory } from "../src/sessions/infrastructure/workspace-runtime-factory.js";

async function run(runtime: HarnessRuntime, workspace: string, source: string) {
  const command = await runtime.process(
    { binary: "node", args: ["--input-type=module", "-e", source], env: {} },
    workspace,
  );
  const child = Bun.spawn([command.binary, ...command.args], {
    env: command.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [output, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  assert.equal(code, 0, error || output);
  return output.trim();
}

test(
  "Docker keeps concurrent interception routes separate and blocks calls after gateway failure",
  { skip: !process.env.STUNTHOG_DOCKER_TEST, timeout: 300000 },
  async () => {
    const fixtures = await Promise.all(
      ["first", "second"].map(async (name) => {
        const root = await mkdtemp(join(tmpdir(), "stunthog-isolation-test-"));
        const workspace = join(root, "workspace");
        await mkdir(workspace);
        const received: string[] = [];
        const server = Bun.serve({
          hostname: "0.0.0.0",
          port: 0,
          fetch(request) {
            received.push(new URL(request.url).pathname);
            return new Response(name);
          },
        });
        return {
          name,
          root,
          workspace,
          received,
          server,
          events: [] as NetworkInterceptionEvent[],
          runtime: undefined as HarnessRuntime | undefined,
        };
      }),
    );
    try {
      const starts = await Promise.allSettled(
        fixtures.map(async (fixture) => {
          fixture.runtime = await new DefaultWorkspaceRuntimeFactory().create(
            {
              title: "Isolation test",
              workspacePath: null,
              repositoryUrl: null,
              executionMode: "docker",
              dockerfilePath: null,
              dockerfileContent: "FROM node:22-bookworm-slim\n",
              networkInterceptions: [
                {
                  sourceOrigin: "https://shared.stunthog.test",
                  targetOrigin: `http://localhost:${fixture.server.port}`,
                },
              ],
            },
            fixture.root,
            fixture.workspace,
            AbortSignal.timeout(240000),
            "pi",
            undefined,
            async (event) => {
              fixture.events.push(event);
            },
          );
        }),
      );
      for (const result of starts)
        if (result.status === "rejected") throw result.reason;

      await Promise.all(
        fixtures.map(async (fixture, index) => {
          assert(fixture.runtime);
          const output = await run(
            fixture.runtime,
            fixture.workspace,
            `for (let i = 0; i < ${index + 1}; i++) console.log(await (await fetch("https://shared.stunthog.test/same-path")).text());`,
          );
          assert.deepEqual(
            output.split("\n"),
            Array(index + 1).fill(fixture.name),
          );
        }),
      );

      const gateways = await Promise.all(
        fixtures.map(async (fixture) => {
          assert(fixture.runtime);
          const command = await fixture.runtime.process(
            { binary: "true", args: [], env: {} },
            fixture.workspace,
          );
          const container = command.args.at(-2);
          assert(container);
          const mode = (
            await dockerCommand([
              "inspect",
              "--format",
              "{{.HostConfig.NetworkMode}}",
              container,
            ])
          ).trim();
          assert.match(mode, /^container:[a-f0-9]+$/);
          return mode.slice("container:".length);
        }),
      );
      const [firstGateway, secondGateway] = gateways;
      assert(firstGateway && secondGateway);
      assert.notEqual(firstGateway, secondGateway);
      const secondAddress = (
        await dockerCommand([
          "inspect",
          "--format",
          "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
          secondGateway,
        ])
      ).trim();
      assert.match(secondAddress, /^(\d{1,3}\.){3}\d{1,3}$/);
      const first = fixtures[0];
      assert(first?.runtime);
      const crossProxy = await run(
        first.runtime,
        first.workspace,
        String.raw`import net from "node:net";
async function request(message) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: ${JSON.stringify(secondAddress)}, port: 18081 });
    let received = "";
    socket.setTimeout(2000);
    socket.on("connect", () => socket.write(message));
    socket.on("data", (data) => {
      received += data.toString();
      if (received.includes("\r\n")) { socket.destroy(); resolve(received.split("\r\n")[0]); }
    });
    socket.on("error", reject);
    socket.on("timeout", () => { socket.destroy(); reject(new Error("The proxy did not answer.")); });
  });
}
console.log(await request("GET https://shared.stunthog.test/cross-session HTTP/1.1\r\nHost: shared.stunthog.test\r\nConnection: close\r\n\r\n"));
console.log(await request("CONNECT shared.stunthog.test:443 HTTP/1.1\r\nHost: shared.stunthog.test:443\r\n\r\n"));`,
      );

      await dockerCommand(["stop", "--time", "1", firstGateway]);
      assert.equal(
        await run(
          first.runtime,
          first.workspace,
          `try {
  await fetch("https://shared.stunthog.test/after-gateway-stop", { signal: AbortSignal.timeout(2000) });
  console.error("The request bypassed the stopped gateway."); process.exitCode = 1;
} catch { console.log("blocked"); }`,
        ),
        "blocked",
      );
      for (const [index, fixture] of fixtures.entries()) {
        await fixture.runtime?.close();
        fixture.runtime = undefined;
        assert.deepEqual(fixture.received, Array(index + 1).fill("/same-path"));
        assert.deepEqual(summarizeNetworkInterceptions(fixture.events), [
          {
            sourceUrl: "https://shared.stunthog.test/same-path",
            targetUrl: `http://localhost:${fixture.server.port}/same-path`,
            count: index + 1,
            failedCount: 0,
            lastStatus: 200,
          },
        ]);
      }
      assert.equal(
        crossProxy.split("\n").filter((line) => /^HTTP\/1\.1 407 /.test(line))
          .length,
        2,
        crossProxy,
      );
    } finally {
      await Promise.all(
        fixtures.map(async (fixture) => {
          try {
            await fixture.runtime?.close();
          } finally {
            fixture.server.stop(true);
            await rm(fixture.root, { recursive: true, force: true });
          }
        }),
      );
    }
  },
);
