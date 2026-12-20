export interface SquirrelArtifacts {
  readonly setupExe: string
  readonly releases: string
  readonly nupkg: string
  readonly nupkgVersion: string
}

export interface InstalledAppLayout {
  readonly installDir: string
  readonly updateExe: string
  readonly stubExe: string
  readonly versionDir: string
  readonly executablePath: string
  readonly asarPath: string
}

export function toNupkgVersion(version: string): string
export function resolveSquirrelArtifacts(root: string, version: string, arch?: string): SquirrelArtifacts
export function assertCleanInstallTarget(installDir: string): void
export function verifyInstalledApp(installDir: string, version: string): InstalledAppLayout
export function buildInstallerSmokeEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  executablePath: string,
): Record<string, string | undefined>
export function writeSanitizedStageFailure(reportFile: string | undefined, stage: string): void
export function resolveLocalAppData(): string
export function cleanupInstall(installDir: string): void
