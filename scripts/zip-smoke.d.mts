export interface UnpackedAppLayout {
  readonly appDir: string
  readonly executablePath: string
  readonly asarPath: string
}

export function resolveZipArchive(root: string, version: string, arch?: string): string
export function verifyUnpackedApp(extractDir: string): UnpackedAppLayout
export function buildZipSmokeEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  executablePath: string,
): Record<string, string | undefined>
