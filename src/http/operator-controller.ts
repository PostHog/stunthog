import { Controller, Get, Inject } from "@nestjs/common";
import { OperatorModels } from "../operators/application/operator-models.js";

@Controller("api/operator")
export class OperatorController {
  constructor(
    @Inject(OperatorModels) private readonly models: OperatorModels,
  ) {}

  @Get("models")
  listModels() {
    return this.models.list();
  }
}
