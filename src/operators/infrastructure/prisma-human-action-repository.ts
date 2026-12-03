import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { z } from "zod/v4";
import { Database } from "../../infrastructure/database.js";
import type { ExecutionSnapshot } from "../../sessions/domain/execution-snapshot.js";
import {
  type HumanAction,
  type HumanActionRequest,
  type HumanActionResolution,
  humanActionRequestSchema,
  humanActionResolutionSchema,
} from "../domain/human-action.js";
import { HumanActionRepository } from "../domain/human-action-repository.js";

const include = {
  session: {
    select: {
      evalId: true,
      model: true,
      harness: true,
      snapshot: true,
      status: true,
    },
  },
} as const;
type StoredAction = Prisma.HumanActionGetPayload<{ include: typeof include }>;
const statusSchema = z.enum(["pending", "completed", "declined", "cancelled"]);

function record(row: StoredAction): HumanAction {
  const snapshot = row.session.snapshot as unknown as ExecutionSnapshot;
  const url = row.url ? new URL(row.url) : null;
  if (url) url.hostname = url.hostname.replace(/\.$/, "");
  return {
    id: row.id,
    sessionId: row.sessionId,
    evalId: row.session.evalId,
    decisionId: row.decisionId,
    status: statusSchema.parse(row.status),
    title: row.title,
    instructions: row.instructions,
    url: row.url,
    response: row.response,
    createdAt: row.createdAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    model: row.session.model,
    harness: row.session.harness,
    intercepted:
      !!url &&
      (snapshot.environment?.networkInterceptions ?? []).some(
        (rule) => rule.sourceOrigin === url.origin,
      ),
  };
}

@Injectable()
export class PrismaHumanActionRepository extends HumanActionRepository {
  constructor(@Inject(Database) private readonly db: Database) {
    super();
  }

  async request(
    sessionId: string,
    decisionId: string,
    request: HumanActionRequest,
  ): Promise<HumanAction> {
    z.string().uuid().parse(sessionId);
    z.string().min(1).max(100).parse(decisionId);
    const data = humanActionRequestSchema.parse(request);
    const id = randomUUID();
    // The insert checks the session and pending slot atomically, including concurrent operator requests.
    await this.db
      .$executeRaw`INSERT INTO HumanAction(id,sessionId,decisionId,title,instructions,url)
      SELECT ${id},${sessionId},${decisionId},${data.title},${data.instructions},${data.url}
      FROM Session WHERE id=${sessionId} AND status='running'
      AND json_extract(snapshot,'$.operator.allowHumanActions')=1
      AND NOT EXISTS(SELECT 1 FROM HumanAction WHERE sessionId=${sessionId} AND status='pending')
      ON CONFLICT(sessionId,decisionId) DO NOTHING`;
    const existing = await this.db.humanAction.findUnique({
      where: { sessionId_decisionId: { sessionId, decisionId } },
      include,
    });
    if (existing) {
      if (existing.session.status !== "running")
        throw new Error("The session is no longer running.");
      if (
        !(existing.session.snapshot as unknown as ExecutionSnapshot)?.operator
          ?.allowHumanActions
      )
        throw new Error("Human actions are disabled for this session.");
      if (
        existing.title !== data.title ||
        existing.instructions !== data.instructions ||
        existing.url !== data.url
      )
        throw new Error(
          "This operator decision already requested a different human action.",
        );
      return record(existing);
    }
    const session = await this.db.session.findUnique({
      where: { id: sessionId },
      select: { status: true, snapshot: true },
    });
    if (!session) throw new Error("Session not found.");
    if (session.status !== "running")
      throw new Error("The session is no longer running.");
    if (
      !(session.snapshot as unknown as ExecutionSnapshot)?.operator
        ?.allowHumanActions
    )
      throw new Error("Human actions are disabled for this session.");
    throw new Error(
      "Complete the pending human action before requesting another action.",
    );
  }

  async find(id: string): Promise<HumanAction | null> {
    const row = await this.db.humanAction.findUnique({
      where: { id },
      include,
    });
    return row ? record(row) : null;
  }

  async pending(filter: {
    sessionId?: string;
    evalId?: string;
  }): Promise<HumanAction[]> {
    const scope = z
      .object({
        sessionId: z.string().uuid().optional(),
        evalId: z.string().uuid().optional(),
      })
      .strict()
      .refine(
        (value) => value.sessionId || value.evalId,
        "Select a session or evaluation.",
      )
      .parse(filter);
    const rows = await this.db.humanAction.findMany({
      where: {
        status: "pending",
        ...(scope.sessionId && { sessionId: scope.sessionId }),
        ...(scope.evalId && { session: { evalId: scope.evalId } }),
      },
      include,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return rows.map(record);
  }

  async resolve(
    id: string,
    resolution: HumanActionResolution,
  ): Promise<HumanAction> {
    const data = humanActionResolutionSchema.parse(resolution);
    await this.db.humanAction.updateMany({
      where: { id, status: "pending", session: { status: "running" } },
      data: { ...data, resolvedAt: new Date() },
    });
    const action = await this.find(id);
    if (!action) throw new Error("Human action not found.");
    if (action.status === data.status && action.response === data.response)
      return action;
    if (action.status === "pending")
      throw new Error("The session is no longer running.");
    throw new Error("This human action already has a different result.");
  }

  async cancelPending(sessionId: string, reason: string): Promise<void> {
    const response = z.string().trim().min(1).max(16000).parse(reason);
    await this.db.humanAction.updateMany({
      where: { sessionId, status: "pending" },
      data: { status: "cancelled", response, resolvedAt: new Date() },
    });
  }

  async cancelInactive(): Promise<void> {
    await this.db.humanAction.updateMany({
      where: { status: "pending", session: { status: { not: "running" } } },
      data: {
        status: "cancelled",
        response: "The session is no longer running.",
        resolvedAt: new Date(),
      },
    });
  }
}
