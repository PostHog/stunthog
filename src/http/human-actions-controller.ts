import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Query,
} from "@nestjs/common";
import { z } from "zod";
import { HumanActions } from "../operators/application/human-actions.js";

const filterSchema = z
  .object({
    sessionId: z.string().uuid().optional(),
    evalId: z.string().uuid().optional(),
    refresh: z.string().optional(),
  })
  .strict()
  .refine(
    (filter) => Boolean(filter.sessionId) !== Boolean(filter.evalId),
    "Select one session or evaluation.",
  );

@Controller("api/human-actions")
export class HumanActionsController {
  constructor(@Inject(HumanActions) private readonly actions: HumanActions) {}

  @Get()
  pending(@Query() query: unknown) {
    const filter = filterSchema.parse(query);
    return this.actions.pending({
      ...(filter.sessionId && { sessionId: filter.sessionId }),
      ...(filter.evalId && { evalId: filter.evalId }),
    });
  }

  @Post(":id/resolve")
  resolve(@Param("id") id: string, @Body() input: unknown) {
    return this.actions.resolve(z.string().uuid().parse(id), input);
  }
}
