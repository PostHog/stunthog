import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { printTrace } from "../src/harnesses/infrastructure/pi/trace.js";

test("console traces show one-line tool details and omit results", () => {
  let output = "";

  const write = process.stderr.write;

  process.stderr.write = ((value: string) => {
    output += value;

    return true;
  }) as typeof process.stderr.write;

  try {
    printTrace("agent-001", {
      type: "tool_execution_start",
      toolCallId: "1",
      toolName: "bash",
      args: { command: "npm run build\ncat private-file" },
    } as AgentSessionEvent);

    printTrace("agent-001", {
      type: "tool_execution_end",
      toolCallId: "1",
      toolName: "bash",
      result: { output: "private result" },
      isError: false,
      durationMs: 1100,
    } as AgentSessionEvent);
  } finally {
    process.stderr.write = write;
  }

  assert.match(output, /… bash npm run build cat private-file/);

  assert.match(output, /✓ bash \(1\.1s\)/);

  assert.doesNotMatch(output, /private result/);
});

test("Pi and native console logs show complete user replies with the session label", async () => {
  const { printNativeTrace } = await import(
    "../src/harnesses/infrastructure/native-trace.js"
  );
  let output = "";
  const write = process.stderr.write;
  process.stderr.write = ((value: string) => {
    output += value;
    return true;
  }) as typeof process.stderr.write;
  const reply = `Use orange.\n${"Keep the existing layout. ".repeat(8)}`;
  try {
    printNativeTrace("native model 1/10", {
      type: "user",
      message: { role: "user", content: reply },
    });
    printTrace("pi model 1/10", {
      type: "message_end",
      message: {
        role: "user",
        content: [{ type: "text", text: reply }],
        timestamp: 0,
      },
    } as AgentSessionEvent);
    printNativeTrace("native model 1/10", {
      type: "user",
      message: {
        content: [{ type: "tool_result", content: "private result" }],
      },
    });
  } finally {
    process.stderr.write = write;
  }
  for (const label of ["native model 1/10", "pi model 1/10"])
    for (const line of reply.split("\n"))
      assert.ok(output.includes(`[${label}] You > ${line}`));
  assert.doesNotMatch(output, /private result/);
});

test("Pi redacts credentials before printing user replies", async () => {
  const { monitorSession } = await import(
    "../src/harnesses/infrastructure/pi/limits.js"
  );
  let listener: (event: AgentSessionEvent) => void = () => {};
  const monitor = monitorSession(
    {
      subscribe(callback) {
        listener = callback;
        return () => {};
      },
      abort: async () => {},
    },
    {
      label: "session",
      model: "model",
      maxTurns: 3,
      timeout: 10,
      signal: new AbortController().signal,
      apiKey: "private-api-key",
    } as import("../src/harnesses/domain/execution.js").HarnessRequest,
  );
  let output = "";
  const write = process.stderr.write;
  process.stderr.write = ((value: string) => {
    output += value;
    return true;
  }) as typeof process.stderr.write;
  try {
    listener({
      type: "message_end",
      message: { role: "user", content: "Use private-api-key.", timestamp: 0 },
    } as AgentSessionEvent);
  } finally {
    process.stderr.write = write;
    monitor.dispose();
  }
  assert.match(output, /You > Use/);
  assert.doesNotMatch(output, /private-api-key/);
});
