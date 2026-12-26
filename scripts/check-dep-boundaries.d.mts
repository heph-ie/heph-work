export interface PackageManifest {
  name?: string
  /** Workspace-relative package directory, e.g. "plugins/dsh-compat". */
  path?: string
  /** Set when the manifest JSON could not be parsed. */
  error?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

export interface SourceEntry {
  packageName: string
  /** Workspace-relative file path, e.g. "packages/store/src/db.ts". */
  filePath: string
  text: string
}

export interface CliResult {
  code: number
  message: string
}

/**
 * Returns violations of the DSH isolation boundary across workspace
 * manifests, in manifest order. Format: "<consumer> -> <dep>".
 */
export function checkDependencyBoundaries(
  manifests: PackageManifest[],
): string[]

/**
 * Returns source-level import violations. Format:
 * "<packageName>: <filePath> imports <specifier>".
 */
export function checkSourceImports(entries: SourceEntry[]): string[]

/**
 * Reads all workspace package manifests (package.json files directly under
 * packages/, plugins/, and apps/).
 */
export function collectWorkspaceManifests(rootDir: string): PackageManifest[]

/**
 * Collects source files of packages/* and non-compat plugins/* for
 * checkSourceImports (plugins/dsh-compat is skipped).
 */
export function collectSourceEntries(rootDir: string): SourceEntry[]

/** CLI entry returning the process exit code instead of exiting. */
export function runCli(argv?: string[], rootDir?: string): CliResult

export function main(): number
