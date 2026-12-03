import { createHash, randomUUID } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { Injectable } from "@nestjs/common";
import {
  resolveDatabasePath,
  resolveDataDirectory,
} from "../../infrastructure/data-directory.js";
import {
  canCleanContainer,
  type DockerContainerUsage,
  DockerResources,
  type DockerUsage,
} from "../../settings/domain/docker-resources.js";
import { dockerCommand } from "./docker-command.js";

const prefix = "io.posthog.stunthog.";
const reservations = new Set<string>();
const scope = () =>
  createHash("sha256")
    .update(
      JSON.stringify([hostname(), resolveDatabasePath(resolveDataDirectory())]),
    )
    .digest("hex");
const idPattern = /^[a-f0-9]{64}$/;

export function reserveDockerContainer(harness: string, sessionId?: string) {
  const lease = `${process.pid}:${randomUUID()}`;
  reservations.add(lease);
  return {
    labels: [
      `${prefix}workspace=${scope()}`,
      `${prefix}lease=${lease}`,
      `${prefix}harness=${harness}`,
      ...(sessionId ? [`${prefix}session=${sessionId}`] : []),
    ],
    release: () => {
      reservations.delete(lease);
    },
  };
}

function hasOwner(lease: string) {
  const match = /^(\d+):[\da-f-]{36}$/.exec(lease);
  if (!match) return true;
  const pid = Number(match[1]);
  if (pid === process.pid) return reservations.has(lease);
  // Another StuntHog process can use the same Docker daemon and data directory.
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const fields = ["ID", "Names", "State", "Size", "Mounts", "Command"].map(
  (key) => `{{json .${key}}}`,
);
const labels = ["workspace", "lease", "harness", "session"].map(
  (key) => `{{json (.Label "${prefix}${key}")}}`,
);
const format = `[${[...fields, ...labels].join(",")}]`;

@Injectable()
export class LocalDockerResources extends DockerResources {
  private async list(withSize: boolean): Promise<DockerContainerUsage[]> {
    const output = await dockerCommand(
      [
        "ps",
        "--all",
        "--no-trunc",
        "--filter",
        "volume=/stunthog",
        "--filter",
        "volume=/stunthog-proxy",
        ...(withSize ? ["--size"] : []),
        "--format",
        format,
      ],
      AbortSignal.timeout(12000),
    );
    const workspace = scope();
    const containers: DockerContainerUsage[] = [];
    for (const line of output.trim().split("\n").filter(Boolean)) {
      const [
        id,
        name,
        state,
        size,
        mounts,
        command,
        owner,
        lease,
        harness,
        sessionId,
      ] = JSON.parse(line) as string[];
      if (!id || !idPattern.test(id) || !name || !state) continue;
      const legacy =
        !owner &&
        mounts &&
        resolve(dirname(mounts)) === resolve(tmpdir()) &&
        /^stunthog-session-[a-z0-9]{6}$/i.test(basename(mounts)) &&
        command?.includes("while :; do sleep 3600; done");
      if (owner !== workspace && !legacy) continue;
      containers.push({
        id,
        name,
        state,
        owner: legacy
          ? "legacy"
          : hasOwner(lease ?? "") || state === "removing"
            ? "session"
            : "unused",
        sessionId: sessionId || null,
        harness: harness || null,
        disk: size?.split(" (")[0] || null,
        cpu: null,
        memory: null,
      });
    }
    return containers.sort(
      (a, b) =>
        Number(canCleanContainer(b)) - Number(canCleanContainer(a)) ||
        a.name.localeCompare(b.name),
    );
  }

  async usage(): Promise<DockerUsage> {
    let containers: DockerContainerUsage[];
    try {
      containers = await this.list(true);
    } catch {
      return { available: false, containers: [] };
    }
    const running = containers.filter((c) => c.state === "running");
    if (running.length) {
      // A container can finish between the inventory and the resource sample.
      const output = await dockerCommand(
        [
          "stats",
          "--no-stream",
          "--no-trunc",
          "--format",
          "{{json .}}",
          ...running.map((c) => c.id),
        ],
        AbortSignal.timeout(8000),
      ).catch(() => "");
      const byId = new Map(running.map((c) => [c.id, c]));
      for (const line of output.trim().split("\n").filter(Boolean)) {
        const stat = JSON.parse(line);
        const row = byId.get(stat.ID);
        if (row) {
          row.cpu = stat.CPUPerc === "--" ? null : stat.CPUPerc;
          row.memory = stat.MemUsage === "--" ? null : stat.MemUsage;
        }
      }
    }
    return { available: true, containers };
  }

  async clean(ids: string[]) {
    const requested = new Set(ids);
    const candidates = (await this.list(false)).filter(
      (c) => requested.has(c.id) && canCleanContainer(c),
    );
    let removed = 0;
    let failed = 0;
    // A lease is never acquired again. Remove only the immutable IDs the user reviewed.
    for (const container of candidates) {
      try {
        let networks: string[] = [];
        let ownerLabels: Record<string, string> = {};
        if (container.harness === "network" && container.owner === "unused") {
          const [details] = JSON.parse(
            await dockerCommand(
              ["inspect", container.id],
              AbortSignal.timeout(10000),
            ),
          ) as {
            Config: { Labels: Record<string, string> | null };
            NetworkSettings: {
              Networks: Record<string, { NetworkID: string }>;
            };
          }[];
          ownerLabels = details?.Config.Labels ?? {};
          if (
            ownerLabels[`${prefix}workspace`] !== scope() ||
            ownerLabels[`${prefix}harness`] !== "network" ||
            hasOwner(ownerLabels[`${prefix}lease`] ?? "")
          )
            continue;
          networks = Object.values(details?.NetworkSettings.Networks ?? {})
            .map((network) => network.NetworkID)
            .filter((id) => idPattern.test(id));
        }
        await dockerCommand(
          container.owner === "legacy"
            ? ["rm", container.id]
            : ["rm", "--force", container.id],
          AbortSignal.timeout(10000),
        );
        removed++;
        for (const id of networks) {
          try {
            const [network] = JSON.parse(
              await dockerCommand(
                ["network", "inspect", id],
                AbortSignal.timeout(10000),
              ),
            ) as {
              Labels: Record<string, string> | null;
              Containers: Record<string, unknown> | null;
            }[];
            if (
              network &&
              !Object.keys(network.Containers ?? {}).length &&
              ["workspace", "lease", "harness", "session"].every(
                (name) =>
                  network.Labels?.[`${prefix}${name}`] ===
                  ownerLabels[`${prefix}${name}`],
              )
            )
              await dockerCommand(
                ["network", "rm", id],
                AbortSignal.timeout(10000),
              );
          } catch {
            // Docker can retain a network while another container uses its namespace.
          }
        }
      } catch (error) {
        if (
          !(error instanceof Error && /No such container/i.test(error.message))
        )
          failed++;
      }
    }
    return { removed, skipped: requested.size - removed - failed, failed };
  }
}
