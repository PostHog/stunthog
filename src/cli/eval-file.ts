import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { addAbortSignal } from "node:stream";
import { text } from "node:stream/consumers";
import { parseDocument } from "yaml";
import { z } from "zod";
import {
  Resource,
  type ResourceData,
  type ResourceKind,
} from "../catalog/domain/resource.js";
import { Criterion } from "../evaluations/domain/criterion.js";
import { Evaluation, mcpToolName } from "../evaluations/domain/evaluation.js";
import { modelSettingsSchema } from "../evaluations/domain/model-settings.js";
import { rulesSchema } from "../overrides/domain/response-override.js";

const label = z.string().trim().min(1);
const key = label.regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);
const keys = z.array(key).default([]);
const overrides = z.array(z.record(z.unknown())).max(40).default([]);
const schema = z
  .object({
    version: z.literal(1),
    title: label.max(200),
    prompt: label,
    criteria: z.array(label).min(1),
    environment: z
      .object({
        title: label.default("Environment"),
        workspacePath: label.nullable().default(null),
        repositoryUrl: label.nullable().default(null),
        executionMode: z.enum(["local", "docker"]).default("local"),
        dockerfilePath: label.nullable().default(null),
        dockerfileContent: label.nullable().default(null),
        networkInterceptions: z.unknown().optional(),
      })
      .strict()
      .optional(),
    skills: z
      .record(
        key,
        z
          .object({
            title: label,
            filePath: label.nullable().default(null),
            content: label.nullable().default(null),
          })
          .strict(),
      )
      .default({}),
    mcpServers: z
      .record(
        key,
        z
          .object({
            title: label,
            description: z.string().default(""),
            url: label.nullable().default(null),
            command: z.string().default(""),
            arguments: z.array(z.string()).default([]),
          })
          .strict(),
      )
      .default({}),
    agentSkills: keys,
    agentMcps: keys,
    operator: z
      .object({
        persona: z.object({ title: label, description: label }).strict(),
        model: label,
        allowHumanActions: z
          .boolean()
          .default(false)
          .refine(
            (value) => !value,
            "Disable human actions for CLI evaluations.",
          ),
      })
      .strict()
      .optional(),
    models: z.array(modelSettingsSchema).min(1),
    judge: modelSettingsSchema.extend({
      count: z.literal(1).default(1),
      skills: keys,
      mcps: z
        .array(
          z
            .object({
              server: key,
              allowedTools: z.array(mcpToolName).min(1),
            })
            .strict(),
        )
        .default([]),
    }),
    responseOverrides: overrides,
    experimentArms: z
      .array(
        z
          .object({
            name: label,
            responseOverrides: overrides,
          })
          .strict(),
      )
      .default([]),
    sessionConcurrency: z.number().int().min(1).max(32).default(2),
  })
  .strict();

function at<T>(path: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof z.ZodError)
      throw new Error(
        error.issues
          .map((issue) => {
            const location = [path, ...issue.path].filter(String).join(".");
            return location ? `${location}. ${issue.message}` : issue.message;
          })
          .join("\n"),
      );
    throw error;
  }
}

function resource<K extends ResourceKind>(
  kind: K,
  path: string,
  input: object,
) {
  return at(path, () => Resource.create({ ...input, kind }).value) as Extract<
    ResourceData,
    { kind: K }
  >;
}

function references<T extends { id: string }>(
  entries: Map<string, T>,
  names: string[],
  path: string,
) {
  if (new Set(names).size !== names.length)
    throw new Error(`${path}. Select each resource once.`);
  return names.map((name, index) =>
    reference(entries, name, `${path}.${index}`),
  );
}

function reference<T extends { id: string }>(
  entries: Map<string, T>,
  name: string,
  path: string,
) {
  const entry = entries.get(name);
  if (!entry) throw new Error(`${path}. Unknown resource key "${name}".`);
  return entry.id;
}

export async function loadEvalFile(filename: string, signal?: AbortSignal) {
  const path = filename === "-" ? null : resolve(filename);
  const directory = path === null ? process.cwd() : dirname(path);
  const source =
    path === null
      ? await text(
          signal ? addAbortSignal(signal, process.stdin) : process.stdin,
        )
      : await readFile(path, { encoding: "utf8", signal });
  if (!source.trim()) throw new Error("Enter a YAML evaluation.");
  const document = parseDocument(source, {
    strict: true,
    uniqueKeys: true,
  });
  const issue = document.errors[0] ?? document.warnings[0];
  if (issue) throw new Error(issue.message);
  const data = at("", () => schema.parse(document.toJS({ maxAliasCount: 50 })));
  const absolute = (value: string | null) =>
    value === null ? null : resolve(directory, value);
  const environment =
    data.environment &&
    resource("environment", "environment", {
      ...data.environment,
      workspacePath: absolute(data.environment.workspacePath),
      dockerfilePath: absolute(data.environment.dockerfilePath),
    });
  if (
    environment?.workspacePath &&
    !(await stat(environment.workspacePath).catch(() => null))?.isDirectory()
  )
    throw new Error("environment.workspacePath. Choose an existing folder.");
  if (
    environment?.dockerfilePath &&
    !(await stat(environment.dockerfilePath).catch(() => null))?.isFile()
  )
    throw new Error("environment.dockerfilePath. Choose an existing file.");
  const persona =
    data.operator &&
    resource("persona", "operator.persona", data.operator.persona);
  const skills = new Map(
    await Promise.all(
      Object.entries(data.skills).map(async ([name, entry]) => {
        const skill = resource("skill", `skills.${name}`, {
          ...entry,
          filePath: absolute(entry.filePath),
        });
        if (skill.filePath) {
          const content = await readFile(skill.filePath, "utf8").catch(() => {
            throw new Error(
              `skills.${name}.filePath. Cannot read the skill file.`,
            );
          });
          return [name, { ...skill, content }] as const;
        }
        return [name, skill] as const;
      }),
    ),
  );
  const mcps = new Map(
    Object.entries(data.mcpServers).map(
      ([name, entry]) =>
        [
          name,
          resource("mcp", `mcpServers.${name}`, {
            ...entry,
            command: /^\.{1,2}[/\\]/.test(entry.command)
              ? resolve(directory, entry.command)
              : entry.command,
          }),
        ] as const,
    ),
  );
  const { mcps: judgeMcps, skills: judgeSkills, ...judge } = data.judge;
  const judgeMcpIds = references(
    mcps,
    judgeMcps.map(({ server }) => server),
    "judge.mcps",
  );
  const mcpIds = references(mcps, data.agentMcps, "agentMcps");
  function rules(entries: typeof data.responseOverrides, field: string) {
    return at(field, () =>
      rulesSchema.parse(
        entries.map((entry, index) => {
          const rulePath = `${field}.${index}`;
          if ("id" in entry)
            throw new Error(`${rulePath}.id. StuntHog assigns this ID.`);
          const target = entry.target as Record<string, unknown> | undefined;
          if (target?.kind !== "mcp") return { ...entry, id: randomUUID() };
          if ("serverId" in target)
            throw new Error(`${rulePath}.target. Use the YAML server key.`);
          const { server, ...fields } = target;
          const serverField = `${rulePath}.target.server`;
          const serverId = reference(
            mcps,
            at(serverField, () => key.parse(server)),
            serverField,
          );
          if (!mcpIds.includes(serverId))
            throw new Error(`${serverField}. Add this server to agentMcps.`);
          return {
            ...entry,
            id: randomUUID(),
            target: { ...fields, serverId },
          };
        }),
      ),
    );
  }
  const evaluation = at("", () =>
    Evaluation.create({
      title: data.title,
      prompt: data.prompt,
      criteria: data.criteria.map((description) =>
        Criterion.create(description),
      ),
      environmentId: environment?.id ?? null,
      personaId: persona?.id ?? null,
      operatorModel: data.operator?.model ?? null,
      operatorAllowHumanActions: false,
      models: data.models,
      judge,
      skillIds: references(skills, data.agentSkills, "agentSkills"),
      mcpIds,
      judgeSkillIds: references(skills, judgeSkills, "judge.skills"),
      judgeMcpIds,
      judgeMcpTools: Object.fromEntries(
        judgeMcpIds.map((id, index) => [
          id,
          judgeMcps[index]?.allowedTools ?? [],
        ]),
      ),
      responseOverrides: rules(data.responseOverrides, "responseOverrides"),
      experimentArms: data.experimentArms.map((arm, index) => ({
        id: randomUUID(),
        name: arm.name,
        responseOverrides: rules(
          arm.responseOverrides,
          `experimentArms.${index}.responseOverrides`,
        ),
      })),
    }),
  );
  return {
    evaluation,
    resources: {
      environments: environment ? [environment] : [],
      personas: persona ? [persona] : [],
      skills: [...skills.values()],
      mcps: [...mcps.values()],
    },
    concurrency: data.sessionConcurrency,
  };
}
