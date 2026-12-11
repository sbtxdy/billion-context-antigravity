interface HygieneViolation {
    check: string;
    file: string;
    message: string;
    line?: number;
    ref?: string;
}

export function checkTextEncodings(repoRoot: string): {
    checkedFiles: number;
    violations: HygieneViolation[];
};

export function checkDocPathRefs(repoRoot: string): {
    checkedDocs: number;
    checkedRefs: number;
    violations: HygieneViolation[];
};

export function checkDocNpmScripts(repoRoot: string): {
    checkedDocs: number;
    checkedScripts: number;
    violations: HygieneViolation[];
};

export function checkRootLayoutAndLicenses(repoRoot: string): {
    checkedTopEntries: number;
    violations: HygieneViolation[];
};

export function checkForbiddenTrackedArtifacts(repoRoot: string): {
    checkedTrackedFiles: number;
    violations: HygieneViolation[];
};

export function checkArchitectureBoundaries(repoRoot: string): {
    violations: HygieneViolation[];
};

export function checkRepoHygiene(repoRoot: string): {
    ok: boolean;
    checkedFiles: number;
    checkedRefs: number;
    checkedScripts: number;
    violations: HygieneViolation[];
};
