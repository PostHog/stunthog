import { Module } from "@nestjs/common";
import { EvalCommand } from "./cli/eval-command.js";
import { ServeCommand } from "./serve-command.js";

@Module({ providers: [ServeCommand, EvalCommand] })
export class CliModule {}
