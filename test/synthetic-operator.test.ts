import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CredentialStore } from "../src/credentials/provider.js";
import { HumanActions } from "../src/operators/application/human-actions.js";
import { SyntheticOperator } from "../src/operators/application/synthetic-operator.js";
import type { HumanAction } from "../src/operators/domain/human-action.js";
import type { HumanActionRepository } from "../src/operators/domain/human-action-repository.js";
import {
  operatorContext,
  operatorUsage,
} from "../src/operators/domain/operator.js";
import type { SingleCallLlm } from "../src/overrides/application/model-ports.js";
import type { ExecutionSnapshot } from "../src/sessions/domain/execution-snapshot.js";
import type { SessionRepository } from "../src/sessions/domain/session-repository.js";

const snapshot = {
  evaluation: {
    prompt: "Build a page.",
    mcpIds: [],
    criteria: [{ description: "PRIVATE_CRITERION" }],
  },
  operator: {
    persona: { title: "Designer", description: "Prefer orange." },
    model: "model",
  },
  mcps: [],
} as unknown as ExecutionSnapshot;
const usage = {
  input: 10,
  output: 2,
  total: 12,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd: 0.01,
};
const message = (sequence: number, text: string) => ({
  id: sequence,
  sequence,
  event: {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] },
  },
});

test("operator projection excludes reasoning, metadata, and original overridden output", () => {
  const rows = [
    message(1, "Which color?"),
    {
      id: 2,
      sequence: 2,
      event: {
        type: "assistant",
        secretMetadata: "INTERNAL",
        message: {
          content: [{ type: "thinking", thinking: "PRIVATE_THOUGHT" }],
        },
      },
    },
    {
      id: 3,
      sequence: 3,
      event: {
        callId: "call",
        route: "shell",
        target: { kind: "shell", command: "ls" },
        args: {},
        original: "ORIGINAL",
        delivered: "VISIBLE",
        ruleId: "rule",
      },
    },
  ];
  const result = JSON.stringify(operatorContext(rows, snapshot));
  assert.match(result, /VISIBLE/);
  assert.doesNotMatch(
    result,
    /PRIVATE_THOUGHT|INTERNAL|ORIGINAL|PRIVATE_CRITERION/,
  );
});

test("operator context respects byte limit and preserves latest visible activity", () => {
  const rows = Array.from({ length: 100 }, (_, i) =>
    message(i + 1, "🤔".repeat(10000)),
  );
  rows.push(message(101, "LATEST"));
  const result = operatorContext(rows, snapshot);
  assert.equal(result.contextOmitted, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result.entries)) <= 65536);
  assert.equal(result.entries.at(-1)?.text, "LATEST");
});

function fixture(
  response: (input: unknown) => unknown = () => ({
    action: "reply",
    reply: "Use orange.",
    summary: "The persona prefers orange.",
    evidence: [1],
  }),
  actions?: HumanActionRepository,
) {
  const events = new Map<string, unknown[]>();
  const inputs: unknown[] = [];
  const sessions = {
    trace: async (id: string) => [
      message(1, `${id} asks for a color. test-secret`),
    ],
    event: async (id: string, phase: string, event: unknown) => {
      assert.equal(phase, "operator");
      events.set(id, [...(events.get(id) ?? []), event]);
    },
  } as unknown as SessionRepository;
  const model = {
    complete: async (_model: string, _instructions: string, input: unknown) => {
      inputs.push(input);
      return { text: JSON.stringify(response(input)), usage };
    },
  } as unknown as SingleCallLlm;
  const keys = {
    read: async () => "test-secret",
  } as unknown as CredentialStore;
  return {
    service: new SyntheticOperator(
      sessions,
      model,
      keys,
      undefined,
      actions ? new HumanActions(actions, sessions, keys) : undefined,
    ),
    events,
    inputs,
  };
}

test("parallel operators see only their own session and redact keys", async () => {
  const { service, inputs, events } = fixture();
  const signal = new AbortController().signal;
  const replies = await Promise.all([
    service.forSession("session-one", snapshot)("", signal),
    service.forSession("session-two", snapshot)("", signal),
  ]);
  assert.deepEqual(replies, ["Use orange.", "Use orange."]);
  const one = JSON.stringify(inputs[0]);
  const two = JSON.stringify(inputs[1]);
  assert.match(one, /session-one/);
  assert.doesNotMatch(one, /session-two|test-secret|PRIVATE_CRITERION/);
  assert.match(two, /session-two/);
  assert.doesNotMatch(two, /session-one|test-secret|PRIVATE_CRITERION/);
  assert.equal(
    (events.get("session-one")?.[1] as { type: string }).type,
    "operator_decision",
  );
});

test("operator stops normally and validates references and reply shape", async () => {
  const signal = new AbortController().signal;
  const stopped = fixture(() => ({
    action: "stop",
    reply: null,
    summary: "The task is complete.",
    evidence: [1],
  }));
  assert.equal(
    await stopped.service.forSession("one", snapshot)("", signal),
    null,
  );
  const invalid = fixture(() => ({
    action: "reply",
    reply: "Yes",
    summary: "Choose.",
    evidence: [999],
  }));
  await assert.rejects(
    invalid.service.forSession("one", snapshot)("", signal),
    /unavailable activity/,
  );
  const shape = fixture(() => ({
    action: "stop",
    reply: "Yes",
    summary: "Choose.",
    evidence: [1],
  }));
  await assert.rejects(
    shape.service.forSession("one", snapshot)("", signal),
    /invalid reply/,
  );
});

test("reply limit and cancellation stop continuation with recorded failures", async () => {
  const { service, events } = fixture();
  const callback = service.forSession("one", snapshot);
  const controller = new AbortController();
  for (let i = 0; i < 5; i++) await callback("", controller.signal);
  await assert.rejects(callback("", controller.signal), /reply limit/);
  assert.equal(
    (events.get("one")?.at(-1) as { type: string }).type,
    "operator_error",
  );
  controller.abort();
  await assert.rejects(
    service.forSession("two", snapshot)("", controller.signal),
    /interrupted/,
  );
});

const humanAction = {
  title: "Approve the CLI login",
  instructions: "Open the link and approve the login.",
  url: "https://posthog.example/approve",
};
assert.ok(snapshot.operator);
const humanSnapshot: ExecutionSnapshot = {
  ...snapshot,
  operator: { ...snapshot.operator, allowHumanActions: true },
};

test("disabled human actions reject model requests before waiting", async () => {
  const { service, events } = fixture(() => ({
    action: "request_human",
    reply: null,
    humanAction,
    summary: "The login requires browser approval.",
    evidence: [1],
  }));
  await assert.rejects(
    service.forSession("one", snapshot)("", new AbortController().signal, {
      pauseTimeout: () => {
        assert.fail("Disabled human actions must not pause the session.");
      },
    }),
    /operator request failed/,
  );
  assert.deepEqual(
    events.get("one")?.map((event) => (event as { type: string }).type),
    ["operator_started", "operator_error"],
  );
  assert.deepEqual(operatorUsage(events.get("one") ?? []), usage);
});

test("enabled operators reject mismatched human action payloads", async () => {
  const invalid = [
    { action: "request_human", reply: null, humanAction: null },
    { action: "reply", reply: "Continue.", humanAction },
    { action: "stop", reply: null, humanAction },
  ];
  for (const decision of invalid) {
    const { service, events } = fixture(() => ({
      ...decision,
      summary: "The login requires browser approval.",
      evidence: [1],
    }));
    await assert.rejects(
      service.forSession("one", humanSnapshot)(
        "",
        new AbortController().signal,
      ),
      /invalid human action/,
    );
    assert.doesNotMatch(JSON.stringify(events.get("one")), /operator_decision/);
  }
});

test("cancelling a human wait cancels the pending action and resumes the timeout without a reply", async () => {
  let notifyWaiting: () => void = () => {};
  const waiting = new Promise<void>((resolve) => {
    notifyWaiting = resolve;
  });
  const action: HumanAction = {
    ...humanAction,
    id: "action-one",
    sessionId: "one",
    evalId: "evaluation-one",
    decisionId: "",
    status: "pending",
    response: null,
    createdAt: new Date().toISOString(),
    resolvedAt: null,
    model: "controlled",
    harness: "pi",
    intercepted: false,
  };
  let requests = 0;
  let cancellations = 0;
  const repository: HumanActionRepository = {
    request: async (sessionId, decisionId, request) => {
      requests++;
      assert.equal(sessionId, action.sessionId);
      assert.deepEqual(request, humanAction);
      action.decisionId = decisionId;
      return action;
    },
    find: async (id) => {
      assert.equal(id, action.id);
      notifyWaiting();
      return action;
    },
    pending: async () => (action.status === "pending" ? [action] : []),
    resolve: async () => {
      assert.fail("This human action must remain pending until cancellation.");
    },
    cancelPending: async (sessionId, reason) => {
      cancellations++;
      assert.equal(sessionId, action.sessionId);
      action.status = "cancelled";
      action.response = reason;
      action.resolvedAt = new Date().toISOString();
    },
    cancelInactive: async () => {},
  };
  let pauses = 0;
  let resumes = 0;
  const { service, inputs, events } = fixture(() => {
    assert.equal(pauses, 0, "The operator model call uses active time.");
    return {
      action: "request_human",
      reply: null,
      humanAction,
      summary: "The login requires browser approval.",
      evidence: [1],
    };
  }, repository);
  const controller = new AbortController();
  let replied = false;
  const continuation = service
    .forSession("one", humanSnapshot)("", controller.signal, {
      pauseTimeout: () => {
        pauses++;
        return () => {
          resumes++;
        };
      },
    })
    .then((reply) => {
      replied = true;
      return reply;
    });
  try {
    await Promise.race([
      waiting,
      continuation.then(() =>
        assert.fail("The operator replied before the human action finished."),
      ),
    ]);
    assert.equal(requests, 1);
    assert.equal(action.status, "pending");
    assert.equal(pauses, 1);
    assert.equal(resumes, 0);
    assert.equal(replied, false);
    controller.abort();
    await assert.rejects(continuation, /aborted/i);
    assert.equal(cancellations, 1);
    assert.equal(action.status, "cancelled");
    assert.equal(resumes, 1);
    assert.equal(replied, false);
    assert.equal(inputs.length, 1);
    assert.doesNotMatch(
      JSON.stringify(events.get("one")),
      /"action":"reply"|human_action_resolved/,
    );
    assert.match(
      JSON.stringify(events.get("one")),
      /human_action_wait_stopped/,
    );
    assert.deepEqual(operatorUsage(events.get("one") ?? []), usage);
  } finally {
    controller.abort();
    await continuation.catch(() => {});
  }
});

test("operator usage includes each call and preserves unknown usage", () => {
  assert.deepEqual(
    operatorUsage([
      { type: "operator_started" },
      { type: "operator_decision", usage },
      { type: "operator_error", usage },
    ]),
    { ...usage, input: 20, output: 4, total: 24, costUsd: 0.02 },
  );
  assert.equal(operatorUsage([{ type: "operator_decision" }]), undefined);
  assert.equal(
    operatorUsage([
      { type: "operator_decision", usage },
      { type: "operator_error" },
    ]),
    undefined,
  );
  assert.equal(
    operatorUsage([
      { type: "operator_decision", usage: { ...usage, costUsd: null } },
    ])?.costUsd,
    null,
  );
});
