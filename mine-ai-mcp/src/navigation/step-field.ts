export interface StepField {
  readonly costAt: (x: number, y: number, z: number) => number;
  readonly fingerprint: string;
}

export type StepFieldProvider = () => StepField | null;
