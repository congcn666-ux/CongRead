export interface LifecycleModes {
  readonly upgrade: boolean
  readonly reinstall: boolean
}

export function parseLifecycleModes(args: readonly string[]): LifecycleModes
export function buildLifecycleEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  executablePath: string,
  appDataRoot: string,
): Record<string, string | undefined>
