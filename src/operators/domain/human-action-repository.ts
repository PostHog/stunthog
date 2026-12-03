import type {
  HumanAction,
  HumanActionRequest,
  HumanActionResolution,
} from "./human-action.js";

export abstract class HumanActionRepository {
  abstract request(
    sessionId: string,
    decisionId: string,
    request: HumanActionRequest,
  ): Promise<HumanAction>;
  abstract find(id: string): Promise<HumanAction | null>;
  abstract pending(filter: {
    sessionId?: string;
    evalId?: string;
  }): Promise<HumanAction[]>;
  abstract resolve(
    id: string,
    resolution: HumanActionResolution,
  ): Promise<HumanAction>;
  abstract cancelPending(sessionId: string, reason: string): Promise<void>;
  abstract cancelInactive(): Promise<void>;
}
