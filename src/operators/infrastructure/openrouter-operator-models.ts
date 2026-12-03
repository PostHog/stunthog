import { Injectable } from "@nestjs/common";
import { z } from "zod";
import { OperatorModels } from "../application/operator-models.js";

const catalogSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      supported_parameters: z.array(z.string()).default([]),
    }),
  ),
});

@Injectable()
export class OpenRouterOperatorModels extends OperatorModels {
  private cached: { id: string; name: string }[] = [];
  private expires = 0;
  private pending: Promise<{ id: string; name: string }[]> | undefined;

  async list() {
    if (Date.now() < this.expires)
      return this.cached.map((model) => ({ ...model }));
    this.pending ??= this.load();
    try {
      return (await this.pending).map((model) => ({ ...model }));
    } finally {
      this.pending = undefined;
    }
  }

  private async load() {
    try {
      const response = await fetch("https://openrouter.ai/api/v1/models", {
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      });
      if (!response.ok) throw new Error("Catalog request failed.");
      const catalog = catalogSchema.parse(await response.json());
      this.cached = catalog.data
        .filter((model) =>
          model.supported_parameters.includes("structured_outputs"),
        )
        .map(({ id, name }) => ({ id, name }));
      this.expires = Date.now() + 300_000;
      return this.cached;
    } catch {
      throw new Error(
        "Cannot load operator models from OpenRouter. Try again.",
      );
    }
  }
}
