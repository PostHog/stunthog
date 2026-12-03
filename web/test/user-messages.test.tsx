import "./dom.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { LogPanel } from "../src/sessions/LogPanel.js";
import { buildTranscript } from "../src/sessions/transcript/transcript.js";
import type { Session } from "../src/types.js";

const { cleanup, fireEvent, render, screen, within } = await import(
  "@testing-library/react"
);

for (const { native, operator } of [
  { native: true, operator: true },
  { native: false, operator: true },
  { native: true, operator: false },
  { native: false, operator: false },
]) {
  test(`${native ? "native" : "Pi"} replies identify ${operator ? "the synthetic operator" : "the user"}`, () => {
    const prompt = "Build a page.";
    const userMessage = (text: string) =>
      native
        ? { type: "user", message: { role: "user", content: text } }
        : {
            type: "message_end",
            message: {
              role: "user",
              content: [{ type: "text", text }],
            },
          };
    const assistantMessage = (text: string) => ({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text }],
      },
    });
    const entries = buildTranscript(
      [
        ...(!native ? [userMessage(prompt)] : []),
        assistantMessage("Which color?"),
        userMessage("Use orange."),
        assistantMessage("The page uses orange."),
      ].map((event, index) => ({ id: index + 1, sequence: index + 1, event })),
    );
    const session = {
      id: "session",
      evalId: "evaluation",
      harness: native ? "codex" : "pi",
      model: "test",
      origin: "synthetic",
      snapshot: {
        persona: null,
        operator: operator
          ? {
              persona: { title: "Designer", description: "Use orange." },
              model: "test",
            }
          : null,
        mcps: [],
        evaluation: { prompt },
      },
    } as unknown as Session;
    try {
      render(
        <LogPanel
          session={session}
          active={false}
          phase="agent"
          entries={entries}
          error=""
        />,
      );
      const transcript = screen.getByRole("region", {
        name: "Session transcript",
      });
      assert.equal(
        within(transcript).getAllByText("You").length,
        operator ? 1 : 2,
      );
      fireEvent.click(screen.getByRole("button", { name: /^messages / }));
      const reply = within(transcript).getByText("Use orange.");
      const replyRow = reply.closest("article");
      assert(replyRow);
      assert(replyRow.classList.contains("transcript-user"));
      assert(
        within(replyRow).getByText(
          operator ? "You (synthetic operator)" : "You",
        ),
      );
      assert.equal(within(transcript).getAllByText("Use orange.").length, 1);
      assert.equal(
        screen.getByRole("button", { name: /^messages / }).textContent,
        `messages ${native ? 3 : 4}`,
      );
      assert.match(
        transcript.textContent ?? "",
        /Build a page\..*Which color\?.*You.*Use orange\..*The page uses orange\./s,
      );
    } finally {
      cleanup();
    }
  });
}

test("conversation messages stay visible after the tool-entry display limit", () => {
  const entries = buildTranscript(
    [
      ...Array.from({ length: 151 }, (_, index) => ({
        type: "tool_execution_start",
        toolCallId: String(index),
        toolName: "bash",
        args: { command: "ls" },
      })),
      {
        type: "user",
        message: { role: "user", content: "Keep the current layout." },
      },
      {
        type: "assistant",
        message: { role: "assistant", content: "I will keep it." },
      },
    ].map((event, index) => ({ id: index + 1, sequence: index + 1, event })),
  );
  try {
    render(
      <LogPanel
        session={
          {
            id: "session",
            harness: "codex",
            model: "test",
            snapshot: { evaluation: { prompt: "Build a page." }, mcps: [] },
          } as unknown as Session
        }
        active={false}
        phase="agent"
        entries={entries}
        error=""
      />,
    );
    screen.getByText("Keep the current layout.");
    screen.getByText("I will keep it.");
    screen.getByRole("button", { name: "Show 1 more entries" });
  } finally {
    cleanup();
  }
});
