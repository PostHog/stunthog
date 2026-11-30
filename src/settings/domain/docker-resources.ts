export interface DockerContainerUsage {
  id: string;
  name: string;
  state: string;
  owner: "session" | "unused" | "legacy";
  sessionId: string | null;
  harness: string | null;
  cpu: string | null;
  memory: string | null;
  disk: string | null;
}

export function canCleanContainer(container: DockerContainerUsage): boolean {
  return (
    container.owner === "unused" ||
    (container.owner === "legacy" &&
      ["exited", "dead"].includes(container.state))
  );
}

export interface DockerUsage {
  available: boolean;
  containers: DockerContainerUsage[];
}

export abstract class DockerResources {
  abstract usage(): Promise<DockerUsage>;
  abstract clean(
    ids: string[],
  ): Promise<{ removed: number; skipped: number; failed: number }>;
}
