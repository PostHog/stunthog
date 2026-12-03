import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ModelSettings } from "../src/evaluations/domain/model-settings.js";
import type { ProcessCommand } from "../src/harnesses/domain/execution.js";
import type { HarnessInput } from "../src/harnesses/domain/harness.js";
import { ExternalHarness } from "../src/harnesses/infrastructure/external-harness.js";
import { executeSession } from "../src/harnesses/infrastructure/pi/execute.js";

function input(root: string): HarnessInput {
  return {
    label: "conversation",
    directory: root,
    workspace: root,
    skills: [],
    prompt: "Choose a color.",
    model: "test",
    effort: "low",
    tools: [],
    timeout: 5,
    maxTurns: 3,
    signal: new AbortController().signal,
    settings: ModelSettings.create({ model: "test" }).value,
    onRawEvent: async () => {},
  };
}

const script = `
const prompt = await Bun.stdin.text();
const harness = process.env.FIXTURE_HARNESS;
const step = Number(process.env.FIXTURE_STEP);
const id = step === 1 && process.env.FIXTURE_WRONG_ID ? 'wrong-id' : 'test-session';
if (step === 0) await Bun.write('conversation.txt', prompt);
else if (await Bun.file('conversation.txt').text() !== 'Choose a color.' || prompt !== 'Blue.') process.exit(1);
const emit = (event) => console.log(JSON.stringify(event));
const text = step === 0 ? 'Which color?' : 'Used blue.';
if (harness === 'codex') {
  emit({type:'thread.started',thread_id:id});
  emit({type:'turn.started'});
  emit({type:'item.completed',item:{id:'answer-'+step,type:'agent_message',text}});
  emit({type:'turn.completed',usage:{input_tokens:5*(step+1),output_tokens:2*(step+1),cached_input_tokens:step+1}});
} else if (harness === 'claude') {
  emit({type:'system',subtype:'init',session_id:id});
  if (step) emit({type:'user',message:{role:'user',content:prompt}});
  emit({type:'assistant',message:{role:'assistant',content:[{type:'text',text}]}});
  emit({type:'result',session_id:id,result:text,usage:{input_tokens:5,output_tokens:2},total_cost_usd:0.1*(step+1)});
} else {
  emit({type:'step_start',sessionID:id});
  emit({type:'text',sessionID:id,part:{id:'answer-'+step,text}});
  emit({type:'step_finish',sessionID:id,part:{tokens:{input:5,output:2},cost:0.1}});
}
`;

for (const harness of ["codex", "claude", "opencode"] as const) {
  for (const kind of ["local", "docker"] as const) {
    test(`${harness} continues one conversation through the ${kind} runtime`, async () => {
      const root = await mkdtemp(join(tmpdir(), "stunthog-conversation-"));
      try {
        const executable = join(root, "native.ts");
        await writeFile(executable, script);
        const commands: ProcessCommand[] = [];
        const events: unknown[] = [];
        let callbacks = 0;
        const result = await new ExternalHarness(
          harness,
          harness,
          "openrouter",
        ).run({
          ...input(root),
          onRawEvent: async (event) => {
            events.push(event);
          },
          onAssistantTurn: async (text, signal) => {
            assert.equal(signal.aborted, false);
            assert.ok(events.length);
            assert.equal(text, callbacks === 0 ? "Which color?" : "Used blue.");
            return callbacks++ === 0 ? "Blue." : null;
          },
          runtime: {
            kind,
            filePath: (path) => `/container${path}`,
            process: async (command) => {
              const step = commands.length;
              commands.push(command);
              return {
                binary: process.execPath,
                args: [executable],
                env: {
                  ...process.env,
                  FIXTURE_HARNESS: harness,
                  FIXTURE_STEP: String(step),
                },
              };
            },
            shell: async () => ({ exitCode: 0 }),
            close: async () => {},
          },
        });
        assert.equal(result.status, "completed", result.error);
        assert.equal(result.text, "Used blue.");
        assert.equal(result.usage?.input, 10);
        assert.equal(result.usage?.total, 14);
        assert.equal(result.usage?.costUsd, harness === "codex" ? null : 0.2);
        assert.equal(callbacks, 2);
        assert.equal(commands.length, 2);
        const first = commands[0];
        const resumed = commands[1];
        assert.ok(first && resumed);
        assert.ok(resumed.args.includes("test-session"));
        if (harness === "codex") {
          assert.equal(resumed.args[1], "resume");
          assert.ok(!first.args.includes("--ephemeral"));
          assert.equal(
            first.env.CODEX_HOME,
            `/container${join(root, "codex-state")}`,
          );
          assert.equal(resumed.env.CODEX_HOME, first.env.CODEX_HOME);
        } else if (harness === "claude") {
          assert.ok(resumed.args.includes("--resume"));
          assert.equal(
            first.env.CLAUDE_CONFIG_DIR,
            `/container${join(root, "claude-state")}`,
          );
        } else {
          assert.ok(resumed.args.includes("--session"));
          assert.equal(
            first.env.XDG_DATA_HOME,
            `/container${join(root, "opencode-state")}`,
          );
        }
        assert.equal(
          events.filter((event) => (event as { type: string }).type === "user")
            .length,
          1,
        );
        assert.equal(
          await readFile(join(root, "conversation.txt"), "utf8"),
          "Choose a color.",
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  test(`${harness} preserves its conversation while a human wait suspends the timeout`, async () => {
    const root = await mkdtemp(join(tmpdir(), "stunthog-human-wait-"));
    try {
      const executable = join(root, "native.ts");
      await writeFile(executable, script);
      let runs = 0;
      let callbacks = 0;
      const result = await new ExternalHarness(
        harness,
        harness,
        "openrouter",
      ).run({
        ...input(root),
        timeout: 0.5,
        onAssistantTurn: async (_text, signal, control) => {
          if (callbacks++) return null;
          assert(control);
          const resume = control.pauseTimeout();
          try {
            await delay(650);
            assert.equal(signal.aborted, false);
          } finally {
            resume();
          }
          return "Blue.";
        },
        runtime: {
          kind: "local",
          process: async () => ({
            binary: process.execPath,
            args: [executable],
            env: {
              ...process.env,
              FIXTURE_HARNESS: harness,
              FIXTURE_STEP: String(runs++),
            },
          }),
          shell: async () => ({ exitCode: 0 }),
          close: async () => {},
        },
      });
      assert.equal(result.status, "completed", result.error);
      assert.equal(result.text, "Used blue.");
      assert.equal(runs, 2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("a mismatched native conversation fails before the next operator call", async () => {
  const root = await mkdtemp(join(tmpdir(), "stunthog-conversation-"));
  try {
    const executable = join(root, "native.ts");
    await writeFile(executable, script);
    let runs = 0;
    let callbacks = 0;
    const result = await new ExternalHarness("codex", "Codex", "openai").run({
      ...input(root),
      onAssistantTurn: async () => {
        callbacks++;
        return "Blue.";
      },
      runtime: {
        kind: "local",
        process: async () => ({
          binary: process.execPath,
          args: [executable],
          env: {
            ...process.env,
            FIXTURE_HARNESS: "codex",
            FIXTURE_STEP: String(runs++),
            FIXTURE_WRONG_ID: "1",
          },
        }),
        shell: async () => ({ exitCode: 0 }),
        close: async () => {},
      },
    });
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /different conversation/);
    assert.equal(callbacks, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi retains the live conversation and counts turns across user replies", async () => {
  for (const maxTurns of [1, 3]) {
    const prompts: string[] = [];
    const messages: unknown[] = [];
    let listener: (event: unknown) => void = () => {};
    let callbacks = 0;
    const session = {
      messages,
      subscribe: (callback: typeof listener) => {
        listener = callback;
        return () => {};
      },
      abort: async () => {},
      prompt: async (prompt: string) => {
        prompts.push(prompt);
        const message = {
          role: "assistant",
          stopReason: "stop",
          content: [
            {
              type: "text",
              text: prompts.length === 1 ? "Which color?" : "Used blue.",
            },
          ],
        };
        messages.push(message);
        listener({ type: "message_end", message });
        listener({ type: "turn_end", message });
      },
      getLastAssistantText: () =>
        prompts.length === 1 ? "Which color?" : "Used blue.",
    } as unknown as Parameters<typeof executeSession>[0];
    const execution = executeSession(session, {
      ...input("/unused"),
      maxTurns,
      onAssistantTurn: async () => (callbacks++ === 0 ? "Blue." : null),
    });
    if (maxTurns === 1) {
      await assert.rejects(execution, /turn limit/);
      assert.deepEqual(prompts, ["Choose a color."]);
    } else {
      assert.equal(await execution, "Used blue.");
      assert.deepEqual(prompts, ["Choose a color.", "Blue."]);
    }
  }
});

test("the native turn budget applies across resumed commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "stunthog-conversation-"));
  try {
    const executable = join(root, "native.ts");
    await writeFile(executable, script);
    let runs = 0;
    const result = await new ExternalHarness("codex", "Codex", "openai").run({
      ...input(root),
      maxTurns: 1,
      onAssistantTurn: async () => "Blue.",
      runtime: {
        kind: "local",
        process: async () => ({
          binary: process.execPath,
          args: [executable],
          env: {
            ...process.env,
            FIXTURE_HARNESS: "codex",
            FIXTURE_STEP: String(runs++),
          },
        }),
        shell: async () => ({ exitCode: 0 }),
        close: async () => {},
      },
    });
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /turn limit/);
    assert.equal(runs, 1);
    assert.equal(result.usage?.input, 5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the conversation deadline also cancels a pending operator call", async () => {
  const root = await mkdtemp(join(tmpdir(), "stunthog-conversation-"));
  try {
    const executable = join(root, "native.ts");
    await writeFile(executable, script);
    let observedSignal: AbortSignal | undefined;
    const result = await new ExternalHarness("codex", "Codex", "openai").run({
      ...input(root),
      timeout: 0.2,
      onAssistantTurn: async (_text, signal) => {
        observedSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
      runtime: {
        kind: "local",
        process: async () => ({
          binary: process.execPath,
          args: [executable],
          env: { ...process.env, FIXTURE_HARNESS: "codex", FIXTURE_STEP: "0" },
        }),
        shell: async () => ({ exitCode: 0 }),
        close: async () => {},
      },
    });
    assert.equal(result.status, "failed");
    assert.equal(observedSignal?.aborted, true);
    assert.equal(result.text, "Which color?");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OpenCode text-only output enforces the conversation turn limit", async () => {
  const root = await mkdtemp(join(tmpdir(), "stunthog-conversation-"));
  try {
    let runs = 0;
    const result = await new ExternalHarness(
      "opencode",
      "OpenCode",
      "openrouter",
    ).run({
      ...input(root),
      maxTurns: 1,
      onAssistantTurn: async () => "Blue.",
      runtime: {
        kind: "local",
        process: async () => {
          runs++;
          return {
            binary: process.execPath,
            args: [
              "-e",
              'console.log(JSON.stringify({type:"text",sessionID:"session-id",part:{messageID:"message-id",text:"Which color?"}}))',
            ],
            env: process.env,
          };
        },
        shell: async () => ({ exitCode: 0 }),
        close: async () => {},
      },
    });
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /turn limit/);
    assert.equal(runs, 1);
    assert.equal(result.usage, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
