import { z } from "zod";

export const networkInterceptionEventSchema = z.object({
  type: z.literal("network_interception"),
  requestId: z.string().min(1).max(100),
  sourceUrl: z.string().url().max(16000),
  targetUrl: z.string().url().max(16000),
  status: z.number().int().min(100).max(599).nullable(),
  error: z.string().max(200).optional(),
});

export type NetworkInterceptionEvent = z.infer<
  typeof networkInterceptionEventSchema
>;

export interface NetworkInterceptionSummary {
  sourceUrl: string;
  targetUrl: string;
  count: number;
  failedCount: number;
  lastStatus: number | null;
}

export function summarizeNetworkInterceptions(events: unknown[]) {
  const requests = new Map<string, NetworkInterceptionEvent>();
  for (const raw of events) {
    const event = networkInterceptionEventSchema.parse(raw);
    requests.delete(event.requestId);
    requests.set(event.requestId, event);
  }
  const summaries = new Map<string, NetworkInterceptionSummary>();
  for (const event of requests.values()) {
    const key = JSON.stringify([event.sourceUrl, event.targetUrl]);
    const summary = summaries.get(key) ?? {
      sourceUrl: event.sourceUrl,
      targetUrl: event.targetUrl,
      count: 0,
      failedCount: 0,
      lastStatus: null,
    };
    summary.count++;
    if (event.error || (event.status !== null && event.status >= 400))
      summary.failedCount++;
    summary.lastStatus = event.status;
    summaries.set(key, summary);
  }
  return [...summaries.values()].sort(
    (a, b) => b.count - a.count || a.sourceUrl.localeCompare(b.sourceUrl),
  );
}
