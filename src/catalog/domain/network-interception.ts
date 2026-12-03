import { z } from "zod";

const originSchema = z
  .string()
  .trim()
  .refine((value) => {
    const url = URL.parse(value);
    return Boolean(
      /^https?:\/\/[^/?#\\@\s]+\/?$/i.test(value) &&
        url &&
        !url.username &&
        !url.password &&
        url.pathname === "/",
    );
  }, "Use an HTTP or HTTPS origin without credentials, a path, query, or fragment.")
  .transform((value) => {
    const url = new URL(value);
    url.hostname = url.hostname.replace(/\.$/, "");
    return url.origin;
  });

export const networkInterceptionRuleSchema = z
  .object({
    sourceOrigin: originSchema,
    targetOrigin: originSchema,
  })
  .strict();

export type NetworkInterceptionRule = z.infer<
  typeof networkInterceptionRuleSchema
>;

export const networkInterceptionsSchema = z
  .array(networkInterceptionRuleSchema)
  .default([])
  .superRefine((rules, context) => {
    const sourceOrigins = new Set<string>();
    const sourceHosts = new Set(
      rules.map((rule) => URL.parse(rule.sourceOrigin)?.hostname),
    );
    for (const [index, rule] of rules.entries()) {
      if (sourceOrigins.has(rule.sourceOrigin))
        context.addIssue({
          code: "custom",
          path: [index, "sourceOrigin"],
          message: "Use each source origin only once.",
        });
      sourceOrigins.add(rule.sourceOrigin);
      const source = URL.parse(rule.sourceOrigin);
      const target = URL.parse(rule.targetOrigin);
      if (!source || !target) continue;
      if (
        source.hostname === "localhost" ||
        source.hostname.endsWith(".localhost") ||
        source.hostname === "host.docker.internal" ||
        z
          .string()
          .ip()
          .safeParse(source.hostname.replace(/^\[|\]$/g, "")).success
      )
        context.addIssue({
          code: "custom",
          path: [index, "sourceOrigin"],
          message:
            "Use a source hostname other than localhost, host.docker.internal, or an IP address.",
        });
      if (["18080", "18081"].includes(source.port))
        context.addIssue({
          code: "custom",
          path: [index, "sourceOrigin"],
          message:
            "Ports 18080 and 18081 are reserved for network interception.",
        });
      if (sourceHosts.has(target.hostname))
        context.addIssue({
          code: "custom",
          path: [index, "targetOrigin"],
          message: "The target hostname cannot match any source hostname.",
        });
    }
  });
