import {
  IconChevronDown,
  IconChip,
  IconRefresh,
  IconTrash,
  IconX,
} from "@posthog/icons";
import {
  Button,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@posthog/quill";
import { useState } from "react";
import {
  canCleanContainer,
  type DockerContainerUsage,
  type DockerUsage,
} from "../../../src/settings/domain/docker-resources.js";
import { api, useApi } from "../api.js";
import { CardHeading, Notice } from "../components.js";
import { Dialog } from "../Dialog.js";
import { Feedback, LoadingState } from "../PageState.js";

export function DockerResourcesSection() {
  const { data, error, loading, refresh } = useApi<DockerUsage>(
    "/settings/docker",
    15000,
  );
  const [showAll, setShowAll] = useState(false);
  const [selection, setSelection] = useState<DockerContainerUsage[]>([]);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [message, setMessage] = useState("");
  const containers = data?.containers ?? [];
  const unused = containers.filter(canCleanContainer);
  const running = containers.filter((c) => c.state === "running").length;
  async function clean() {
    setBusy(true);
    setActionError("");
    try {
      const result = await api<{
        removed: number;
        skipped: number;
        failed: number;
      }>("/settings/docker/containers", {
        method: "DELETE",
        body: JSON.stringify({ ids: selection.map((c) => c.id) }),
      });
      setSelection([]);
      setMessage(
        `Removed ${result.removed} ${result.removed === 1 ? "container" : "containers"}.` +
          (result.skipped
            ? ` Skipped ${result.skipped} after checking their status again.`
            : ""),
      );
      if (result.failed)
        setActionError(
          `Docker could not remove ${result.failed} of the selected containers.`,
        );
      refresh();
    } catch (error) {
      setActionError(String(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel settings-section">
      <CardHeading
        icon={IconChip}
        title="Docker resources"
        description="Review resource usage for StuntHog containers. Usage updates every 15 seconds."
      >
        <Button
          type="button"
          variant="outline"
          disabled={loading || busy}
          onClick={refresh}
        >
          <IconRefresh aria-hidden="true" />
          Refresh usage
        </Button>
        {unused.length > 0 && (
          <Button
            type="button"
            variant="destructive-outline"
            onClick={() => {
              setActionError("");
              setSelection(unused);
            }}
          >
            <IconTrash aria-hidden="true" />
            Clean up unused ({unused.length})
          </Button>
        )}
      </CardHeading>
      <Notice error={error || (selection.length ? "" : actionError)} />
      <Feedback message={message} />
      {!data && !error && <LoadingState label="Checking Docker…" />}
      {data && !data.available && (
        <p className="section-note">
          Docker is unavailable. Check that Docker is running and you can access
          it.
        </p>
      )}
      {data?.available &&
        (containers.length ? (
          <>
            <p className="section-note">
              {running} running · {unused.length} unused · {containers.length}{" "}
              total
            </p>
            <div className="responsive-results">
              <Table fullWidth size="sm">
                <TableHeader>
                  <TableRow>
                    {[
                      "Container",
                      "Status",
                      "CPU",
                      "Memory used / limit",
                      "Writable disk",
                    ].map((label) => (
                      <TableHead key={label}>{label}</TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(showAll ? containers : containers.slice(0, 5)).map((c) => (
                    <TableRow key={c.id}>
                      <TableCell>
                        <strong>{c.name}</strong>
                        <div className="muted">
                          {c.sessionId ? (
                            <a href={`#sessions/${c.sessionId}`}>
                              {c.harness} session
                            </a>
                          ) : (
                            <code>{c.id.slice(0, 12)}</code>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        {canCleanContainer(c) ? (
                          <strong>Unused</strong>
                        ) : (
                          c.state
                        )}{" "}
                        {canCleanContainer(c) && (
                          <span className="muted">({c.state})</span>
                        )}
                        {c.owner === "legacy" && (
                          <div className="muted">Older session</div>
                        )}
                      </TableCell>
                      <TableCell>{c.cpu ?? "—"}</TableCell>
                      <TableCell>{c.memory ?? "—"}</TableCell>
                      <TableCell>{c.disk ?? "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            {containers.length > 5 && (
              <Button
                type="button"
                variant="link-muted"
                onClick={() => setShowAll(!showAll)}
              >
                <IconChevronDown
                  style={showAll ? { transform: "rotate(180deg)" } : undefined}
                  aria-hidden="true"
                />
                {showAll
                  ? "Show fewer containers"
                  : `Show all ${containers.length} containers`}
              </Button>
            )}
            {containers.some((c) => c.owner === "legacy") && (
              <p className="section-note">
                Older sessions have no ownership record. You can remove them
                after they stop.
              </p>
            )}
          </>
        ) : (
          <p className="section-note">No StuntHog containers found.</p>
        ))}
      {!!selection.length && (
        <Dialog
          title="Remove unused containers?"
          description="These containers no longer belong to an active session. Docker will delete their writable layers."
          busy={busy}
          onClose={() => setSelection([])}
          footer={
            <>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setSelection([])}
              >
                <IconX aria-hidden="true" />
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={busy}
                onClick={() => void clean()}
              >
                <IconTrash aria-hidden="true" />
                {busy ? "Removing…" : "Remove containers"}
              </Button>
            </>
          }
        >
          <ul>
            {selection.map((c) => (
              <li key={c.id}>
                {c.name} <code>{c.id.slice(0, 12)}</code>
              </li>
            ))}
          </ul>
          <Notice error={actionError} />
        </Dialog>
      )}
    </section>
  );
}
