import "./dom.js";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ResourceForm } from "../src/resources/ResourceForm.js";
import { NetworkInterceptionPanel } from "../src/sessions/NetworkInterceptionPanel.js";

const { cleanup, fireEvent, render, screen, waitFor, within } = await import(
  "@testing-library/react"
);
const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("environment rules can be edited and cannot silently move to local execution", async () => {
  const requests: Record<string, unknown>[] = [];
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return Response.json({ id: "environment", ...body });
  };
  render(
    <ResourceForm
      kind="environments"
      initial={{
        id: "environment",
        title: "Hog CLI",
        executionMode: "docker",
        dockerfilePath: "/tmp/Dockerfile",
        networkInterceptions: [
          {
            sourceOrigin: "https://us.posthog.com",
            targetOrigin: "http://host.docker.internal:8000",
          },
        ],
      }}
      onClose={() => {}}
      onSaved={() => {}}
    />,
  );
  assert.equal(
    (screen.getByLabelText("Source origin 1") as HTMLInputElement).value,
    "https://us.posthog.com",
  );
  fireEvent.change(screen.getByLabelText("Development origin 1"), {
    target: { value: "http://host.docker.internal:8001" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add URL rule" }));
  fireEvent.change(screen.getByLabelText("Source origin 2"), {
    target: { value: "https://eu.posthog.com" },
  });
  fireEvent.change(screen.getByLabelText("Development origin 2"), {
    target: { value: "http://host.docker.internal:8001" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save environment" }));
  await waitFor(() => assert.equal(requests.length, 1));
  assert.deepEqual(requests[0]?.networkInterceptions, [
    {
      sourceOrigin: "https://us.posthog.com",
      targetOrigin: "http://host.docker.internal:8001",
    },
    {
      sourceOrigin: "https://eu.posthog.com",
      targetOrigin: "http://host.docker.internal:8001",
    },
  ]);

  fireEvent.click(screen.getByRole("tab", { name: "Local" }));
  fireEvent.click(screen.getByRole("button", { name: "Save environment" }));
  screen.getByText("Select Docker or remove the URL interception rules.");
  assert.equal(requests.length, 1);
  fireEvent.click(screen.getByRole("button", { name: "Remove URL rule 2" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove URL rule 1" }));
  fireEvent.click(screen.getByRole("button", { name: "Save environment" }));
  await waitFor(() => assert.equal(requests.length, 2));
  assert.deepEqual(requests[1]?.networkInterceptions, []);
  assert.equal(requests[1]?.executionMode, "local");
});

test("intercepted URL counts refresh when a session finishes and remain readable", async () => {
  let count = 2;
  const paths: string[] = [];
  globalThis.fetch = async (input) => {
    paths.push(String(input));
    return Response.json([
      {
        sourceUrl: "https://us.posthog.com/oauth/token/",
        targetUrl: "http://dev:8000/oauth/token/",
        count,
        failedCount: 1,
        lastStatus: 200,
      },
      {
        sourceUrl: "https://us.posthog.com/api/users/@me/",
        targetUrl: "http://dev:8000/api/users/@me/",
        count: 1,
        failedCount: 1,
        lastStatus: null,
      },
    ]);
  };
  const view = render(<NetworkInterceptionPanel sessionId="session" active />);
  const region = screen.getByRole("region", { name: "Intercepted URLs" });
  await screen.findByRole("button", { name: /Intercepted URLs.*3 requests/ });
  const tokenRow = within(region)
    .getByText("https://us.posthog.com/oauth/token/")
    .closest("tr");
  assert(tokenRow);
  assert.deepEqual(
    within(tokenRow)
      .getAllByRole("cell")
      .map((cell) => cell.textContent),
    [
      "https://us.posthog.com/oauth/token/",
      "http://dev:8000/oauth/token/",
      "2",
      "1",
      "200",
    ],
  );
  screen.getByText("No response");
  assert.equal(within(region).queryAllByRole("link").length, 0);

  count = 5;
  view.rerender(
    <NetworkInterceptionPanel sessionId="session" active={false} />,
  );
  await screen.findByRole("button", { name: /Intercepted URLs.*6 requests/ });
  assert(
    paths.every((path) =>
      path.startsWith("/api/sessions/session/network-interceptions?"),
    ),
  );
  fireEvent.click(
    screen.getByRole("button", { name: /Intercepted URLs.*6 requests/ }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: /Intercepted URLs.*6 requests/ }),
  );
  screen.getByText("https://us.posthog.com/oauth/token/");
});

test("URL count errors do not appear as zero requests and can be retried", async () => {
  let failed = true;
  globalThis.fetch = async () =>
    failed
      ? Response.json({ message: "Cannot load URL counts." }, { status: 500 })
      : Response.json([]);
  render(<NetworkInterceptionPanel sessionId="session" active={false} />);
  await screen.findByText("Cannot load URL counts.");
  assert.equal(screen.queryByText(/0 requests/), null);
  failed = false;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("No requests were intercepted.");
  screen.getByRole("button", { name: /Intercepted URLs.*0 requests/ });
});
