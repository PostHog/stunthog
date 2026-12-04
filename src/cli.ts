#!/usr/bin/env bun
import "reflect-metadata";
import { CommandFactory } from "nest-commander";
import { CliModule } from "./cli.module.js";
import { loadEnvironment } from "./infrastructure/environment.js";

loadEnvironment();

try {
  await CommandFactory.runWithoutClosing(CliModule, {
    logger: ["error"],
    serviceErrorHandler: (error) => {
      throw error;
    },

    cliName: "stunthog",
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
