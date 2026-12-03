import type { NetworkInterceptionRule } from "../../catalog/domain/network-interception.js";
import type { EvaluationData } from "../../evaluations/domain/evaluation.js";

import type { ModelSettingsData } from "../../evaluations/domain/model-settings.js";
import type { BackgroundEntry, TraceEdit } from "./trace-edit.js";

export interface EditedSessionStart {
  settings: ModelSettingsData;
  task: string;
  background: BackgroundEntry[];
  label: string;
  change: string;
  field: TraceEdit["field"];
  workspace: "initial" | "empty";
}

export interface ExecutionSnapshot {
  experimentArm?: { id: string; name: string; position: number };
  agentSettings?: ModelSettingsData;
  editedStart?: {
    label: string;
    change?: string;
    field?: TraceEdit["field"];
    fingerprint: string;
    hasBackground: boolean;
    workspace: "initial" | "empty";
  };
  promptCheckpoint?: ModelSettingsData;
  evaluation: EvaluationData;
  environment: {
    title: string;
    workspacePath: string | null;
    repositoryUrl: string | null;
    restoredImage?: string;
    executionMode: "local" | "docker";
    dockerfilePath: string | null;
    dockerfileContent: string | null;
    networkInterceptions?: NetworkInterceptionRule[];
  } | null;
  persona: { title: string; description: string } | null;
  operator?: {
    persona: { title: string; description: string };
    model: string;
    allowHumanActions?: boolean;
  } | null;
  skills: { title: string; content: string }[];
  mcps: {
    id?: string;
    title: string;
    url?: string | null;
    command: string;
    arguments: string[];
  }[];
  // Judge resources. Sessions saved before judge resources existed omit these fields.
  judgeSkills?: { title: string; content: string }[];
  // Judge MCP entries saved without allowedTools expose no tools.
  judgeMcps?: {
    title: string;
    url?: string | null;
    command: string;
    arguments: string[];
    allowedTools?: string[];
  }[];
}
