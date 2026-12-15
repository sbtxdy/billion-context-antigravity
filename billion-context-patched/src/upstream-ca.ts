// #3776 sub-defect 2: CA trust material for bili's OWN outbound upstream fetch.
// Node's default TLS trust may omit the OS certificate store, so a security-software MITM root
// (Kaspersky / corporate DLP) installed in the Windows/Mac store can be untrusted and
// every request dies with SELF_SIGNED_CERT_IN_CHAIN (#3773). network.caFile /
// BILI_CA_FILE points at that vendor's PEM; we MERGE it with Node's effective trust
// so all other upstreams keep working. When unset we return undefined and
// the dispatcher uses Node's default trust byte-for-byte (no connect override).

import { readFileSync, statSync } from "node:fs";
import * as tls from "node:tls";
import { log as loggerLog } from "./logger.js";
import { upstreamCaFile } from "./knobs.js";

const IDENTITY_TTL_MS = 30_000;
let lastStatAt = 0;
let lastIdentity = "none";
let cacheKey: string | null = null;
let cacheValue: string[] | undefined;

function readPem(path: string): string[] {
    try {
        return [readFileSync(path, "utf8")];
    } catch (err) {
        loggerLog("warn", `[upstream-ca] CA file ${path} unreadable (${(err as Error).message}); ignoring — upstream TLS falls back to whatever else is trusted`);
        return [];
    }
}

/** Stable identity of the configured extra-CA material ("none" when unset),
 *  TTL-cached so a statSync happens at most once per IDENTITY_TTL_MS even on the
 *  hot fetch path. Used both as the dispatcher cache-key discriminator and as the
 *  PEM rebuild trigger, so a rotated CA file is picked up without a restart. */
export function upstreamCaIdentity(now = Date.now()): string {
    const caFile = upstreamCaFile();
    if (!caFile) {
        lastIdentity = "none";
        return "none";
    }
    // Throttle file-change probes only for the same configured path. A live
    // config switch must not reuse the previous file's dispatcher/trust cache.
    if (now - lastStatAt < IDENTITY_TTL_MS && lastIdentity.startsWith(`${caFile}\u0000`)) return lastIdentity;
    let mtimeMs = 0;
    try { mtimeMs = statSync(caFile).mtimeMs; } catch { /* missing file => mtime 0 */ }
    lastIdentity = `${caFile}\u0000${mtimeMs}`;
    lastStatAt = now;
    return lastIdentity;
}

function mergeUniqueCerts(...lists: ReadonlyArray<readonly string[]>): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const list of lists) {
        for (const cert of list) {
            if (cert && !seen.has(cert)) {
                seen.add(cert);
                out.push(cert);
            }
        }
    }
    return out;
}

function readDefaultCaCerts(): string[] {
    if (typeof tls.getCACertificates === "function") {
        try {
            return [...tls.getCACertificates("default")];
        } catch {
            // Older/restricted runtimes fall back to bundled roots.
        }
    }
    return [...tls.rootCertificates];
}

function readSystemCaCerts(): string[] {
    if (typeof tls.getCACertificates !== "function") return [];
    try {
        return [...tls.getCACertificates("system")];
    } catch {
        return [];
    }
}

/** Merged CA list (Node's effective trust + OS system roots + NODE_EXTRA_CA_CERTS +
 *  network.caFile) for bili's own fetch. When no caFile is configured, Windows
 *  (and Node 22.15+ runtimes exposing `tls.getCACertificates("system")`) still
 *  auto-merges system roots with `"default"` so enterprise/proxy CAs in the OS
 *  store work without manual caFile wiring; older Node versions degrade cleanly
 *  to undefined (Node's built-in trust unchanged). */
export function upstreamExtraCa(): string[] | undefined {
    const identity = upstreamCaIdentity();
    if (cacheKey === identity) return cacheValue;
    if (identity === "none") {
        let merged: string[] | undefined;
        if (process.platform === "win32" || typeof tls.getCACertificates === "function") {
            const systemCerts = readSystemCaCerts();
            if (systemCerts.length > 0) {
                const defaultCerts = readDefaultCaCerts();
                const nodeExtra = process.env["NODE_EXTRA_CA_CERTS"];
                const extraCerts = nodeExtra ? readPem(nodeExtra) : [];
                merged = mergeUniqueCerts(defaultCerts, systemCerts, extraCerts);
            }
        }
        cacheKey = identity;
        cacheValue = merged;
        return merged;
    }
    const defaultCerts = readDefaultCaCerts();
    const systemCerts = readSystemCaCerts();
    const nodeExtra = process.env["NODE_EXTRA_CA_CERTS"];
    // Node treats NODE_EXTRA_CA_CERTS as ONE file path — no list separator on any
    // platform (verified against Node 22: the whole value is loaded as a single
    // file, multi-cert files carry several PEM blocks). Mirror that exactly so
    // the merge trusts precisely what Node would already have trusted.
    const extraCerts = nodeExtra ? readPem(nodeExtra) : [];
    const caFile = upstreamCaFile();
    const fileCerts = caFile ? readPem(caFile) : [];
    const merged = mergeUniqueCerts(defaultCerts, systemCerts, extraCerts, fileCerts);
    cacheKey = identity;
    cacheValue = merged;
    loggerLog("info", `[upstream-ca] upstream TLS trust extended with ${caFile} (${merged.length} certs total)`);
    return merged;
}

export function _resetUpstreamCaForTest(): void {
    lastStatAt = 0;
    lastIdentity = "none";
    cacheKey = null;
    cacheValue = undefined;
}
