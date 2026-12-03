import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CredentialStore } from "../src/credentials/provider.js";
import { Evaluation } from "../src/evaluations/domain/evaluation.js";
import { ModelSettings } from "../src/evaluations/domain/model-settings.js";
import type {
  HarnessRequest,
  HarnessRuntime,
} from "../src/harnesses/domain/execution.js";
import type { Harness } from "../src/harnesses/domain/harness.js";
import { connectMcpTools } from "../src/harnesses/infrastructure/pi/mcp-tools.js";
import { webTool } from "../src/harnesses/infrastructure/pi/web.js";
import { SessionWorker } from "../src/sessions/application/session-worker.js";
import type { ExecutionSnapshot } from "../src/sessions/domain/execution-snapshot.js";
import { Session } from "../src/sessions/domain/session.js";
import type { SessionRepository } from "../src/sessions/domain/session-repository.js";

const request: HarnessRequest = {
  label: "agent",
  directory: "/unused",
  workspace: "/unused",
  skills: [],
  prompt: "Use the CLI",
  model: "controlled",
  effort: "off",
  tools: [],
  timeout: 10,
  maxTurns: 2,
  signal: new AbortController().signal,
};
const runtime: HarnessRuntime = {
  kind: "docker",
  process: async (command) => command,
  shell: async () => ({ exitCode: 0 }),
  close: async () => {},
};

test("Pi web fetch uses the session runtime without changing the visible URL", async (context) => {
  context.mock.method(globalThis, "fetch", () => {
    throw new Error("Host network access is forbidden in this test.");
  });
  const url = "https://public.example/docs";
  let calls = 0;
  const sessionRuntime: HarnessRuntime = {
    ...runtime,
    async fetch(input, init) {
      assert.equal(this, sessionRuntime);
      assert.equal(input, url);
      init?.signal?.throwIfAborted();
      calls++;
      return new Response("Development documentation");
    },
  };
  const tool = webTool({ ...request, runtime: sessionRuntime });
  const result = await tool.execute(
    "web-1",
    { url },
    request.signal,
    undefined,
    {} as never,
  );
  assert.equal(calls, 1);
  assert.deepEqual(result.content, [
    { type: "text", text: `URL: ${url}\n\nDevelopment documentation` },
  ]);
  await assert.rejects(
    tool.execute("web-2", { url }, AbortSignal.abort(), undefined, {} as never),
    /abort/i,
  );
});

test("Pi remote MCP discovery and calls use the session runtime fetch", async (context) => {
  context.mock.method(globalThis, "fetch", () => {
    throw new Error("Host network access is forbidden in this test.");
  });
  const methods: string[] = [];
  const url = "https://public.example/mcp";
  const sessionRuntime: HarnessRuntime = {
    ...runtime,
    async fetch(input, init) {
      assert.equal(this, sessionRuntime);
      assert.equal(String(input), url);
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        "Bearer dev-token",
      );
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = JSON.parse(String(init.body));
      methods.push(method);
      if (method === "notifications/initialized")
        return new Response(null, { status: 202 });
      const result =
        method === "initialize"
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "dev", version: "1" },
            }
          : method === "tools/list"
            ? { tools: [{ name: "read_doc", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: "Development MCP response" }] };
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  };
  const connection = await connectMcpTools({
    ...request,
    runtime: sessionRuntime,
    mcps: [
      {
        title: "Docs",
        url,
        command: "",
        arguments: [],
        accessToken: "dev-token",
      },
    ],
  });
  try {
    const tool = connection.tools[0];
    assert(tool);
    const result = await tool.execute(
      "mcp-1",
      {},
      request.signal,
      undefined,
      {} as never,
    );
    assert.match(JSON.stringify(result.content), /Development MCP response/);
    assert.deepEqual(methods, [
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/call",
    ]);
  } finally {
    await connection.close();
  }
});

test("intercepted MCP origins do not refresh or receive production login credentials", async () => {
  const model = ModelSettings.create({
    harness: "codex",
    model: "controlled",
  }).value;
  const evaluation = Evaluation.create({
    title: "Dev network",
    prompt: "Read docs",
    criteria: [{ id: crypto.randomUUID(), description: "Reads docs" }],
    environmentId: null,
    personaId: null,
    skillIds: [],
    mcpIds: [],
    judgeSkillIds: [],
    judgeMcpIds: [],
    judgeMcpTools: {},
    models: [model],
    judge: model,
  }).snapshot();
  const mapped = {
    title: "Mapped",
    command: "",
    arguments: [],
    url: "https://PUBLIC.EXAMPLE.:443/mcp",
  };
  const other = { ...mapped, title: "Other", url: "https://other.example/mcp" };
  const snapshot: ExecutionSnapshot = {
    evaluation,
    environment: {
      title: "Dev",
      workspacePath: null,
      repositoryUrl: null,
      executionMode: "docker",
      dockerfilePath: null,
      dockerfileContent: null,
      networkInterceptions: [
        {
          sourceOrigin: "https://public.example",
          targetOrigin: "http://dev.example",
        },
      ],
    },
    persona: null,
    skills: [],
    mcps: [mapped, other],
    judgeMcps: [{ ...mapped, allowedTools: ["read_doc"] }],
  };
  const authorized: string[] = [];
  const harness: Harness = {
    id: "codex",
    title: "Controlled",
    provider: "openai",
    binary: null,
    supportsMcp: true,
    judgeSupportsMcp: true,
    models: async () => [],
    async run(input) {
      if (input.label !== "judge") {
        assert.equal(input.mcps?.[0]?.accessToken, undefined);
        assert.equal(input.mcps?.[1]?.accessToken, "saved-token");
      } else {
        assert.equal(input.mcps?.[0]?.accessToken, "saved-token");
      }
      return {
        label: input.label,
        status: "completed",
        durationMs: 1,
        text:
          input.label !== "judge"
            ? "Read the docs."
            : JSON.stringify({
                summary: "Done",
                decisions: evaluation.criteria.map((criterion) => ({
                  criterionId: criterion.id,
                  passed: true,
                  feedback: "Read docs.",
                })),
              }),
      };
    },
  };
  const worker = new SessionWorker(
    {
      save: async () => {},
      events: async () => [],
      modifiedResponses: async () => [],
    } as unknown as SessionRepository,
    {
      prepare: async () => {},
      restore: async () => {},
      capture: async () => {},
    },
    { get: () => harness, catalog: async () => [] },
    { read: async () => "controlled-key" } as unknown as CredentialStore,
    { create: async () => runtime },
    undefined,
    {
      accessToken: async (url) => {
        authorized.push(url);
        return "saved-token";
      },
    },
  );
  const session = new Session(evaluation, model);
  await worker.execute(session, snapshot, request.signal);
  assert.equal(
    session.status,
    "completed",
    session.snapshot().error ?? undefined,
  );
  assert.deepEqual(authorized, [other.url, mapped.url]);
});
