import "./dom.js";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { useState } from "react";
import { EvalOperator } from "../src/evals/EvalOperator.js";
import { OperatorPanel } from "../src/sessions/OperatorPanel.js";
import { SessionMetadata } from "../src/sessions/SessionMetadata.js";
import { UsageSummary } from "../src/sessions/UsageSummary.js";
import type { EvalDraft, EventRow, Session } from "../src/types.js";

const { cleanup, fireEvent, render, screen } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function Editor() {
  const [value, setValue] = useState({
    operatorModel: null,
    personaId: null,
    operatorAllowHumanActions: false,
  } as EvalDraft);
  return (
    <form
      onSubmit={() =>
        assert.fail("Operator dialog must not submit the evaluation")
      }
    >
      <EvalOperator
        value={value}
        onChange={setValue}
        resources={{
          environments: [],
          skills: [],
          mcps: [],
          personas: [{ id: "operator-persona", title: "Project owner" }],
        }}
        refreshResources={() => {}}
      />
      <output data-testid="draft">{JSON.stringify(value)}</output>
    </form>
  );
}

test("operator selection applies complete settings, cancels edits, and resets removed settings", async () => {
  globalThis.fetch = (async () =>
    Response.json([{ id: "model-a", name: "Model A" }])) as typeof fetch;
  render(<Editor />);
  fireEvent.click(screen.getByRole("button", { name: "Add operator" }));
  assert.equal(
    screen
      .getByRole("checkbox", { name: "Allow human actions" })
      .getAttribute("aria-checked"),
    "false",
  );
  assert.equal(
    screen
      .getByRole("button", { name: "Apply operator" })
      .getAttribute("aria-disabled"),
    "true",
  );
  fireEvent.change(screen.getByLabelText("Search personas"), {
    target: { value: "owner" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Project owner" }));
  fireEvent.click(await screen.findByRole("button", { name: /Model A/ }));
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Allow human actions" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Apply operator" }));
  const draft = () =>
    JSON.parse(screen.getByTestId("draft").textContent ?? "{}");
  assert.equal(draft().personaId, "operator-persona");
  assert.equal(draft().operatorModel, "model-a");
  assert.equal(draft().operatorAllowHumanActions, true);
  screen.getByText("Human actions allowed");
  fireEvent.click(screen.getByRole("button", { name: "Edit operator" }));
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Allow human actions" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  assert.equal(draft().operatorModel, "model-a");
  assert.equal(draft().operatorAllowHumanActions, true);
  fireEvent.click(screen.getByRole("button", { name: "Remove operator" }));
  assert.equal(draft().operatorModel, null);
  assert.equal(draft().personaId, null);
  assert.equal(draft().operatorAllowHumanActions, false);
});

function session(): Session {
  return {
    id: "session",
    status: "completed",
    origin: "synthetic",
    harness: "pi",
    model: "model-a",
    createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    snapshot: {
      operator: {
        persona: {
          title: "Project owner",
          description: "Prefers small changes.",
        },
        model: "model-a",
      },
      evaluation: { judge: { harness: "pi", model: "model-a" } },
    },
    agentResult: {
      usage: {
        input: 10,
        output: 10,
        total: 20,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0.1,
      },
    },
    judgeResult: {
      usage: {
        input: 10,
        output: 10,
        total: 20,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0.1,
      },
    },
    operatorUsage: {
      input: 5,
      output: 5,
      total: 10,
      cacheRead: 0,
      cacheWrite: 0,
      costUsd: 0.05,
    },
  } as Session;
}

test("operator review renders decisions, errors, and exact trace references", () => {
  let evidence = 0;
  const events = [
    {
      id: 1,
      event: {
        type: "operator_decision",
        turn: 1,
        action: "reply",
        reply: "Use the existing table.",
        summary: "The owner prefers a smaller change.",
        evidence: [42],
        contextOmitted: true,
        durationMs: 250,
      },
    },
    {
      id: 2,
      event: {
        type: "operator_error",
        error: "The operator reached the time limit.",
      },
    },
  ] as EventRow[];
  render(
    <OperatorPanel
      session={session()}
      events={events}
      error=""
      onEvidence={(sequence) => {
        evidence = sequence;
      }}
    />,
  );
  screen.getByText("Decision summary");
  screen.getByText("Reply recorded");
  screen.getByText("Use the existing table.");
  screen.getByText("The owner prefers a smaller change.");
  screen.getByRole("alert");
  screen.getByText(/part of the earlier trace/);
  fireEvent.click(screen.getByRole("button", { name: "Trace #42" }));
  assert.equal(evidence, 42);
});

test("operator review keeps human requests and human reports distinct from agent replies", () => {
  const events = [
    {
      id: 1,
      event: {
        type: "operator_decision",
        turn: 1,
        action: "request_human",
        reply: null,
        humanAction: {
          title: "Approve login",
          instructions: "Approve code ABCD.",
          url: "https://example.test/auth",
        },
        summary: "The owner must approve login in a browser.",
        evidence: [4],
        contextOmitted: false,
        durationMs: 25,
      },
    },
    {
      id: 2,
      event: {
        type: "human_action_resolved",
        status: "completed",
        response: "I approved the code.",
        durationMs: 3000,
      },
    },
    { id: 3, event: { type: "human_action_cancelled" } },
  ] as EventRow[];
  render(
    <OperatorPanel
      session={session()}
      events={events}
      error=""
      onEvidence={() => {}}
    />,
  );
  screen.getByText("Human action requested");
  screen.getByText("Approve code ABCD.");
  screen.getByText("Human reported completion");
  screen.getByText("I approved the code.");
  screen.getByText("Human action cancelled.");
  assert.equal(screen.queryByText("Reply sent"), null);
  assert.equal(screen.queryByText("Conversation ended"), null);
  assert.equal(
    screen.queryByRole("link", { name: "https://example.test/auth" }),
    null,
  );
});

test("run totals include operator usage once and show roles separately", () => {
  render(<UsageSummary sessions={[session()]} />);
  screen.getByText("50");
  screen.getByText("$0.2500");
  fireEvent.click(
    screen.getByRole("button", { name: "Usage by role and model" }),
  );
  screen.getByText("agent");
  screen.getByText("judge");
  screen.getByText("operator");
});

test("inline persona creation selects its context before the library refresh returns", async () => {
  globalThis.fetch = (async (url, options) => {
    if (String(url).includes("/operator/models"))
      return Response.json([{ id: "model-a", name: "Model A" }]);
    assert.equal(options?.method, "POST");
    const body = JSON.parse(String(options?.body));
    assert.equal(body.description, "Prefers small changes.");
    return Response.json({ ...body, id: "new-persona" });
  }) as typeof fetch;
  render(<Editor />);
  fireEvent.click(screen.getByRole("button", { name: "Add operator" }));
  fireEvent.click(screen.getByRole("button", { name: "Create persona" }));
  fireEvent.change(screen.getByLabelText("Title"), {
    target: { value: "New operator" },
  });
  fireEvent.change(screen.getByLabelText("Personality and context"), {
    target: { value: "Prefers small changes." },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save persona" }));
  await screen.findByText("Selected persona New operator");
  fireEvent.click(await screen.findByRole("button", { name: /Model A/ }));
  fireEvent.click(screen.getByRole("button", { name: "Apply operator" }));
  assert.equal(
    JSON.parse(screen.getByTestId("draft").textContent ?? "{}").personaId,
    "new-persona",
  );
});

test("a legacy persona selection offers the missing operator model", () => {
  render(
    <EvalOperator
      value={
        { personaId: "operator-persona", operatorModel: null } as EvalDraft
      }
      onChange={() => {}}
      resources={{
        environments: [],
        skills: [],
        mcps: [],
        personas: [{ id: "operator-persona", title: "Project owner" }],
      }}
      refreshResources={() => {}}
    />,
  );
  screen.getByRole("button", { name: "Add operator model" });
  screen.getByText("Choose a model before running a new session.");
});

test("session totals show partial usage when the operator has no usage record", () => {
  const value = session();
  value.operatorUsage = null;
  value.totalTokens = 40;
  value.decisions = [];
  value.snapshot.evaluation.criteria = [];
  value.snapshot.skills = [];
  value.snapshot.mcps = [];
  render(<SessionMetadata session={value} />);
  screen.getByText("40 (partial)");
});
