export abstract class OperatorModels {
  abstract list(): Promise<{ id: string; name: string }[]>;
}
