import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { executionTimeout } from "../src/harnesses/infrastructure/execution-timeout.js";
import { executeSession } from "../src/harnesses/infrastructure/pi/execute.js";

test("human waits preserve the remaining active-time budget", async () => {
  const timeout = executionTimeout(0.3, new AbortController().signal);
  try {
    await delay(100);
    const resume = timeout.control.pauseTimeout();
    await delay(450);
    assert.equal(timeout.signal.aborted, false);
    resume();
    resume();
    await delay(240);
    assert.equal(timeout.signal.aborted, true);
    assert.equal(timeout.signal.reason.name, "TimeoutError");
  } finally {
    timeout.dispose();
  }
});

test("cancellation interrupts a paused timeout immediately", () => {
  const cancellation = new AbortController();
  const timeout = executionTimeout(10, cancellation.signal);
  try {
    const resume = timeout.control.pauseTimeout();
    cancellation.abort(new Error("Cancelled by the user."));
    assert.equal(timeout.signal.aborted, true);
    assert.equal(timeout.signal.reason, cancellation.signal.reason);
    resume();
    assert.throws(
      () => timeout.control.pauseTimeout(),
      /Cancelled by the user/,
    );
  } finally {
    timeout.dispose();
  }
});

for (const cancelled of [false, true]) {
  test(`Pi ${cancelled ? "cancels" : "continues"} a conversation while its human wait suspends the timeout`, async () => {
    const cancellation = new AbortController();
    const prompts: string[] = [];
    let aborted = false;
    const session = {
      messages: [],
      subscribe: () => () => {},
      prompt: async (prompt: string) => {
        prompts.push(prompt);
      },
      getLastAssistantText: () => "Which color?",
      abort: async () => {
        aborted = true;
      },
    } as unknown as Parameters<typeof executeSession>[0];
    let callbacks = 0;
    const result = executeSession(session, {
      label: "human-wait",
      directory: "/unused",
      workspace: "/unused",
      skills: [],
      prompt: "Choose a color.",
      model: "test",
      effort: "low",
      tools: [],
      maxTurns: 3,
      timeout: 0.1,
      signal: cancellation.signal,
      onAssistantTurn: async (_text, signal, control) => {
        if (callbacks++) return null;
        assert(control);
        const resume = control.pauseTimeout();
        try {
          await delay(150);
          assert.equal(signal.aborted, false);
          if (cancelled) cancellation.abort();
          return "Blue.";
        } finally {
          resume();
        }
      },
    });
    if (cancelled) {
      await assert.rejects(result, /interrupted/);
      assert.equal(aborted, true);
      assert.deepEqual(prompts, ["Choose a color."]);
    } else {
      assert.equal(await result, "Which color?");
      assert.deepEqual(prompts, ["Choose a color.", "Blue."]);
      assert.equal(aborted, false);
    }
  });
}
