CREATE TABLE "HumanAction" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "sessionId" TEXT NOT NULL,
  "decisionId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending' CHECK("status" IN ('pending', 'completed', 'declined', 'cancelled')),
  "title" TEXT NOT NULL,
  "instructions" TEXT NOT NULL,
  "url" TEXT,
  "response" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" DATETIME,
  CONSTRAINT "HumanAction_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "Session" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "HumanAction_sessionId_decisionId_key" ON "HumanAction"("sessionId", "decisionId");
CREATE UNIQUE INDEX "HumanAction_pending_session_key" ON "HumanAction"("sessionId") WHERE "status" = 'pending';
CREATE INDEX "HumanAction_status_createdAt_idx" ON "HumanAction"("status", "createdAt");
