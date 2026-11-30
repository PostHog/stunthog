import { Badge } from "@posthog/quill";
import { StatusIcon, type StatusIconName } from "./StatusIcon.js";

const states: Record<
  string,
  { label: string; icon: StatusIconName; description: string }
> = {
  queued: {
    label: "Queued",
    icon: "clock",
    description: "Waiting for an execution slot.",
  },
  running: {
    label: "Running",
    icon: "spinner",
    description: "The agent is working on the task.",
  },
  judging: {
    label: "Judging",
    icon: "spinner",
    description: "The judge is checking the session against the criteria.",
  },
  completed: {
    label: "Completed",
    icon: "check",
    description:
      "Execution and judgment finished. Check the criteria for acceptance.",
  },
  failed: {
    label: "Failed",
    icon: "error",
    description: "The agent or judge failed. Open the session for details.",
  },
  cancelled: {
    label: "Cancelled",
    icon: "cancel",
    description: "The session was stopped before completion.",
  },
};

export function statusIconName(value: string) {
  return states[value]?.icon ?? "info";
}

export function Status({ value }: { value: string }) {
  const state = states[value];

  return (
    <Badge
      variant={
        value === "completed"
          ? "success"
          : value === "failed"
            ? "destructive"
            : value === "running" || value === "judging"
              ? "info"
              : value === "queued"
                ? "warning"
                : "default"
      }
      title={state?.description}
    >
      <StatusIcon name={statusIconName(value)} />
      {state?.label ?? value}
    </Badge>
  );
}
