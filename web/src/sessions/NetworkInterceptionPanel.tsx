import { IconRefresh } from "@posthog/icons";
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@posthog/quill";
import type { NetworkInterceptionSummary } from "../../../src/sessions/domain/network-interception.js";
import { useApi } from "../api.js";
import { Notice, number } from "../components.js";
import { RequestState } from "../PageState.js";
import { StatusIcon } from "../status/StatusIcon.js";

export function NetworkInterceptionPanel({
  sessionId,
  active,
}: {
  sessionId: string;
  active: boolean;
}) {
  const { data, error, refresh } = useApi<NetworkInterceptionSummary[]>(
    `/sessions/${encodeURIComponent(sessionId)}/network-interceptions`,
    active,
  );
  const total = data?.reduce((sum, row) => sum + row.count, 0);

  return (
    <section className="network-interceptions" aria-label="Intercepted URLs">
      <Collapsible defaultOpen>
        <CollapsibleTrigger>
          {active && <StatusIcon name="spinner" />}
          Intercepted URLs
          {total !== undefined && (
            <span>
              {" "}
              · {number(total)} {total === 1 ? "request" : "requests"}
            </span>
          )}
        </CollapsibleTrigger>
        <CollapsibleContent>
          {!data ? (
            <RequestState error={error} retry={refresh} />
          ) : (
            <>
              <Notice error={error} />
              {error && (
                <Button variant="outline" type="button" onClick={refresh}>
                  <IconRefresh aria-hidden="true" />
                  Retry URL counts
                </Button>
              )}
              {data.length ? (
                <div
                  className="network-interception-table ph-no-capture"
                  data-ph-mask
                >
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Source URL</TableHead>
                        <TableHead>Routed URL</TableHead>
                        <TableHead>Requests</TableHead>
                        <TableHead>Failed</TableHead>
                        <TableHead>Last status</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.map((row) => (
                        <TableRow key={`${row.sourceUrl}\n${row.targetUrl}`}>
                          <TableCell>
                            <code>{row.sourceUrl}</code>
                          </TableCell>
                          <TableCell>
                            <code>{row.targetUrl}</code>
                          </TableCell>
                          <TableCell>{number(row.count)}</TableCell>
                          <TableCell>{number(row.failedCount)}</TableCell>
                          <TableCell>
                            {row.lastStatus ?? "No response"}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <p className="muted">
                  {active
                    ? "No requests intercepted yet."
                    : "No requests were intercepted."}
                </p>
              )}
              <p className="network-interception-note muted">
                URLs omit query strings and fragments.
              </p>
            </>
          )}
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
