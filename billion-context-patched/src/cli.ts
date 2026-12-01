#!/usr/bin/env node
/**
 * `bili` — billion-context proxy CLI (Antigravity Edition).
 */
import { loadOptions, ensureConfigTemplate } from "./config.js";
import { startServer } from "./server.js";
import { ensureSqliteEngine } from "./storage/engine-bootstrap.js";
import { recordEngineBootstrap } from "./storage/runtime-status.js";
import { configFile as defaultConfigFile, checkNamedConfigRef } from "./paths.js";
import { hydrateResignPending } from "./apig-resign.js";
import { hydrateRolloutIdentity } from "./rollout.js";
import { hydrateAffinityUnified } from "./affinity-persist.js";
import { resolveProxy } from "./upstream-proxy.js";
import { exportSession } from "./export.js";
import { runSessionsCommand, runStorageGcCommand } from "./storage-maintenance.js";
import { runStorageBackupCommand, runStorageRepairCommand } from "./storage-backup-repair.js";
import { renderJson, renderText, runDiff } from "./acp-cache-diff.js";
import { VERSION, BUILD_COMMIT } from "./version.js";

const HELP = `bili ${VERSION} — billion-context proxy (Antigravity)

Usage:
  bili [start] [options]           start the proxy (default: reads ${defaultConfigFile()})
  bili export [session] [--full]   list sessions / export one as a Markdown handoff
  bili sessions ls|rm|archive|restore|foreign-blocks [id]
  bili storage gc|backup|repair    manage local SQLite session storage
  bili acp-cache diff <dir>        offline prefix-diff attribution over ACP_DUMP_BODY dumps
  bili --version                   print version
  bili --help                      show this help

Options (override config file / env):
  -F <url>                         upstream proxy to forward through (http://host:port)
  --port <N>                       listen port (default 8787)
  --host <ADDR>                    listen host (default 127.0.0.1)
  -c, --config <NAME|FILE>         config to use (default: XDG location)
  --debug                          verbose logging
  --passthrough                    forward without compression
  --no-passthrough                 force compression on (overrides config)
  --no-auto-update                 accepted for compatibility (auto-update is always off)

Docs: https://github.com/ranxianglei/billion-context
`;

type Parsed = {
    command: "start" | "help" | "version" | "export" | "acp-cache" | "sessions" | "storage";
    overrides: Record<string, string | undefined>;
    exportSelector?: string;
    exportOutput?: string;
    exportFull?: boolean;
    exportJsonl?: boolean;
    acpCacheDir?: string;
    acpCacheLog?: string;
    acpCacheNoLog?: boolean;
    acpCacheSession?: string;
    sessionsSub?: "ls" | "rm" | "archive" | "restore" | "foreign-blocks";
    sessionsTarget?: string;
    sessionsNoVacuum?: boolean;
    sessionsApply?: boolean;
    sessionsRestoreTarget?: string;
    storageDays?: number;
    storageVacuum?: "full" | "incremental";
    storageDryRun?: boolean;
    storageSub?: "gc" | "backup" | "repair";
    storageKeep?: number;
    storageFrom?: string;
    jsonOutput?: boolean;
};

export function parseArgs(argv: string[]): Parsed {
    const overrides: Record<string, string | undefined> = {};
    let command: Parsed["command"] = "start";
    const positional: string[] = [];
    let exportSelector: string | undefined;
    let exportOutput: string | undefined;
    let exportFull = false;
    let exportJsonl = false;
    let acpCacheDir: string | undefined;
    let acpCacheLog: string | undefined;
    let acpCacheNoLog = false;
    let acpCacheSession: string | undefined;
    let sessionsSub: Parsed["sessionsSub"];
    let sessionsTarget: string | undefined;
    let sessionsNoVacuum = false;
    let sessionsApply = false;
    let sessionsRestoreTarget: string | undefined;
    let storageDays: number | undefined;
    let storageVacuum: Parsed["storageVacuum"];
    let storageDryRun = false;
    let storageSub: Parsed["storageSub"];
    let storageKeep: number | undefined;
    let storageFrom: string | undefined;
    let jsonOutput = false;

    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]!;
        switch (a) {
            case "--help":
            case "-h":
                command = "help";
                break;
            case "--version":
            case "-V":
                command = "version";
                break;
            case "--debug":
                overrides.ACP_DEBUG = "1";
                break;
            case "--no-auto-update":
                overrides.ACP_AUTO_UPDATE = "0";
                break;
            case "--passthrough":
                overrides.ACP_PASSTHROUGH = "1";
                break;
            case "--no-passthrough":
                overrides.ACP_PASSTHROUGH = "0";
                break;
            case "--full":
                exportFull = true;
                break;
            case "--jsonl":
                exportJsonl = true;
                break;
            case "--output": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                exportOutput = val;
                break;
            }
            case "--json":
                jsonOutput = true;
                break;
            case "--no-vacuum":
                sessionsNoVacuum = true;
                break;
            case "--apply":
                sessionsApply = true;
                break;
            case "--restore": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value (<sessionId>:<blockId>)`);
                    process.exit(2);
                }
                sessionsRestoreTarget = val;
                break;
            }
            case "--dry-run":
                storageDryRun = true;
                break;
            case "--days": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                const n = Number(val);
                if (!Number.isInteger(n) || n < 0) {
                    console.error(`bili: --days expects a non-negative integer (got "${val}")`);
                    process.exit(2);
                }
                storageDays = n;
                break;
            }
            case "--vacuum": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                if (val !== "full" && val !== "incremental") {
                    console.error(`bili: --vacuum expects full or incremental (got "${val}")`);
                    process.exit(2);
                }
                storageVacuum = val as "full" | "incremental";
                break;
            }
            case "--keep": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                const n = Number(val);
                if (!Number.isInteger(n) || n < 1) {
                    console.error(`bili: --keep expects a positive integer (got "${val}")`);
                    process.exit(2);
                }
                storageKeep = n;
                break;
            }
            case "--from": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value (<backup.db>)`);
                    process.exit(2);
                }
                storageFrom = val;
                break;
            }
            case "--no-log":
                acpCacheNoLog = true;
                break;
            case "--log": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                acpCacheLog = val;
                break;
            }
            case "--session": {
                const val = argv[++i];
                if (val === undefined) {
                    console.error(`bili: ${a} requires a value`);
                    process.exit(2);
                }
                acpCacheSession = val;
                break;
            }
            case "-F":
            case "-c":
            case "--port":
            case "--host":
            case "--config": {
                const val = argv[++i];
                if (val === undefined || val.length === 0) {
                    console.error(`bili: ${a} requires a non-empty value`);
                    process.exit(2);
                }
                if (a === "--port") overrides.ACP_PORT = val;
                else if (a === "--host") overrides.ACP_HOST = val;
                else if (a === "--config" || a === "-c") overrides.BILI_CONFIG_FILE = val;
                else if (a === "-F") overrides.BILI_UPSTREAM_PROXY = val;
                break;
            }
            default:
                if (a.startsWith("--")) {
                    const eq = a.indexOf("=");
                    if (eq > 0) {
                        argv.splice(i, 1, a.slice(0, eq), a.slice(eq + 1));
                        i--;
                        break;
                    }
                    console.error(`bili: unknown option ${a}`);
                    process.exit(2);
                }
                positional.push(a);
        }
    }

    const informational = command === "help" || command === "version";
    if (!informational && positional.length > 0) {
        const cmd = positional[0]!;
        if (cmd === "start") {
            command = "start";
        } else if (cmd === "export") {
            command = "export";
            exportSelector = positional[1];
        } else if (cmd === "acp-cache") {
            command = "acp-cache";
            const action = positional[1];
            if (action !== "diff") {
                console.error(`bili acp-cache: unknown action "${action ?? ""}" (try "bili acp-cache diff <dump-dir>")`);
                process.exit(2);
            }
            acpCacheDir = positional[2];
            if (!acpCacheDir) {
                console.error("bili acp-cache diff: dump-dir is required");
                process.exit(2);
            }
        } else if (cmd === "sessions") {
            command = "sessions";
            const sub = positional[1];
            if (sub === "ls" || sub === "foreign-blocks") {
                sessionsSub = sub;
            } else if (sub === "rm" || sub === "archive" || sub === "restore") {
                sessionsSub = sub;
                sessionsTarget = positional[2];
                if (sessionsTarget === undefined) {
                    console.error(`bili sessions ${sub}: <id> is required (try "bili sessions ${sub} <session-id>")`);
                    process.exit(2);
                }
            } else {
                console.error(`bili sessions: unknown action "${sub ?? ""}" (try "bili sessions ls|rm|archive|restore|foreign-blocks")`);
                process.exit(2);
            }
        } else if (cmd === "storage") {
            command = "storage";
            const sub = positional[1];
            if (sub !== "gc" && sub !== "backup" && sub !== "repair") {
                console.error(`bili storage: unknown action "${sub ?? ""}" (try "bili storage gc|backup|repair")`);
                process.exit(2);
            }
            storageSub = sub as Parsed["storageSub"];
        } else {
            console.error(`bili: unknown command "${cmd}" (try "bili --help")`);
            process.exit(2);
        }
    }

    return { command, overrides, exportSelector, exportOutput, exportFull, exportJsonl, acpCacheDir, acpCacheLog, acpCacheNoLog, acpCacheSession, sessionsSub, sessionsTarget, sessionsNoVacuum, sessionsApply, sessionsRestoreTarget, storageDays, storageVacuum, storageDryRun, storageSub, storageKeep, storageFrom, jsonOutput };
}

export async function main(): Promise<void> {
    const { command, overrides, exportSelector, exportOutput, exportFull, exportJsonl, acpCacheDir, acpCacheLog, acpCacheNoLog, acpCacheSession, sessionsSub, sessionsTarget, sessionsNoVacuum, sessionsApply, sessionsRestoreTarget, storageDays, storageVacuum, storageDryRun, storageSub, storageKeep, storageFrom, jsonOutput } = parseArgs(process.argv.slice(2));
    const configRef = overrides.BILI_CONFIG_FILE ?? process.env.BILI_CONFIG_FILE;
    if (configRef && command !== "help" && command !== "version") {
        const configErr = checkNamedConfigRef(configRef);
        if (configErr) {
            console.error(configErr);
            process.exit(2);
        }
    }
    if (command === "help") {
        process.stdout.write(HELP);
        return;
    }
    if (command === "version") {
        process.stdout.write(`${VERSION} (${BUILD_COMMIT})\n`);
        return;
    }
    if (command === "acp-cache") {
        try {
            const report = await runDiff(acpCacheDir!, { logFile: acpCacheLog, noLog: acpCacheNoLog, session: acpCacheSession });
            process.stdout.write(jsonOutput ? renderJson(report) : renderText(report));
        } catch (error) {
            console.error(`bili acp-cache: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
        }
        return;
    }
    if (command === "export") {
        for (const [k, v] of Object.entries(overrides)) {
            if (v !== undefined) process.env[k] = v;
        }
        try {
            const text = await exportSession(exportSelector, { output: exportOutput, full: exportFull, jsonl: exportJsonl });
            process.stdout.write(text + "\n");
        } catch (error) {
            console.error(`bili export: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
        }
        return;
    }
    if (command === "sessions" || command === "storage") {
        for (const [k, v] of Object.entries(overrides)) {
            if (v !== undefined) process.env[k] = v;
        }
        try {
            const r = command === "sessions"
                ? await runSessionsCommand({ sub: sessionsSub!, target: sessionsTarget, json: jsonOutput, noVacuum: sessionsNoVacuum, apply: sessionsApply, restoreTarget: sessionsRestoreTarget })
                : storageSub === "backup"
                    ? await runStorageBackupCommand({ keep: storageKeep, json: jsonOutput })
                    : storageSub === "repair"
                        ? await runStorageRepairCommand({ from: storageFrom, json: jsonOutput })
                        : await runStorageGcCommand({ days: storageDays, vacuum: storageVacuum, dryRun: storageDryRun, json: jsonOutput });
            process.stdout.write(r.text);
            if (r.code !== 0) process.exit(r.code);
        } catch (error) {
            console.error(`bili ${command}: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
        }
        return;
    }

    for (const [k, v] of Object.entries(overrides)) {
        if (v !== undefined) process.env[k] = v;
    }

    ensureConfigTemplate();
    const opts = loadOptions();
    const bootstrapOutcome = await ensureSqliteEngine({
        resolveProxy: (url) => resolveProxy(opts.routes, opts.proxy, url, opts.proxyFallback),
    });
    recordEngineBootstrap(bootstrapOutcome);
    await startServer(opts);

    void hydrateResignPending();
    void hydrateRolloutIdentity();
    void hydrateAffinityUnified();
}
