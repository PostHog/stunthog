import { IconListCheck } from "@posthog/icons";
import {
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
import { Acceptance, CardHeading } from "../components.js";
import { ModelKey } from "../models/ModelReference.js";
import { isActive } from "../sessions/session-filters.js";
import type { EvaluationData, Session } from "../types.js";
import { criterionDecisions } from "./acceptance.js";

export function CriteriaResults({
  definition,
  sessions,
  models,
}: {
  definition: EvaluationData;
  sessions: Session[];
  models: string[];
}) {
  const finished = sessions.filter((session) => !isActive(session));
  return (
    <section className="panel">
      <Collapsible defaultOpen>
        <CardHeading
          icon={IconListCheck}
          title={
            <CollapsibleTrigger className="criteria-toggle">
              Criteria
            </CollapsibleTrigger>
          }
          description={
            sessions.length
              ? "Acceptance by criterion for finished sessions in this run."
              : "The judge checks each session against these criteria."
          }
        />
        <CollapsibleContent>
          <div className="table-scroll">
            <Table fullWidth size="sm">
              <TableHeader>
                <TableRow>
                  <TableHead>Criterion</TableHead>
                  {models.map((model) => (
                    <TableHead key={model}>
                      <ModelKey value={model} />
                    </TableHead>
                  ))}
                  {sessions.length > 0 && (
                    <TableHead>Finished sessions</TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {definition.criteria.map((criterion, index) => (
                  <TableRow key={criterion.id}>
                    <TableCell>
                      {index + 1}. {criterion.description}
                    </TableCell>
                    {models.map((model) => (
                      <TableCell key={model}>
                        <Acceptance
                          decisions={criterionDecisions(
                            finished.filter(
                              (session) =>
                                `${session.harness}/${session.model}` === model,
                            ),
                            criterion.id,
                          )}
                        />
                      </TableCell>
                    ))}
                    {sessions.length > 0 && (
                      <TableCell>
                        <Acceptance
                          decisions={criterionDecisions(finished, criterion.id)}
                        />
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
