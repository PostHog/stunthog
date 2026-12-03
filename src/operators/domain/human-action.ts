import { z } from "zod/v4";

export const humanActionRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    instructions: z.string().trim().min(1).max(4000),
    url: z
      .string()
      .trim()
      .url()
      .max(8000)
      .refine((value) => {
        if (!URL.canParse(value)) return false;
        const url = new URL(value);
        return /^https?:$/.test(url.protocol) && !url.username && !url.password;
      }, "Use an HTTP or HTTPS URL without embedded credentials.")
      .nullable(),
  })
  .strict();

export const humanActionResolutionSchema = z
  .object({
    status: z.enum(["completed", "declined"]),
    response: z.string().trim().max(16000).default(""),
  })
  .strict();

export type HumanActionRequest = z.infer<typeof humanActionRequestSchema>;
export type HumanActionResolution = z.infer<typeof humanActionResolutionSchema>;
export type HumanActionStatus =
  | "pending"
  | "completed"
  | "declined"
  | "cancelled";

export interface HumanAction extends HumanActionRequest {
  id: string;
  sessionId: string;
  evalId: string;
  decisionId: string;
  status: HumanActionStatus;
  response: string | null;
  createdAt: string;
  resolvedAt: string | null;
  model: string;
  harness: string;
  intercepted: boolean;
}
