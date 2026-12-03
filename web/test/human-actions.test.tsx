import "./dom.js";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { HumanAction } from "../../src/operators/domain/human-action.js";
import { HumanActionsPanel } from "../src/sessions/HumanActionsPanel.js";
import { SessionDetail } from "../src/sessions/SessionDetail.js";

const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const originalFetch = globalThis.fetch;
const originalInterval = globalThis.setInterval;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  globalThis.setInterval = originalInterval;
});

function action(overrides: Partial<HumanAction> = {}): HumanAction {
  return {
    id: "action-one",
    sessionId: "session-one",
    evalId: "evaluation",
    decisionId: "decision-one",
    status: "pending",
    title: "Approve the CLI login",
    instructions: "Open the link and approve code ABCD.",
    url: "https://example.test/authorize",
    response: null,
    createdAt: "2026-12-03T12:00:00Z",
    resolvedAt: null,
    model: "gpt-test",
    harness: "codex",
    intercepted: false,
    ...overrides,
  };
}

test("a completed action returns its response to its session and cannot be submitted twice", async () => {
  const pending = action();
  const requests: { path: string; body: unknown }[] = [];
  let finish: (value: Response) => void = () => {};
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    if (init?.method === "POST") {
      requests.push({ path, body: JSON.parse(String(init.body)) });
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    }
    assert(path.startsWith("/api/human-actions?sessionId=session-one&"));
    return Response.json([pending]);
  };
  render(<HumanActionsPanel scope="session" resourceId="session-one" />);
  await screen.findByRole("heading", { name: pending.title });
  const region = screen.getByRole("region", { name: "Human actions" });
  assert(region.hasAttribute("data-ph-mask"));
  const link = screen.getByRole("link", { name: pending.url ?? "" });
  assert.equal(link.getAttribute("href"), pending.url);
  assert.equal(link.getAttribute("rel"), "noopener noreferrer");
  fireEvent.change(screen.getByLabelText("Response (optional)"), {
    target: { value: "  Approved the code.  " },
  });
  const complete = screen.getByRole("button", { name: "Mark complete" });
  fireEvent.click(complete);
  fireEvent.click(complete);
  assert.deepEqual(requests, [
    {
      path: "/api/human-actions/action-one/resolve",
      body: { status: "completed", response: "Approved the code." },
    },
  ]);
  assert.equal(complete.getAttribute("aria-disabled"), "true");
  await act(async () =>
    finish(Response.json({ ...pending, status: "completed" })),
  );
  await screen.findByText("Action marked complete.");
  assert.equal(screen.queryByRole("heading", { name: pending.title }), null);
});

test("a failed response preserves the notes and supports declining the action", async () => {
  let failed = true;
  const responses: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    if (init?.method !== "POST") return Response.json([action()]);
    responses.push(JSON.parse(String(init.body)));
    return failed
      ? Response.json(
          { message: "Cannot save the action result." },
          { status: 500 },
        )
      : Response.json({});
  };
  render(<HumanActionsPanel scope="session" resourceId="session-one" />);
  const notes = await screen.findByLabelText("Response (optional)");
  fireEvent.change(notes, { target: { value: "The code expired." } });
  fireEvent.click(screen.getByRole("button", { name: "Cannot complete" }));
  await screen.findByText("Cannot save the action result.");
  assert.equal((notes as HTMLTextAreaElement).value, "The code expired.");
  screen.getByRole("heading", { name: "Approve the CLI login" });
  failed = false;
  fireEvent.click(screen.getByRole("button", { name: "Cannot complete" }));
  await screen.findByText("Action declined.");
  assert.deepEqual(responses, [
    { status: "declined", response: "The code expired." },
    { status: "declined", response: "The code expired." },
  ]);
});

test("evaluation requests span sessions and keep intercepted URLs out of ordinary browser links", async () => {
  const intercepted = action({ intercepted: true });
  const second = action({
    id: "action-two",
    sessionId: "branch-session",
    title: "Select a test project",
    model: "claude-test",
    harness: "claude-code",
    url: "javascript:alert(1)",
  });
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), "http://localhost");
    assert.equal(url.searchParams.get("evalId"), "evaluation");
    assert.equal(url.searchParams.has("sessionId"), false);
    assert.equal(url.searchParams.has("batchId"), false);
    return Response.json([intercepted, second]);
  };
  render(<HumanActionsPanel scope="evaluation" resourceId="evaluation" />);
  await screen.findByText("Human actions · 2 pending");
  screen.getByText("Across all sessions and runs");
  const rows = screen.getAllByRole("listitem");
  assert.equal(rows.length, 2);
  assert(rows[0] && rows[1]);
  assert.equal(
    within(rows[0]).getByRole("link").getAttribute("href"),
    "#sessions/session-one",
  );
  assert.equal(
    within(rows[1]).getByRole("link").getAttribute("href"),
    "#sessions/branch-session",
  );
  screen.getByText(intercepted.url ?? "");
  screen.getByText(/Your normal browser does not use/);
  assert.equal(
    screen.queryByRole("link", { name: intercepted.url ?? "" }),
    null,
  );
  assert.equal(screen.queryByRole("link", { name: second.url ?? "" }), null);
});

test("polling detects new requests and removes requests resolved in another view", async () => {
  let actions: HumanAction[] = [];
  let poll: () => void = () =>
    assert.fail("No polling interval was registered");
  globalThis.setInterval = ((callback: () => void, delay?: number) => {
    if (delay === 2000) poll = callback;
    return originalInterval(callback, delay);
  }) as typeof setInterval;
  let reads = 0;
  globalThis.fetch = async () => {
    reads++;
    return Response.json(actions);
  };
  render(<HumanActionsPanel scope="evaluation" resourceId="evaluation" />);
  await waitFor(() => assert.equal(reads, 1));
  assert.equal(screen.queryByRole("region", { name: "Human actions" }), null);
  actions = [action()];
  await act(async () => poll());
  await screen.findByRole("heading", { name: "Approve the CLI login" });
  actions = [];
  await act(async () => poll());
  await waitFor(() =>
    assert.equal(screen.queryByRole("region", { name: "Human actions" }), null),
  );
});

test("load errors remain distinct from no pending actions and can be retried", async () => {
  let failed = true;
  globalThis.fetch = async () =>
    failed
      ? Response.json(
          { message: "Cannot load human actions." },
          { status: 500 },
        )
      : Response.json([action()]);
  render(<HumanActionsPanel scope="session" resourceId="session-one" />);
  await screen.findByText("Cannot load human actions.");
  failed = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry human actions" }));
  await screen.findByRole("heading", { name: "Approve the CLI login" });
  assert.equal(screen.queryByText("Cannot load human actions."), null);
});

test("a pending action appears inside the session Agent logs view", async () => {
  const pending = action();
  const session = {
    id: pending.sessionId,
    evalId: pending.evalId,
    model: pending.model,
    harness: pending.harness,
    status: "running",
    eval: { title: "Install the CLI" },
    decisions: [],
    interceptedCalls: 0,
    snapshot: {
      skills: [],
      mcps: [],
      evaluation: {
        prompt: "Install the CLI",
        criteria: [],
        judge: { model: "judge", harness: "pi" },
      },
      operator: {
        persona: {
          title: "Project owner",
          description: "Approves access to test projects.",
        },
        model: "operator",
        allowHumanActions: true,
      },
    },
  };
  globalThis.fetch = async (input) => {
    const path = String(input);
    if (path.startsWith(`/api/sessions/${session.id}?`))
      return Response.json(session);
    if (path.startsWith("/api/human-actions?")) return Response.json([pending]);
    return Response.json([]);
  };
  render(<SessionDetail id={session.id} />);
  await screen.findByRole("heading", { name: pending.title });
  const logs = screen.getByRole("tabpanel", { name: "Agent logs" });
  within(logs).getByRole("region", { name: "Human actions" });
  fireEvent.click(
    within(logs).getByRole("button", { name: "Cannot complete" }),
  );
  await within(logs).findByText("Action declined.");
});
