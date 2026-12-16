export interface AntigravityTestSummary {
    tests: number;
    pass: number;
    fail: number;
    skipped: number;
}

export interface AntigravityTestVerdict {
    ok: boolean;
    reason: "ok" | "nonzero-exit" | "unparseable-summary" | "zero-tests" | "failed-tests" | "all-skipped" | "zero-pass";
    summary: AntigravityTestSummary | null;
}

export const EXACT_SUITES: Set<string>;
export function listMissingExactSuites(rootDir?: string): string[];
export function discoverAntigravitySuites(rootDir?: string): string[];
export function supportsNativeTypeStripping(env?: NodeJS.ProcessEnv): boolean;
export function buildAntigravityTestArgs(suites: string[], env?: NodeJS.ProcessEnv): string[];
export function verifyAntigravityTestSummary(output: string, exitCode?: number): AntigravityTestVerdict;
