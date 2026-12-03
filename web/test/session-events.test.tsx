import "./dom.js";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { useSessionEvents } from "../src/sessions/useSessionEvents.js";
import type { EventRow } from "../src/types.js";

const { act, cleanup, renderHook, waitFor } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
const originalInterval = globalThis.setInterval;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  globalThis.setInterval = originalInterval;
});

function row(sequence: number, role = "assistant"): EventRow {
  return {
    id: sequence,
    phase: "agent",
    sequence,
    createdAt: "2026-12-02T00:00:00Z",
    event: {
      type: role === "user" ? "user" : "assistant",
      message: { role, content: `Message ${sequence}` },
    },
  };
}

for (const view of ["agent", "judge"] as const) {
  test(`${view} transcript loads replies after the first full page`, async () => {
    const entries = Array.from({ length: 100 }, (_, i) => row(i + 1));
    entries.push(row(101, "user"));
    const cursors: number[] = [];
    globalThis.fetch = (async (url) => {
      const cursor = Number(
        new URL(String(url), "http://localhost").searchParams.get("after"),
      );
      cursors.push(cursor);
      return Response.json(
        entries.filter((entry) => entry.sequence > cursor).slice(0, 100),
      );
    }) as typeof fetch;
    const { result } = renderHook(() =>
      useSessionEvents("session", view, true, false),
    );
    await waitFor(() => assert.equal(result.current.events.length, 101));
    assert.deepEqual(cursors, [0, 100]);
    assert.equal(result.current.more, false);
    assert.deepEqual(
      result.current.events.at(-1)?.event,
      row(result.current.events.length, "user").event,
    );
  });
}

test("a full polling page loads the following user reply", async () => {
  const entries = [row(1)];
  let poll: () => void = () => assert.fail("Polling was not registered");
  globalThis.setInterval = ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === 2000 && typeof callback === "function")
      poll = () => callback(...args);
    return originalInterval(callback, delay, ...args);
  }) as typeof setInterval;
  globalThis.fetch = (async (url) => {
    const cursor = Number(
      new URL(String(url), "http://localhost").searchParams.get("after"),
    );
    return Response.json(
      entries.filter((entry) => entry.sequence > cursor).slice(0, 100),
    );
  }) as typeof fetch;
  const { result } = renderHook(() =>
    useSessionEvents("session", "agent", true, true),
  );
  await waitFor(() => assert.equal(result.current.events.length, 1));
  entries.push(
    ...Array.from({ length: 100 }, (_, i) => row(i + 2)),
    row(102, "user"),
  );
  await act(async () => poll());
  await waitFor(() => assert.equal(result.current.events.length, 102));
  assert.equal(result.current.more, false);
  assert.deepEqual(
    result.current.events.at(-1)?.event,
    row(result.current.events.length, "user").event,
  );
});

test("completion refresh waits for an in-flight request and fetches the final reply", async () => {
  let resolveFirst: (response: Response) => void = () => {};
  const first = new Promise<Response>((resolve) => {
    resolveFirst = resolve;
  });
  const cursors: number[] = [];
  globalThis.fetch = (async (url) => {
    const cursor = Number(
      new URL(String(url), "http://localhost").searchParams.get("after"),
    );
    cursors.push(cursor);
    return cursors.length === 1 ? first : Response.json([row(2, "user")]);
  }) as typeof fetch;
  const { result, rerender } = renderHook(
    ({ active }) => useSessionEvents("session", "agent", true, active),
    {
      initialProps: { active: true },
    },
  );
  rerender({ active: false });
  await act(async () => resolveFirst(Response.json([row(1)])));
  await waitFor(() => assert.equal(result.current.events.length, 2));
  assert.deepEqual(cursors, [0, 1]);
  assert.deepEqual(
    result.current.events.at(-1)?.event,
    row(result.current.events.length, "user").event,
  );
});

test("navigation loads a new saved session even when its running state stays the same", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (url) => {
    requests.push(String(url));
    return Response.json([row(String(url).includes("second") ? 2 : 1, "user")]);
  }) as typeof fetch;
  const { result, rerender } = renderHook(
    ({ id }) => useSessionEvents(id, "agent", true, false),
    {
      initialProps: { id: "first" },
    },
  );
  await waitFor(() => assert.equal(result.current.events[0]?.sequence, 1));
  rerender({ id: "second" });
  await waitFor(() => assert.equal(result.current.events[0]?.sequence, 2));
  assert.equal(result.current.events.length, 1);
  assert.equal(requests.length, 2);
});
