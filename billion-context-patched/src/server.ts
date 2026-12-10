import http from "node:http";
import fs from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { createCore, type CompressionCore, type Config } from "acp-kernel";
import type { ProxyOptions } from "./config.js";
export type { ProxyOptions } from "./config.js";
import { withExitDeadline } from "./exit-deadline.js";
import { resolveMessageTimestamps } from "./config.js";
import { loadRegistry } from "./registry.js";
import { upstreamTimeoutMs } from "./fetch-util.js";
import { buildProxyFailureResponse, isExpectedFailFast } from "./upstream-fail.js";
import { maskHostPortForLog, setMaskHostsEnabled, maskUrlsInText } from "./log-mask.js";
import { listSessions, peekSession, initSessions, flushAllSessions, closeSessionStorage, totalInFlight } from "./session.js";
import { decideEaddrinuse, eaddrinuseExitCode, isPortBusyError, postBindCanLadder, UPGRADE_REPLACEMENT_ENV, type FailFastReason } from "./listen-policy.js";
import { VERSION } from "./version.js";
import { gcConfigFromEnv, gcSessionFiles } from "./session-gc.js";
import { getStore, setGlobalSessionCommitListener } from "./persist.js";
import { log as loggerLog, logSyncOnExit, configureLogger, closeLogger, isStreamWriteError, isBenignSocketRaceError, muteStderrLeg, onFileLegLive, shouldMuteStderrLegAfterFileLive, logTimestamp } from "./logger.js";
import { kernelWarnSink } from "./kernel-warn-channel.js";
import { configureLogRetention } from "./log-retention.js";
import { configFile, defaultLogFile, sessionsDir, stateDir } from "./paths.js";
import { atomicWriteInstanceFile, clearProxyInstanceFile, classifySameLanePeer, entryShape, findPresentUnverifiedSameLaneTwin, findSameLanePredecessor, findVerifiedSameLaneTwin, isPidAlive, listInstances, markPortReleased, probePid, readProxyInstanceFile, registerInstanceAndWarn, resolveOwnFingerprint, sameInstanceShape, SPAWN_FINGERPRINT_ENV, unregisterInstance, warnOnNewPeers, writeSpawnPortLog, type InstanceShape, type PidProbe, type ProxyInstanceFile, type SameLanePeer } from "./instance.js";
import { createServedMarkerWriter, peerStillContests, processStartMs, reapStaleWriterMarkers, writerMarkerDir, type ServedMarkerWriter } from "./served-markers.js";
import { recordSplitBrainContest, registerSplitBrainEvidenceCheck } from "./storage/runtime-status.js";
import { holderProbeOrigin, mayClobberPointer, probeHolderForHint, probeOwnerInfo, resolvePortClaim, verifyEntryOwnsPort } from "./port-owner.js";
import { armEventLoopWatchdog } from "./event-loop-watchdog.js";
import { gcDumpDirsAtBoot } from "./state-gc.js";
import { tcpConnectable } from "./liveness.js";
import { reconcileDerivedLineage } from "./fork-adoption.js";
import { flushPrefixAffinity, hydratePrefixAffinity } from "./affinity-persist.js";
import { flushSafetyMonitor, hydrateSafetyMonitor } from "./safety-monitor.js";
import { flushTtlCalibration, hydrateTtlCalibration } from "./ttl-calibration.js";
import { setSimhashAdoptionEnabled } from "./prefix-affinity.js";
import { isLoopbackAddress } from "./util.js";
import { tunnelAllowlistFromEnv } from "./tunnel-guard.js";
import { captureRestartConfigSnapshot, handleAdminRoute } from "./server/admin.js";
import { handle, type RequestEnv } from "./server/handle.js";
import { bodyDumpEnabled } from "./server/observability.js";
import { armRequestWatchdog } from "./server/request-liveness.js";
import {
    clientErrorBackstopMs as knobClientErrorBackstopMs,
    exposureLogIntervalMs as knobExposureLogIntervalMs,
    keepAliveTimeoutMs as knobKeepAliveTimeoutMs,
    logRetentionPolicy as knobLogRetentionPolicy,
    postResponseLingerMs as knobPostResponseLingerMs,
} from "./knobs.js";
import { LAUNCHER_MODEL_WINDOWS, LAUNCHER_MODEL_MAX_OUTPUTS } from "./server/context-window.js";

function isVersionNewer(candidate: string, current: string): boolean {
    const parse = (v: string) => v.replace(/^v/, "").split("-")[0]!.split(".").map((n) => Number(n) || 0);
    const a = parse(candidate), b = parse(current);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
    }
    return false;
}

/** #2895: per-server force-close handle attached to every startServer()
 *  instance (see restartForceCloseOf). Destroys the sockets still tracked in
 *  that instance's conn ledger — CONNECT tunnels (MITM + blind) and claimed
 *  upgrades leave HTTP-parser tracking when taken over, yet still count
 *  against the net.Server connection count, so closeAllConnections() alone
 *  could never fire the close callback and the self-restart handover always
 *  aborted as "connections stuck" under HTTPS_PROXY/MITM setups. */
const RESTART_FORCE_CLOSE_KEY = Symbol.for("billion-context.restart.forceClose");

type RestartCapableServer = http.Server & { [RESTART_FORCE_CLOSE_KEY]?: () => number };

/** The per-server force-close seam attached by startServer(); undefined for
 *  plain http.Server instances (tests, foreign servers). */
export function restartForceCloseOf(server: http.Server): (() => number) | undefined {
    return (server as RestartCapableServer)[RESTART_FORCE_CLOSE_KEY];
}

/** #3278: the pre-traffic half of startServer() — everything that runs before
 *  a socket exists (tee logger, kernel core, instance identity, watcher seed,
 *  session reload / lineage reconcile / GC timer, registry prefetch, admin ctx).
 *  The HTTP listener is ONE consumer of this context; the in-process inline
 *  engine (#3278) builds the SAME context without a socket, so both lanes share
 *  identical session/persist/logger setup. */
interface EngineContext {
    opts: ProxyOptions;
    core: CompressionCore;
    config: Config;
    log: (level: string, msg: string) => void;
    instanceId: string;
    instanceStartedAt: number;
    proxyWatchers: Set<number>;
    /** #3544: heartbeat opt-in liveness proof per watched pid (see watcherIsDead). */
    watcherLastSeen: Map<number, number>;
    initialWatcherPid: number | null;
    /** #3544: shutdown seam wired by startServer (admin POST /__bili/shutdown → rotation). */
    lifecycleHooks: { requestShutdown?: (reason: string) => void };
    /** #2941 health gate — the owning lane flips this once ITS announce step is done. */
    markBootReady(): void;
    bootReady(): boolean;
    adminCtx: Parameters<typeof handleAdminRoute>[2];
}

export async function createEngineContext(opts: ProxyOptions): Promise<EngineContext> {
    // Resolve the private-log retention policy BEFORE the logger opens a file:
    // this is the acyclic startup boundary (config.ts + knobs.ts import logger.ts,
    // so the logger can never read them itself). Env > config file > default.
    configureLogRetention(knobLogRetentionPolicy());
    // Configure the tee logger (file + stderr) BEFORE any logging so the very
    // first line (persist status) lands in the file too.
    const filePath = configureLogger(opts.logFile ?? defaultLogFile());
    // #2864: launcher-spawned children have stderr redirected to
    // %TEMP%/bili-proxy-<port>.log (raw append fd, no rotation) — with the
    // file leg live that pipe is a pure unbounded duplicate of bili.log
    // (31.7MB/5 days observed, other sessions' traces included). Mute it:
    // the port log degrades to a pre-logger crash sink only. #3857: the
    // decision waits for the file leg to be PROVEN live (onFileLegLive) —
    // liveness means the first byte was DELIVERED, not merely opened: on win32
    // (observed node 22) some paths hand out an fd whose writes then always
    // fail, and at startup the stream is only pending anyway; deciding on
    // either muted stderr over a dead leg and every line vanished with zero
    // trace. #5012: the same reasoning extends beyond launcher children to ANY
    // non-terminal stderr — a host that spawns bili and captures stderr into a
    // buffer without draining it fills the ~64KB pipe; Node pipe writes are
    // blocking and a full pipe NEVER emits an error event, so the proxy's
    // event loop wedged mid-write: no crash, no error line, silent file leg,
    // the "App frozen" symptom class. A terminal (isTTY) drains by design and
    // keeps the tee; everything else gets the durable bili.log only (a dead
    // file leg still restores the stderr fallback, warnReopenFailed).
    if (shouldMuteStderrLegAfterFileLive(Boolean(process.env.BILI_LAUNCH_TOKEN?.trim()), process.stderr.isTTY)) {
        onFileLegLive(() => muteStderrLeg());
    }
    // #4313 toggle (PR #5236): resolved ONCE per instance — stamping/rendering
    // are baked into the pipeline nodes, so changing the flag needs a restart.
    // #7791: the kernel's own diagnostics must not reach a terminal through a raw
    // console call — the sink decides per lane (inline lanes are embedded in a
    // host TUI; this lane's stderr legs are the logger's business).
    const core = createCore({
        ...(resolveMessageTimestamps(opts.compress) ? { timestamps: true } : {}),
        ...kernelWarnSink("server"),
    });
    const config: Config = opts.kernelConfig;
    const log = (level: string, msg: string) => logMsg(opts, level, msg);
    // #300: per-server identity stamped into the x-bili-hop marker on outbound
    // forwards. Per-server (not module-level) so two servers in one process
    // (tests) are distinct instances; a restart changing the id is harmless
    // (the chain check only compares against the other running instance).
    const instanceId = randomUUID();
    const instanceStartedAt = Date.now();
    // #2941: the bind happens BEFORE announceListening writes this instance's
    // identity files (pointer + registry entry), and the health route is
    // stateless — so between bind and registration a probe sees "healthy" for
    // an instance no discovery pass can find, and a concurrent same-lane
    // launcher spawns a duplicate instead of attaching or waiting. The health
    // endpoint reports not-ready until registration completes.
    let bootReady = false;
    // #7 (shared stable-port proxy): the parent-gone watchdog watches a SET of
    // pids, not one. The spawning hook seeds it via BILI_PARENT_PID; every
    // ATTACHING session (POST /__bili/watcher) adds its claude host, so a
    // proxy shared across sessions dies when the LAST owner exits — not when
    // the first spawner does. Per-server like instanceId above; armed here
    // (before listen) so a racing first registration can never observe an
    // unarmed watchdog.
    const parentWatchPid = Number.parseInt(process.env.BILI_PARENT_PID ?? "", 10);
    const initialWatcherPid = Number.isInteger(parentWatchPid) && parentWatchPid > 0 && parentWatchPid !== process.pid ? parentWatchPid : null;
    const proxyWatchers = new Set<number>();
    if (initialWatcherPid !== null) proxyWatchers.add(initialWatcherPid);
    // #3544: last-heartbeat timestamps for watchers that opted in (hb:true on
    // POST /__bili/watcher). kill(pid,0) is an EXISTENCE check — identity-
    // blind under Windows pid reuse, where a dead owner's pid reads alive
    // forever once any new process recycles it. Heartbeat expiry is the
    // liveness proof that closes the hole; pids without a heartbeat on record
    // keep legacy kill-0-only semantics (old hosts stay compatible both ways).
    const watcherLastSeen = new Map<number, number>();
    // #3544: wired to startServer's graceful shutdown after context creation,
    // so the admin route can trigger a supervised exit (stale-proxy rotation).
    const lifecycleHooks: { requestShutdown?: (reason: string) => void } = {};
    // Reload persisted compression state before accepting traffic so sessions
    // that survived a restart keep their folded view (otherwise long sessions
    // re-send oversized raw history and hang).
    await initSessions();
    // No-degradation policy (2026-10-30): an ASYNC storage backend (mysql)
    // attaches after construction; awaiting here makes "backend never came up"
    // refuse at boot BEFORE listen() instead of surfacing on the first request
    // (the old contract was openAsync degrades-to-null + first-request failure).
    try {
        await getStore().ready();
    } catch (e) {
        log("error", `[storage] refusing to start: ${String(e)}`);
        process.exit(1);
    }
    log("info", `[persist] ${getStore().enabled ? "enabled" : "disabled"}`);
    // #2807: restore fork lineage that a restart orphaned. Every fork writes
    // metadata.derivedFromSessionId, but both adoption paths read process-local
    // state (prefixAffinity.trackedChains for the byte-prefix path, the plugin
    // register table for the derived path), so a restart leaves forked children
    // at zero blocks while their parent's ledger is on disk — and the child
    // re-sends the shared prefix raw (~1.4M tokens rejected as over-window).
    // Must run after initSessions(): the parent is resolved by session id
    // (peekSession, then the on-disk store), so it has to be resident first.
    // The plugin conversation routing table is irrelevant to this sweep.
    try {
        const adopted = await reconcileDerivedLineage(listSessions(), {
            log,
            adoptionEnabled: opts.resumeInheritance !== false,
        });
        if (adopted > 0) log("info", `[lineage-reconcile] restored fold state for ${adopted} forked session(s)`);
    } catch (e) {
        log("warn", `[lineage-reconcile] sweep failed: ${String(e)}`);
    }
    // #1082: sweep stale small session files — boot pass + periodic. Runs
    // against the disk tree, not the in-memory map: evicted/capped sessions
    // leave files behind that only a disk walk sees.
    const gcCfg = gcConfigFromEnv();
    if (getStore().enabled) {
        if (gcCfg.enabled) {
            void gcSessionFiles().catch((err) => log("warn", `[gc] sweep failed: ${String(err)}`));
        }
        // Keep the periodic tick armed so hot-enabling sessions.gc in the dashboard
        // takes effect without restarting the proxy (gcSessionFiles exits immediately when disabled).
        const gcTimer = setInterval(() => {
            void gcSessionFiles().catch((err) => log("warn", `[gc] sweep failed: ${String(err)}`));
        }, gcCfg.intervalMs);
        gcTimer.unref?.();
    }
    // #405 (silent env knobs): the tunnel allowlist is security-relevant —
    // surface it at startup so a remote-client deployment shows WHY private
    // destinations pass or fail.
    const tunnelAllowlist = tunnelAllowlistFromEnv();
    if (tunnelAllowlist.length > 0) log("info", `[tunnel] remote-client allowlist: ${tunnelAllowlist.join(", ")}`);
    if (filePath) {
        log("info", `[log] writing to ${filePath}`);
    }
    // Pre-fetch the models.dev registry in the background (non-blocking). Used
    // as the context-window source for zero-config `/p/` routes that have no
    // per-model config. A miss falls back to the prefix table + default.
    void loadRegistry();
    const bootConfigSnapshot = captureRestartConfigSnapshot();
    const adminCtx = {
        opts,
        core,
        config,
        log,
        instanceId,
        instanceStartedAt,
        proxyWatchers,
        initialWatcherPid,
        watcherLastSeen,
        bootConfigSnapshot,
        // #3544: indirect so the route can be built before startServer wires
        // the real shutdown (which lives in its closure).
        requestShutdown: (reason: string) => { lifecycleHooks.requestShutdown?.(reason); },
        bootReady: () => bootReady,
    };
    return {
        opts,
        core,
        config,
        log,
        instanceId,
        instanceStartedAt,
        proxyWatchers,
        watcherLastSeen,
        initialWatcherPid,
        lifecycleHooks,
        markBootReady: () => { bootReady = true; },
        bootReady: () => bootReady,
        adminCtx,
    };
}

export async function startServer(opts: ProxyOptions): Promise<http.Server> {
    // Same acyclic startup boundary as createEngineContext: startServer opens the
    // file leg for the watchdog and the twin exits BEFORE the engine exists, so
    // the retention policy must already be resolved here (idempotent).
    configureLogRetention(knobLogRetentionPolicy());
    const launchToken = process.env.BILI_LAUNCH_TOKEN?.trim();
    // #1225: lane identity + code fingerprint recorded into the instance file
    // so later launches can decide reuse by WHO started us and WHICH code we
    // run — not just config shape (same-version stale dist kept serving after
    // a rebuild; different clients cross-wrote one shared proxy). The digest
    // itself comes from our spawner when we have one (#4125): re-hashing under
    // our own feet diverges from every attach/rotate gate the spawner already
    // ran on the script it exec'd.
    const launcherLane = process.env.BILI_LAUNCHER_LANE?.trim() || undefined;
    const ownFingerprint = resolveOwnFingerprint(process.env[SPAWN_FINGERPRINT_ENV], process.argv[1]);
    // #3801: our config shape EXACTLY as the registration below will record
    // it — the byte-stable pair for judging whether a contended-port holder
    // is a true duplicate or a config-drifted predecessor.
    const ownShape: InstanceShape = {
        host: opts.host,
        passthrough: opts.passthrough,
        mitmDomains: opts.mitm.enabled ? [...opts.mitm.domains] : [],
        modelWindows: { ...LAUNCHER_MODEL_WINDOWS },
        modelMaxOutputs: { ...LAUNCHER_MODEL_MAX_OUTPUTS },
        // #7878: store identity joins the shape — a same-build same-lane holder
        // serving a DIFFERENT sessions dir is a drift (ladder off, coexist),
        // not a twin (yield/adopt would write our sessions into its store).
        sessionsDir: sessionsDir(),
    };
    // #4762: arm the event-loop wedge detector as EARLY as startServer runs —
    // startup phases (twin probes, engine/storage init, hydrate) carry their
    // own sync-I/O hotspots and a stderr-pipe wedge (#5012 class) can arrive
    // any time logging flows, so arming only after markBootReady left those
    // windows unwatched. configureLogger here mirrors the early-twin path
    // below (idempotent — createEngineContext re-configures the same path);
    // plugin-injection mode never calls startServer, so the host process can
    // still never trip the self-exit.
    const watchLogFile = configureLogger(opts.logFile ?? defaultLogFile());
    armEventLoopWatchdog({
        logFile: watchLogFile,
        version: VERSION,
        onSpawnFailure: (err) => logMsg(opts, "warn", `[event-loop-watchdog] could not arm (${String(err)}) — continuing unwatched (#4762)`),
    });

    // #2412 default-on age cap: one best-effort sweep of the canonical dump
    // dirs at boot — hot-path GC only runs when a dump is WRITTEN, so dumps
    // left by a long-finished capture session need this reaper to free disk
    // (idempotent; the 30 s per-dir throttle makes a contended-start double
    // visit a no-op).
    gcDumpDirsAtBoot();

    const instances = listInstances();
    /** Both pre-persistence twin exits below share this tail: createEngineContext
     *  has not run yet, so its configureLogger call has not happened either —
     *  open the file leg here (mirroring it) so the twin line lands in bili.log
     *  like the late-path twin line, gate on opts.log like every other
     *  startServer line, and drain the stream before exiting or the buffered
     *  line can be lost with the process. */
    const exitBeforePersistence = async (hint: string): Promise<never> => {
        const listenLine = `listen failed: EADDRINUSE listen EADDRINUSE: address already in use ${opts.host}:${opts.port}${hint}`;
        configureLogger(opts.logFile ?? defaultLogFile());
        logMsg(opts, "error", listenLine);
        if (launchToken !== undefined) writeSpawnPortLog(opts.port, `${logTimestamp()} [error] [v=${VERSION}] ${listenLine}`);
        await drainLoggerOnExit();
        process.exit(eaddrinuseExitCode("twin-collision"));
    };
    const earlyTwin = await findVerifiedSameLaneTwin(
        instances,
        opts.port,
        launcherLane,
        ownFingerprint,
        (entry) => sameInstanceShape(entryShape(entry), ownShape),
        (origin) => probeOwnerInfo(origin),
    );
    if (earlyTwin !== undefined) {
        // #4762: the twin verdict above rested on ONE health probe during
        // classification — a wedged zombie drains probes intermittently, so
        // re-probe at the moment of death and say which case we actually hit.
        const holderFragment = await probeHolderForHint({ origin: holderProbeOrigin(opts.host, opts.port), knownPid: earlyTwin.pid });
        await exitBeforePersistence(` — port ${opts.port} is already served by a same-build bili instance (pid ${earlyTwin.pid}, lane ${launcherLane}) — exiting before persistence initialization instead of hopping: the duplicate loses and the serving instance keeps serving; the next launch will attach to it (#4341/#3044). A spawner reads this exit as an adopt signal and attaches to the serving instance itself (#3654). ${holderFragment}.`);
    }
    // #4977: the verified path above only adopts an occupant that PROVES itself
    // healthy. The complement case — same-build twin marker whose socket still
    // accepts connections but whose health probe is silent (dying or
    // event-loop-wedged, #3654) — used to fall through into persistence init
    // and open index.db under the zombie before the listen failed EADDRINUSE
    // (two-writer window #3923/#3959). Same outcome, decided earlier: once the
    // bind proved the port busy, the late policy classified this exact registry
    // evidence and fail-fast-exited with the identical code.
    // #5018 decision (owner, 2026-10-31): option A — the early adopt-exit wins
    // over #5016's late ladder for this unstamped same-lane corner; the
    // cross-lane squatter form stays ladder-off (lane matching excludes it).
    const presentTwin = await findPresentUnverifiedSameLaneTwin(
        instances,
        opts.port,
        launcherLane,
        ownFingerprint,
        (entry) => sameInstanceShape(entryShape(entry), ownShape),
        (origin) => probeOwnerInfo(origin),
        (origin) => tcpConnectable(origin),
    );
    if (presentTwin !== undefined) {
        await exitBeforePersistence(` — port ${opts.port} is still held by a same-build bili instance (pid ${presentTwin.pid}, lane ${launcherLane}) whose health probe is silent while its socket accepts connections: it is dying or event-loop-wedged (#3654), not serving — exiting before persistence initialization instead of opening index.db under it (#3923/#3959 two-writer window); the spawner reads this exit as an adopt signal and retries once the port frees (#4811/#4977).`);
    }

    const engine = await createEngineContext(opts);
    const { core, config, log, instanceId, instanceStartedAt, proxyWatchers, watcherLastSeen, initialWatcherPid, adminCtx } = engine;
    const requestEnv: RequestEnv = { opts, core, config, log, instanceId, adminCtx };

    let shuttingDown = false;
    const scheduleShutdownSocketClose = (socket: net.Socket, rec: ConnRecord, graceMs = 250): void => {
        if (socket.destroyed) return;
        socket.end();
        const t = setTimeout(() => {
            if (!socket.destroyed) {
                rec.restartForced = true;
                socket.destroy();
            }
        }, graceMs);
        t.unref?.();
    };

    const dispatch = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
        const connRec = connRecords.get(req.socket);
        if (shuttingDown) {
            if (connRec) connRec.requests++;
            if (!res.headersSent) {
                res.writeHead(503, {
                    "content-type": "application/json",
                    "connection": "close",
                    "retry-after": "1",
                });
                res.end(JSON.stringify({
                    error: {
                        type: "server_shutting_down",
                        message: "proxy is shutting down — retry once the new instance is ready",
                        retryable: true,
                    },
                }));
            } else {
                res.end();
            }
            if (connRec) {
                res.once("finish", () => {
                    connRec.lastResponseEndAt = Date.now();
                    if (connRec.inFlight === 0) scheduleShutdownSocketClose(req.socket, connRec, 250);
                });
            }
            return;
        }
        armRequestWatchdog(req, res, log);
        if (connRec) {
            connRec.requests++;
            connRec.inFlight++;
            let reqDone = false;
            const markReqDone = (finished: boolean): void => {
                if (reqDone) return;
                reqDone = true;
                connRec.inFlight = Math.max(0, connRec.inFlight - 1);
                if (finished) connRec.lastResponseEndAt = Date.now();
                if (shuttingDown && connRec.inFlight === 0) {
                    scheduleShutdownSocketClose(req.socket, connRec, 250);
                }
            };
            res.once("finish", () => markReqDone(true));
            res.once("close", () => markReqDone(false));
        }
        try {
            await handle(req, res, requestEnv);
        } catch (err) {
            const msg = String(err);
            const e = err as { name?: string; message?: string };
            // #411: a client cancel aborts the upstream fetch via
            // res.on("close") — normal agent behavior, not a proxy failure.
            // With the client already gone it is logged as info instead of
            // feeding the context-free [error] AbortError storm.
            const clientAbort = (e?.name === "AbortError" || /abort/i.test(String(e?.message ?? ""))) && (res.destroyed || res.writableEnded);
            if (clientAbort) log("info", `client aborted mid-stream: ${msg}`);
            // #2465/#5663: classified transport deaths are already fully described on
            // one line (kind/code/errno/syscall/address/hint) — stack frames were pure
            // noise in field EHOSTUNREACH storms (305 failures × 7).
            else if (err instanceof Error && (err as Error & { biliTransportFailure?: boolean }).biliTransportFailure === true) log("error", msg);
            // #4254: a deliberate circuit-breaker fail-fast logs nothing here — the
            // throttled [warn] at the throw site is the canonical record, so one dead
            // upstream stops re-emitting a per-request [error]+stack on every round.
            else if (!isExpectedFailFast(err)) {
                // #806: cap-include the stack on hard failures — the bare message
                // gave no clue where the handler died (wedged-request forensics).
                if (err instanceof Error && err.stack) log("error", `${msg}\n${err.stack.split("\n").slice(1, 8).join("\n")}`);
                else log("error", msg);
            }
            if (!res.headersSent) {
                // #4254: shared egress builder (startServer + inline engine render
                // identically) — informative `error`, 503+Retry-After for a
                // circuit-open fail-fast, additive structured diag.
                const { status, headers, body } = buildProxyFailureResponse(msg, err);
                res.writeHead(status, headers);
                res.end(body);
            } else if (!res.writableEnded && !res.destroyed) {
                if (typeof res.destroy === "function") {
                    res.destroy(err instanceof Error ? err : new Error(msg));
                } else {
                    res.end();
                }
            }
        }
    };
    const server = http.createServer(dispatch);
    server.on("upgrade", (req, socket, _head) => {
        log("info", `[ws] rejected ${req.method} ${maskUrlsInText(req.url ?? "")} host=${req.headers.host ? maskHostPortForLog(req.headers.host) : "?"} with 426`);
        socket.on("error", () => {}); // client may vanish mid-write; don't let ECONNRESET crash the process
        const body = JSON.stringify({ error: "WebSocket upgrades are not supported; use HTTP POST" });
        socket.end(
            "HTTP/1.1 426 Upgrade Required\r\n" +
                "Connection: close\r\n" +
                "Content-Type: application/json\r\n" +
                `Content-Length: ${Buffer.byteLength(body)}\r\n` +
                "\r\n" +
                body,
        );
    });
    // #1452: explicit keep-alive idle budget. Node's implicit default is
    // 5000ms; the default here matches it exactly (zero behavior change), but
    // the knob exists so pooled clients can deliberately extend or shorten the
    // reuse window instead of guessing at Node internals.
    const keepAliveTimeoutMs = knobKeepAliveTimeoutMs();
    server.keepAliveTimeout = keepAliveTimeoutMs;
    // #1529: terminal backstop for the clientError drain path. After the bail
    // end(), a peer that never sends FIN holds the socket half-open on our
    // side indefinitely (the kat reaper keys off completed responses; Node
    // enables no SO_KEEPALIVE by default). Destroy after this much post-bail
    // silence instead. Safe against the #1452 RST signature: resume() has
    // drained the recv buffer for the whole window, so no unread residual
    // bytes ride the destroy. 0 restores hold-until-peer-death (status quo).
    const clientErrorBackstopMs = knobClientErrorBackstopMs();
    log("info", `[conn] keepAliveTimeout=${keepAliveTimeoutMs}ms clientErrorBackstop=${clientErrorBackstopMs}ms`);
    // #1714: BILI_STREAM_STALL_MS is retired (#1706 incident: a stale 400ms
    // export turned every thinking-phase silence into a false truncation).
    // The value is now ignored; name it once at startup so stale shell exports
    // announce themselves instead of silently dying.
    const retiredStallEnv = process.env.BILI_STREAM_STALL_MS;
    if (retiredStallEnv !== undefined && retiredStallEnv.trim() !== "") {
        log("warn", `[config] BILI_STREAM_STALL_MS=${retiredStallEnv} is no longer read (#1714) — ignored; upstream silence is bounded by the ${Math.round(upstreamTimeoutMs() / 60000)}-minute idle budget (BILI_UPSTREAM_TIMEOUT_MS)`);
    }
    // #1452: per-connection lifecycle ledger — turns "which side closed this
    // socket, and why" from forensic inference into one debug line per
    // connection (zero payload content). reason=destroyed means nobody ended
    // the socket deliberately: every intentional destroy path carries its own
    // dedicated log marker to correlate against.
    interface ConnRecord {
        id: number;
        kind: "tls" | "tcp";
        openedAt: number;
        requests: number;
        inFlight: number;
        lastResponseEndAt: number | null;
        errored: string | null;
        serverEndAt: number | null;
        peerFinAt: number | null;
        /** #1529: the clientError drain disposition owns this socket (idempotence guard). */
        drainArmed: boolean;
        /** #1529: performance.now() when the post-bail backstop destroyed the socket (peer never FINned). */
        backstopAt: number | null;
        /** #1982: server-side end() was called on this socket (destroySoon stamp; distinguishes it from bare destroys). */
        ended: boolean;
        /** #1982: TLS handshake completed (plain-TCP legs start true — nothing to wait for). */
        secured: boolean;
        /** #1982: the other leg of a MITM connection (raw TCP ↔ terminated TLS); null elsewhere. */
        paired: ConnRecord | null;
        /** #1982: performance.now() when the post-response linger backstop destroyed the socket (peer never FINned). */
        lingerBackstopAt: number | null;
        /** #2895: the self-restart force-close owns this socket — classify as intentional (never ABORTIVE) and bypass the post-response linger arm. */
        restartForced: boolean;
    }
    const connRecords = new Map<net.Socket, ConnRecord>();
    let connSeq = 0;
    // #1982: turn the proxy-initiated post-response close from abortive into
    // graceful. Node's destroySoon() — the Connection: close disposition in
    // resOnFinish — calls end() then destroy() on the SAME TICK (for flushed
    // responses writableFinished is already true, so destroy is not deferred),
    // while the response tail / TLS close_notify may still be unACKed in
    // flight. A kernel closing an fd with unacked send bytes (or unread recv
    // residual) answers RST instead of FIN; pooled downstream clients surface
    // it as ECONNRESET (#1982: 196 occurrences measured over two weeks on a
    // Windows downstream, two of them crashing its process).
    // Detection: end() is intercepted to stamp rec.ended — prefinish cannot be
    // used (it fires async, AFTER the same-tick destroy). The peer's close
    // signal (a TCP FIN, or a TLS close_notify that can only follow ours) is
    // proof our last byte was received+ACKed — it cannot be sent before
    // processing ours — so: intercept the destroy, resume() to drain the recv
    // side, wait for that signal, then destroy; a silent peer costs at most
    // one fd for the budget window (backstop). Plain-TCP and MITM TLS legs
    // share the same destroySoon race and get the same treatment.
    // Deliberately NOT applied to: error-driven destroys (the peer is already
    // gone — nothing left to protect), pre-handshake teardown, sockets owned
    // by the clientError drain (#1529), and bare destroys without end() (kat
    // reaper on idle sockets — empty queues, already clean).
    const installPostResponseLinger = (socket: net.Socket, rec: ConnRecord): void => {
        let armed = false;
        let armedBudgetMs = 0;
        let backstopTimer: ReturnType<typeof setTimeout> | undefined;
        const origDestroy = socket.destroy.bind(socket);
        // Node's end() overloads don't compose under .call; flatten to one
        // signature at this interception boundary (all three call shapes covered).
        // bind() is load-bearing: called unbound, Socket.end reads
        // this._writableState off undefined (crash inside destroySoon).
        const origEnd = socket.end.bind(socket) as unknown as (chunk?: string | Uint8Array, enc?: BufferEncoding, cb?: () => void) => typeof socket;
        const wrappedEnd = (chunk?: string | Uint8Array, encOrCb?: BufferEncoding | (() => void), cb?: () => void): typeof socket => {
            rec.ended = true;
            if (typeof encOrCb === "function") return origEnd(chunk, undefined, encOrCb);
            return origEnd(chunk, encOrCb, cb);
        };
        Object.defineProperty(socket, "end", { value: wrappedEnd, writable: true, configurable: true });
        const finishLinger = (why: "peer-fin" | "backstop" | "error"): void => {
            if (!armed) return;
            armed = false;
            if (backstopTimer) clearTimeout(backstopTimer);
            if (socket.destroyed) return;
            if (why === "backstop") {
                rec.lingerBackstopAt = performance.now();
                log("warn", `[conn#${rec.id}] ${rec.kind} linger backstop: no peer close signal ${armedBudgetMs}ms after post-response close — destroying (peer may see RST/ECONNRESET)`);
            } else if (why === "peer-fin") {
                log("debug", `[conn#${rec.id}] ${rec.kind} linger complete: peer close signal received — closing cleanly`);
            }
            origDestroy();
        };
        const wrappedDestroy = (err?: Error): net.Socket => {
            // #2895: the self-restart force-close owns this socket — it must cut
            // through the linger arm too: an armed backstop's budget (default
            // 5s) outruns the restart's 1s force-close grace, so a mid-linger
            // socket would survive both closeAllConnections() and the seam and
            // re-create the "connections stuck" abort (#2895 residual).
            if (rec.restartForced) {
                if (armed) {
                    armed = false;
                    if (backstopTimer) clearTimeout(backstopTimer);
                }
                return origDestroy(err);
            }
            if (armed) return socket;
            if (err || rec.errored !== null || rec.drainArmed || !rec.secured || !rec.ended || rec.lastResponseEndAt === null) {
                return origDestroy(err);
            }
            // Peer closed first: its FIN already proved delivery, so the destroy
            // is clean — and waiting for an 'end' that already fired would only
            // dead-lock into the backstop.
            if (rec.peerFinAt !== null || socket.readableEnded) {
                return origDestroy();
            }
            armed = true;
            armedBudgetMs = shuttingDown ? Math.min(knobPostResponseLingerMs(), 250) : knobPostResponseLingerMs();
            log("info", `[conn#${rec.id}] ${rec.kind} post-response close: lingering for peer close signal (budget ${armedBudgetMs}ms)`);
            // http leaves the socket paused between requests; without resume()
            // the peer's EOF would never reach us and every linger would run
            // out on the backstop. Draining also removes unread recv residual
            // (the Linux RST trigger) across the whole window.
            socket.resume();
            socket.once("end", () => finishLinger("peer-fin"));
            socket.once("error", () => finishLinger("error"));
            backstopTimer = setTimeout(() => finishLinger("backstop"), armedBudgetMs);
            backstopTimer.unref?.();
            return socket;
        };
        Object.defineProperty(socket, "destroy", { value: wrappedDestroy, writable: true, configurable: true });
    };
    server.on("connection", (socket) => {
        const rec: ConnRecord = {
            id: ++connSeq,
            kind: socket instanceof tls.TLSSocket ? "tls" : "tcp",
            openedAt: Date.now(),
            requests: 0,
            inFlight: 0,
            lastResponseEndAt: null,
            errored: null,
            serverEndAt: null,
            peerFinAt: null,
            drainArmed: false,
            backstopAt: null,
            ended: false,
            secured: !(socket instanceof tls.TLSSocket),
            paired: null,
            lingerBackstopAt: null,
            restartForced: false,
        };
        connRecords.set(socket, rec);
        if (socket instanceof tls.TLSSocket) {
            socket.once("secure", () => { rec.secured = true; });
        }
        // prefinish fires when end() fully flushes — never on destroy(). That
        // makes it the reliable "server-initiated close" marker without patching
        // the socket object. performance.now() (µs) rather than Date.now():
        // both sides routinely close within the same millisecond — the receiver
        // of a FIN reacts by ending its own side — so only sub-ms resolution
        // preserves the causal order that decides who initiated (#1452).
        // Under load the clock's effective resolution can coarsen below the
        // end→prefinish gap, so both markers may come out EQUAL. Every
        // post-response prefinish producer is causally downstream of the peer
        // FIN read (socketOnEnd → end()), so a tie means peer-fin-first or
        // indistinguishable from it — classified as peer-fin via `<=` below
        // (a strict `<` mislabeled these as server-end, #1562).
        socket.on("prefinish", () => { rec.serverEndAt = performance.now(); });
        socket.on("end", () => { rec.peerFinAt = performance.now(); });
        socket.on("error", (err) => {
            const code = (err as NodeJS.ErrnoException).code;
            rec.errored = code ?? err.message;
        });
        socket.on("close", () => {
            connRecords.delete(socket);
            const now = Date.now();
            // Node's keep-alive reaper destroys() idle sockets — no prefinish,
            // no end (measured on v22: the server side sees only close, the
            // peer gets a clean FIN). So idle-timeout keys off the response
            // budget rather than the end marker; the requests>0 guard keeps
            // request-less closes out (the reaper only arms post-response).
            const idleForBudget = rec.requests > 0 && rec.lastResponseEndAt !== null && now - rec.lastResponseEndAt >= keepAliveTimeoutMs;
            // #1982: the raw TCP leg of a MITM connection is structurally
            // destroyed by Node's TLSWrap.close() even when the TLS leg closed
            // fully gracefully — classify it by what its PAIRED tls leg did
            // instead of reporting a false abortive "destroyed".
            const pairedClean = rec.paired !== null && rec.paired.secured && rec.paired.errored === null && rec.paired.lingerBackstopAt === null;
            const reason = rec.restartForced
                ? "restart-force-close"
                : rec.backstopAt !== null
                    ? "clienterror-backstop"
                    : rec.lingerBackstopAt !== null
                        ? "linger-backstop"
                        : rec.errored
                            ? `error(${rec.errored})`
                            : rec.kind === "tcp" && rec.paired !== null
                                ? (pairedClean ? "paired-clean" : "destroyed")
                                : rec.peerFinAt !== null && (rec.serverEndAt === null || rec.peerFinAt <= rec.serverEndAt)
                                    ? "peer-fin"
                                    : idleForBudget
                                        ? "idle-timeout"
                                        : rec.serverEndAt !== null
                                            ? "server-end"
                                            : "destroyed";
            // #1982: a bare "destroyed" means nobody ended the socket and no
            // other marker explains the close — the fd went away possibly with
            // bytes still in flight, i.e. the peer may have seen RST/ECONNRESET.
            // Elevate to warn (was debug) so a downstream "RST at T" report
            // reconciles against this line directly (#1982 request 2); every
            // intentional path carries its own dedicated marker above.
            if (reason === "destroyed") {
                log("warn", `[conn#${rec.id}] ${rec.kind} closed reason=destroyed age=${now - rec.openedAt}ms reqs=${rec.requests} [ABORTIVE — peer may see RST/ECONNRESET]`);
            } else {
                log("debug", `[conn#${rec.id}] ${rec.kind} closed reason=${reason} age=${now - rec.openedAt}ms reqs=${rec.requests}`);
            }
        });
        installPostResponseLinger(socket, rec);
    });
    // #2895: force-close seam for the self-restart handover (#811). The
    // restart flow calls it right after closeAllConnections(), once in-flight
    // has hit zero: everything still in the ledger at that moment is an idle
    // tunnel / claimed upgrade carrying no model data — clients reconnect once
    // the replacement binds the same port (#806 verified recovery). Stamping
    // restartForced keeps the close classified as intentional (not the
    // ABORTIVE warn) and bypasses the post-response linger arm, whose 5s
    // budget would outrun the restart's 1s force-close grace.
    const forceCloseLingeringSockets = (): number => {
        let n = 0;
        for (const [socket, rec] of [...connRecords]) {
            rec.restartForced = true;
            socket.destroy();
            n++;
        }
        return n;
    };
    (server as RestartCapableServer)[RESTART_FORCE_CLOSE_KEY] = forceCloseLingeringSockets;
    // #4380: the linger wrap above defers socket.destroy() for
    // completed-response sockets, which silently defeats
    // server.closeAllConnections() — the API's contract is "cut every
    // tracked connection NOW", but idle keep-alive pooled sockets sit in
    // the #2895 off-parser class node's own iteration never reaches: they
    // only die when the peer's pool expires (~3s measured, linger budget
    // 5s default). Every startServer/close cycle in embedded use (test
    // teardown, graceful shutdown) paid that per stop — measured as
    // minutes of pure wall time across the CI suite. Cut exactly the
    // linger-protected class (completed at least one response, never
    // errored): stamp the #2895 intentional-cut marker and destroy via the
    // ledger, then delegate to the original for anything node tracks that
    // the ledger never recorded. Sockets that never completed a response
    // (held CONNECT tunnels, claimed upgrades) stay untouched here — plain
    // closeAllConnections() still cannot cut those (#2895 semantics,
    // pinned by the auto-restart repro); the restart force-close seam owns
    // them, as before.
    const origCloseAllConnections = server.closeAllConnections?.bind(server);
    if (origCloseAllConnections !== undefined) {
        server.closeAllConnections = () => {
            for (const [socket, rec] of [...connRecords]) {
                if (rec.lastResponseEndAt === null || rec.errored !== null) continue;
                rec.restartForced = true;
                socket.destroy();
            }
            origCloseAllConnections();
        };
    }
    // #1452: Node's default client-error disposition (no listener) writes a
    // bare `HTTP/1.1 400 Bad Request` / Connection: close reply and then
    // destroys the socket (measured Linux/Node 25). Depending on platform
    // and residual kernel recv-buffer state, that destroy surfaces as RST
    // (peer reads ECONNRESET — the #1452 incident signature) or strands the
    // peer's pooled connection with neither FIN nor RST ever (verified
    // matrix; Node 22/Linux measures as the strand case). We replace all of
    // it with drain-then-end: an immediate clean FIN, never destroy a
    // data-bearing socket. Wire delta vs Node default: a malformed request
    // gets a FIN instead of a 400 — intentional (unparseable input; PR
    // #1528 discloses it). One handler covers both plain TCP and MITM TLS
    // legs: the MITM socket enters through this same server instance.
    server.on("clientError", (err, socket) => {
        if (socket.destroyed) return;
        // Further parse failures on the same socket must not stack listeners
        // or timers — the first disposition owns the socket (#1529).
        const rec = socket instanceof net.Socket ? connRecords.get(socket) : undefined;
        if (rec?.drainArmed) return;
        if (rec) rec.drainArmed = true;
        log("warn", `[conn] clientError: ${err.message} — draining then closing`);
        socket.on("error", () => {});
        socket.resume();
        socket.once("end", () => socket.end());
        const bail = setTimeout(() => {
            if (socket.destroyed || socket.writableEnded) return;
            socket.end();
            // #1529: a peer that never FINs after our end() holds the socket
            // half-open on our side indefinitely — the kat reaper keys off
            // completed responses and Node enables no SO_KEEPALIVE. Terminal
            // backstop: resume() has drained the recv buffer for the whole
            // window, so the destroy carries no unread residual bytes and
            // cannot surface as the #1452 RST signature.
            if (clientErrorBackstopMs > 0) {
                const backstop = setTimeout(() => {
                    if (socket.destroyed || socket.readableEnded) return;
                    if (rec) {
                        rec.backstopAt = performance.now();
                        log("warn", `[conn#${rec.id}] clientError backstop: no peer FIN ${clientErrorBackstopMs}ms after drain-end — destroying`);
                    } else {
                        log("warn", `[conn] clientError backstop: no peer FIN ${clientErrorBackstopMs}ms after drain-end — destroying`);
                    }
                    socket.destroy();
                }, clientErrorBackstopMs);
                backstop.unref?.();
            }
        }, 300);
        bail.unref?.();
    });
    // #1452: long-lived-process exposure telemetry — both incidents died
    // inside one 36.7h process while fresh processes stayed clean under
    // higher load; fd/connection-table drift was unfalsifiable without
    // periodic ground truth. One info line per interval, zero payload.
    const exposureIntervalMs = knobExposureLogIntervalMs();
    if (exposureIntervalMs > 0) {
        const exposureStartedAt = Date.now();
        const exposureTimer = setInterval(() => {
            const handles = process.getActiveResourcesInfo();
            const tcpHandles = handles.reduce((n, h) => n + (h === "TCPWrap" || h === "TLSSocket" ? 1 : 0), 0);
            log("info", `[exposure] uptime=${Math.round(((Date.now() - exposureStartedAt) / 3_600_000) * 10) / 10}h liveConns=${connRecords.size} tcpHandles=${tcpHandles} handles=${handles.length} sessions=${listSessions().length} inFlight=${totalInFlight()}`);
        }, exposureIntervalMs);
        exposureTimer.unref?.();
    }
    setMaskHostsEnabled(opts.maskHosts ?? true);
    // Launcher mode handshake (#407): the child self-binds and retries on
    // EADDRINUSE instead of dying, reporting the real origin via the instance
    // file (launchToken match). Manual `bili start` keeps fail-fast semantics.
    // #964: BILI_STRICT_PORT (claude SessionStart hook) opts OUT of the retry
    // — the native posture dials a static baked-in URL, so a port-hop
    // "success" would strand every model request on the dead original port.
    const strictPort = process.env.BILI_STRICT_PORT === "1";
    // #3044: a self-restart replacement must own exactly the port its
    // predecessor freed — it fails fast instead of inheriting the +1 ladder
    // (hopping strands it serving no client while the old instance keeps the
    // real port: the orphan leak #3044 reports).
    const upgradeReplacement = process.env[UPGRADE_REPLACEMENT_ENV] === "1";
    const MAX_LISTEN_ATTEMPTS = 17;
    let listenAttempts = 0;
    let lastTriedPort = opts.port;
    // #1723 (#1660 follow-up): the upgrade-restart overlap. The launcher spawns
    // this child while the OLD build's instance of the same lane is still
    // draining (its host is exiting; the flush frees the port within seconds).
    // Laddering +1 there is what ratchets the sticky port up one slot per
    // auto-update forever. When EADDRINUSE hits a port held by a same-lane
    // predecessor running DIFFERENT code, rebind the SAME port on a tick until
    // it releases — bounded, so a holder that never leaves falls through to
    // the plain ladder (today's behavior) after the budget is spent.
    const PREDECESSOR_WAIT_TICKS = 10;
    const PREDECESSOR_WAIT_MS = 500;
    let predecessorTicksLeft = PREDECESSOR_WAIT_TICKS;
    let predecessorWaitAnnounced = false;
    // #4125: a strictly NEWER same-lane build holding our target port is not
    // a "predecessor being replaced by an upgrade" — nothing is draining there,
    // and laddering would fork the lane into a dual instance behind a port
    // nobody routes to anymore (the two-install deadlock: the spawner's attach
    // gate rejects the holder's foreign bytes, #3544 rotation only reaches
    // strictly OLDER residents, and every new spawn loses the bind race). On
    // confirmation the child exits with the #3654 adoption signal so the
    // spawner rides the newer build. Probed once PER PORT and then cached
    // (confirmed = {pid, version}, denied = null): a denial on port N says
    // nothing about port N+1. Manual starts (no launch token) keep their legacy
    // ladder semantics — only a spawner honors the adoption exit code — and so
    // does an upgrade-replacement (its spawner owns the drain wait, never an
    // adoption).
    const newerHolderByPort = new Map<number, { pid: number; version: string } | null>();
    const findNewerSameLaneHolder = async (port: number): Promise<{ pid: number; version: string } | null> => {
        const cached = newerHolderByPort.get(port);
        if (cached !== undefined) return cached;
        let found: { pid: number; version: string } | null = null;
        if (launchToken !== undefined && !upgradeReplacement && launcherLane !== undefined && ownFingerprint !== undefined) {
            for (const entry of listInstances()) {
                if (entry.port !== port || entry.lane !== launcherLane) continue;
                if (entry.portReleasedAt !== undefined || !isPidAlive(entry.pid)) continue;
                if (entry.codeFingerprint === ownFingerprint) continue; // twin/drifted paths own those
                if (!sameInstanceShape(entryShape(entry), ownShape)) continue;
                // Positive proof only: the live listener must answer health as
                // EXACTLY the registry entry's claimed pid AND report a build
                // strictly newer than ours (#4982 discipline).
                const info = await probeOwnerInfo(entry.origin);
                if (info?.pid === entry.pid && info.version !== undefined && isVersionNewer(info.version, VERSION)) {
                    found = { pid: entry.pid, version: info.version };
                    break;
                }
            }
        }
        newerHolderByPort.set(port, found);
        return found;
    };
    // #3923: per-session writer marker (session-level split-brain visibility) —
    // wired in announceListening, disposed on graceful shutdown.
    let servedWriter: ServedMarkerWriter | undefined;
    const sameLanePredecessorHolds = (port: number): boolean => {
        const pred = findSameLanePredecessor(listInstances(), port, launcherLane, ownFingerprint);
        if (pred && !predecessorWaitAnnounced) {
            predecessorWaitAnnounced = true;
            log("warn", `port ${port} held by a same-lane predecessor (pid ${pred.pid}, different build) — waiting up to ${Math.round((PREDECESSOR_WAIT_TICKS * PREDECESSOR_WAIT_MS) / 1000)}s for it to release instead of drifting`);
        }
        return pred !== undefined;
    };
    // Discovery origin local MCP shells dial: collapse wildcard
    // binds to loopback (localhost may resolve to ::1, where an
    // IPv4-only listener is absent) and bracket bare IPv6 literals
    // so the file always holds a valid URL.
    const boundOrigin = (actualPort: number): string => {
        const originHost = opts.host === "0.0.0.0" || opts.host === "::" || opts.host === "localhost" ? "127.0.0.1" : opts.host.includes(":") && !opts.host.startsWith("[") ? `[${opts.host}]` : opts.host;
        return `http://${originHost}:${actualPort}`;
    };
    const announceListening = async (): Promise<void> => {
        // #2941: closed between bind and announce (fast exit, test teardown) —
        // announcing would register a dead listener under the configured port
        // (port 0 → bogus http://host:0 banners/registry records); skip entirely.
        if (server.address() === null) return;
        const actualPort = (server.address() as { port: number }).port;
        const nonLoopbackBind = opts.host === "0.0.0.0" || opts.host === "::" || !isLoopbackAddress(opts.host);
        // Honest bind display: a wildcard bind shows as 0.0.0.0 (the user
        // chose to expose the proxy — hiding it behind "localhost" made
        // remote setups look broken in the log, see #240).
        const displayHost = nonLoopbackBind ? opts.host : opts.host === "0.0.0.0" ? "localhost" : opts.host;
        const origin = boundOrigin(actualPort);
        const instanceRecord: ProxyInstanceFile = {
            origin,
            instanceId,
            pid: process.pid,
            startedAt: instanceStartedAt,
            host: opts.host,
            port: actualPort,
            passthrough: opts.passthrough,
            mitmDomains: opts.mitm.enabled ? opts.mitm.domains : [],
            modelWindows: { ...LAUNCHER_MODEL_WINDOWS },
            modelMaxOutputs: Object.keys(LAUNCHER_MODEL_MAX_OUTPUTS).length > 0 ? { ...LAUNCHER_MODEL_MAX_OUTPUTS } : undefined,
            launchToken: launchToken || undefined,
            lane: launcherLane,
            codeFingerprint: ownFingerprint,
        };
        try {
            fs.mkdirSync(stateDir(), { recursive: true });
            // #2265: simhash chain-alignment adoption (identity ladder rung 2)
            //  — on by default; affinitySimhash: false / BILI_AFFINITY_SIMHASH=0
            //  restores the pre-#2265 exact-hash-only resolution (hot kill-switch).
            setSimhashAdoptionEnabled(opts.affinitySimhash ?? true);
            hydratePrefixAffinity();
            void hydrateSafetyMonitor();
            void hydrateTtlCalibration();
            // #2941: never clobber a live pointer on this port — a foreign
            // instance health-verified as serving here keeps it; our registry
            // entry below still records us for lane-aware discovery.
            const guard = await mayClobberPointer({
                candidateOrigin: origin,
                candidateInstanceId: instanceId,
                read: readProxyInstanceFile,
                isAlive: isPidAlive,
                healthOf: probeOwnerInfo,
            });
            if (guard.allow) {
                atomicWriteInstanceFile(instanceRecord);
            } else if (guard.holder !== undefined) {
                log("warn", `[pointer] keeping proxy-origin held by live instance ${guard.holder.instanceId.slice(0, 8)} (pid ${guard.holder.pid}, ${guard.holder.origin}) on this port — refusing to clobber a live pointer (#2941)`);
            }
        } catch {
            // best-effort discovery hint for host-spawned MCP shells
        }
        // #1232: the registry marker carries the same identity (minus the
        // launcher-private launchToken) so lane-aware attach discovery and
        // the #394 warning can reason about EVERY live instance — the single
        // proxy-origin file only reflects the last writer.
        // #5046: carry the resolved sessions dir on the REGISTRY marker only
        // (not the proxy-origin file) so the #394 warning can judge by
        // directory — a lane-overlapping peer with a different dir shares no
        // state and must not get the "stop one" advice.
        const registryRecord = { ...instanceRecord, sessionsDir: sessionsDir() };
        delete registryRecord.launchToken;
        const warnedAtRegistration = registerInstanceAndWarn(
            registryRecord,
            (msg) => log("warn", `[instances] ${msg}`),
            (msg) => log("info", `[instances] ${msg}`),
        );
        // #2401: registration warns the late starter only — a resident that is
        // ALREADY serving stays blind to a peer appearing later (the exact
        // dual-generation shape behind the stale-serving report). Rescan the
        // liveness registry on a slow unref'd tick; warn once per peer.
        {
            const warnedPeers = new Set<string>(warnedAtRegistration);
            const peerRescanMs = 60_000;
            const peerTimer = setInterval(() => {
                for (const id of warnOnNewPeers(
                    { instanceId, lane: launcherLane, sessionsDir: sessionsDir() },
                    warnedPeers,
                    (msg) => log("warn", `[instances] ${msg}`),
                    (msg) => log("info", `[instances] ${msg}`),
                )) {
                    warnedPeers.add(id);
                }
            }, peerRescanMs);
            peerTimer.unref?.();
        }
        // #3923: per-session writer marker — the machine-level warnings above
        // stay as-is; this adds SESSION-level visibility: when another live
        // instance commits state for the same conversation, both sides are
        // named in a [split-brain] error line instead of requiring a manual
        // [v=…] diff of the shared log. Pure observability (served-markers.ts).
        {
            const markerDir = writerMarkerDir(stateDir());
            servedWriter = createServedMarkerWriter(
                { instanceId, pid: process.pid, origin, version: VERSION, lane: launcherLane, startedAt: processStartMs(Date.now()) },
                markerDir,
                (level, msg) => log(level, msg),
                {
                    // #3923/#3959: in-memory peek only — the commit listener
                    // fires on save, so the session is already resident.
                    resolveTitle: (id): string | undefined => {
                        const meta = peekSession(id)?.metadata;
                        const hostTitle = meta?.hostTitle;
                        if (typeof hostTitle === "string" && hostTitle !== "") return hostTitle;
                        const title = meta?.title;
                        return typeof title === "string" && title !== "" ? title : undefined;
                    },
                    onContest: recordSplitBrainContest,
                },
            );
            reapStaleWriterMarkers(markerDir, Date.now());
            // #4626: a surfaced verdict re-evaluates against CURRENT marker
            // evidence at every status read — the accused peer's own marker,
            // judged by the same "still contests" definition as detection, so
            // the restart-handover notice clears itself once the peer
            // PROVABLY stops; an unreadable marker fails closed (keeps it).
            registerSplitBrainEvidenceCheck((contest) =>
                peerStillContests(markerDir, instanceId, contest.peer.instanceId, contest.sessionId, Date.now(), origin));
            setGlobalSessionCommitListener((id) => servedWriter?.noteServed(id));
        }
        const nOverrides = Object.keys(opts.routes).length;
        // #2864: stamp pid + instance id into the banner — 24 identical
        // indistinguishable banners in 13s (short-lived instances rebinding
        // the same port) were impossible to attribute without them. The id
        // prefix matches the registry entry's full instanceId for grep.
        log(
            "info",
            `acp-proxy v${VERSION} (pid ${process.pid}, id ${instanceId.slice(0, 8)}) listening on http://${displayHost}:${actualPort}` +
                ` — web UI: http://${displayHost}:${actualPort}/__bili/` +
                ` — zero-config: prefix any baseURL with http://${displayHost}:${actualPort}/bili/` +
                (nOverrides ? ` — context overrides for ${nOverrides} upstream URL(s)` : "")
                + (opts.mitm.enabled ? ` — MITM proxy on (whitelist)${opts.mitm.domains.length ? ` +${opts.mitm.domains.join(",")}` : ""}` : "")
                + (opts.passthrough ? " — PASSTHROUGH (compression OFF)" : ""),
        );
        // #4994 rung 2: the spawner's timeout adoption parses THIS child's
        // pid-tagged listen line out of the per-port log when it laddered off
        // the preferred port — but post-#2864 the muted stderr leg means the
        // banner above never reaches that file (same explicit-write pattern
        // as the listen-failed paths below; the line names the actual bound
        // origin while the file stays keyed on the preferred port).
        if (launchToken !== undefined) {
            writeSpawnPortLog(
                opts.port,
                `${logTimestamp()} [info] acp-proxy v${VERSION} (pid ${process.pid}, id ${instanceId.slice(0, 8)}) listening on http://${displayHost}:${actualPort}`,
            );
        }
        if (opts.passthrough) {
            log(
                "warn",
                `[passthrough] compression is OFF — every request is forwarded verbatim, no tokens are saved ` +
                    `(source: ${opts.passthroughSource === "env" ? "ACP_PASSTHROUGH env var or --passthrough flag" : `config file ${configFile()}`}). ` +
                    (opts.passthroughSource === "env"
                        ? "Unset ACP_PASSTHROUGH (or drop --passthrough) and restart to re-enable compression."
                        : "Clear it in the web UI (概览 page) or remove \"passthrough\": true from the config file to re-enable compression."),
            );
        }
        // #1723: residual zone drift is now an exception, not the norm — a
        // lane'd launch landing ABOVE its preferred port means that port was
        // held by something we must not wait on (foreign squatter, same-code
        // peer). Clients pinned to the old port (lane wrappers, firewall
        // rules, docs) point at air until they re-resolve; say so loudly.
        if (launcherLane && actualPort > opts.port) {
            log("warn", `[zone] lane "${launcherLane}" drifted ${opts.port} → ${actualPort} — the preferred port is still occupied by something else; anything pinned to ${opts.port} must re-resolve`);
        }
        const envKnobs: string[] = [];
        if (process.env.ACP_PASSTHROUGH !== undefined) envKnobs.push(`ACP_PASSTHROUGH=${process.env.ACP_PASSTHROUGH}`);
        if (process.env.ACP_MODEL_CONTEXT_LIMIT !== undefined) envKnobs.push(`ACP_MODEL_CONTEXT_LIMIT=${process.env.ACP_MODEL_CONTEXT_LIMIT}`);
        if (process.env.ACP_COMPRESS_TOOL !== undefined) envKnobs.push(`ACP_COMPRESS_TOOL=${process.env.ACP_COMPRESS_TOOL}`);
        if (process.env.ACP_COMPRESS_NUDGE !== undefined) envKnobs.push(`ACP_COMPRESS_NUDGE=${process.env.ACP_COMPRESS_NUDGE}`);
        if (process.env.BILI_PERSIST !== undefined) envKnobs.push(`BILI_PERSIST=${process.env.BILI_PERSIST}`);
        if (envKnobs.length > 0) {
            log("info", `[config] env overrides active (win over the config file): ${envKnobs.join(", ")}`);
        }
        if (nonLoopbackBind) {
            log(
                "warn",
                `[security] bound to ${opts.host} — proxy endpoints (/bili/, CONNECT for whitelisted model hosts) are reachable from the network with NO authentication; /__bili/ management endpoints stay loopback-only. Restrict access with a firewall on untrusted networks. Remote agents: point baseURL at http://<this-host>:${actualPort}/bili/`,
            );
        }
        if (opts.debug) {
            log("info", `[debug] build features: raw-HTTP-capture(${bodyDumpEnabled() ? "on" : "off"}) | remote_compaction_v2-strip(on) | cert-MITM-launcher(on) | strip-acp-summary(on) — seeing this line confirms the launcher build (not registry 0.1.34)`);
        }
        // #2941: LAST statement — registration above is done; degraded boots
        // (best-effort write failed) still flip ready, serving as before.
        // The event-loop watchdog was armed at startServer entry (#4762):
        // arming only here would leave startup-phase wedges unwatched.
        engine.markBootReady();
    };
    // #2941: after a successful bind, verify we are the SOLE owner of the
    // port before registering. Where socket semantics tolerate a concurrent
    // bind onto an actively-listening port, a same-lane double spawn would
    // otherwise serve ONE port from two state machines silently; stock libuv
    // enforces exclusivity (EADDRINUSE ladder below), so this is a defensive
    // second layer — see src/port-owner.ts.
    const claimOrAnnounce = (): void => {
        void (async () => {
            const addr = server.address();
            if (addr !== null && typeof addr === "object") {
                const outcome = await resolvePortClaim({
                    origin: boundOrigin(addr.port),
                    ownPid: process.pid,
                    canLadder: postBindCanLadder(Boolean(launchToken), strictPort, upgradeReplacement),
                    listenAttempts,
                    maxListenAttempts: MAX_LISTEN_ATTEMPTS,
                });
                if (outcome.kind === "ladder") {
                    listenAttempts += 1;
                    log("warn", `port ${lastTriedPort} shared with foreign listener (pid ${outcome.foreign.pid}) — ${outcome.nextPort === 0 ? "retrying on an ephemeral port" : `retrying on port ${outcome.nextPort}`} (#2941)`);
                    // closeAllConnections: idle keep-alive sockets from early
                    // probes must not stall the re-listen callback.
                    server.close(() => attemptListen(outcome.nextPort));
                    server.closeAllConnections?.();
                    return;
                }
                if (outcome.kind === "die") {
                    log("error", `listen failed: ${outcome.message}`);
                    shuttingDown = true;
                    server.close();
                    void (async () => {
                        await withExitDeadline("die-path storage flushes", (async () => {
                            await flushAllSessions();
                        })());
                        await drainLoggerOnExit();
                        process.exit(1);
                    })();
                    return;
                }
            }
            await announceListening();
        })();
    };
    const attemptListen = (port: number): void => {
        lastTriedPort = port;
        // #2941: a failed listen never fires 'listening', so each attempt's
        // callback stacks on the server and a later successful bind fires ALL
        // accumulated claimOrAnnounce closures at once (double announce,
        // double registration, MaxListenersExceededWarning on long waits).
        server.removeAllListeners("listening");
        server.on("listening", installProcessHandlers);
        server.listen(port, opts.host, claimOrAnnounce);
    };
    attemptListen(opts.port);
    // Listen errors (EADDRINUSE port taken, EACCES privileged port, EAFNOSUPPORT
    // bad host) surface as an 'error' event on the server. Without a listener
    // Node treats it as an unhandled 'error' and throws, aborting before the
    // graceful-shutdown flush can run. Catch, log a human-readable message,
    // flush sessions, and exit cleanly (exit code 1 so callers/scripts notice).
    // #4982: the twin verdict needs an async health probe (verifyEntryOwnsPort),
    // so the handler body runs through a promise. At most one listen attempt is
    // ever in flight (each retry is scheduled FROM this handler), so two error
    // handlers can never interleave.
    server.on("error", (err: NodeJS.ErrnoException) => {
        void handleListenError(err);
    });
    const handleListenError = async (err: NodeJS.ErrnoException): Promise<void> => {
        try {
            let busyReason: FailFastReason | undefined;
            let peer: SameLanePeer | undefined;
            // #4125: set on the first contended-port check when that port was
            // proven held by a strictly newer same-lane build (see hint below).
            let newerHolds: { pid: number; version: string } | null | undefined;
            if (isPortBusyError(err.code, lastTriedPort)) {
                // #3493: win32 reports a cross-family bind collision (IPv6 wildcard
                // holder squats the IPv4 bind) as EACCES on an unprivileged port —
                // classify it like a true EADDRINUSE so it ladders instead of dying
                // with the misleading privileged-port hint.
                peer = classifySameLanePeer(listInstances(), lastTriedPort, launcherLane, ownFingerprint, (e) => sameInstanceShape(entryShape(e), ownShape));
                // #4982: a registry twin is only a twin while it still OWNS the
                // contended socket. The marker is a claim written at announce time;
                // by now the claimed owner may have entered graceful shutdown
                // (listener closed, process still draining) and a DIFFERENT
                // instance may hold the freed port — dying with the adopt signal
                // there strands the launch behind a cross-lane stranger we are
                // forbidden to attach to (#1225). Verify the claim against the live
                // listener first; an unverified claim falls through to the plain
                // foreign-holder policy below (ladder or fail-fast).
                let twinHolds = false;
                if (peer?.kind === "twin") {
                    const claimed = peer.entry;
                    twinHolds = await verifyEntryOwnsPort(claimed.origin, { pid: claimed.pid, instanceId: claimed.instanceId });
                    if (!twinHolds) {
                        peer = undefined;
                        log("warn", `port ${lastTriedPort}: registry twin ${claimed.instanceId.slice(0, 8)} (pid ${claimed.pid}) no longer answers as itself — the socket moved on while it drained; treating the port as foreign-held instead of dying twin-collision (#4982)`);
                    }
                }
                // shutdown() may have raced the probe — its own exit path owns
                // the outcome from here on.
                if (shuttingDown) return;
                // #4125: before judging the EADDRINUSE, check whether the
                // contended port holds a STRICTLY NEWER same-lane build — the
                // upward-adoption verdict (registry claim + answered health
                // agreeing on pid, version strictly above ours).
                newerHolds = await findNewerSameLaneHolder(lastTriedPort);
                if (shuttingDown) return;
                const action = decideEaddrinuse({
                    upgradeReplacement,
                    twinHolds,
                    newerHolderHolds: newerHolds !== null,
                    launchToken: launchToken !== undefined,
                    strictPort,
                    attempts: listenAttempts,
                    maxAttempts: MAX_LISTEN_ATTEMPTS,
                    predecessorTicksLeft,
                    predecessorHolds: sameLanePredecessorHolds(lastTriedPort),
                    lastTriedPort,
                });
                if (action.kind === "wait-predecessor") {
                    predecessorTicksLeft -= 1;
                    setTimeout(() => attemptListen(action.port), PREDECESSOR_WAIT_MS);
                    return;
                }
                if (action.kind === "ladder") {
                    listenAttempts += 1;
                    // #3801: laddering OFF a same-build same-lane holder means it
                    // drifted (a true twin would have failed fast above) — name
                    // the coexistence so the dual-instance state in the logs is
                    // explainable: both run, each serves its own sessions.
                    const driftNote = peer?.kind === "drifted"
                        ? ` — held by a same-lane bili instance (pid ${peer.entry.pid}) whose config drifted since it spawned; it keeps serving its own sessions while this one takes the next free port`
                        : "";
                    log("warn", `port ${lastTriedPort} busy${err.code === "EADDRINUSE" ? "" : ` (${err.code})`} — ${action.nextPort === 0 ? "retrying on an ephemeral port" : `retrying on port ${action.nextPort}`}${driftNote} (#3801)`);
                    attemptListen(action.nextPort);
                    return;
                }
                busyReason = action.reason;
            }
            const hint =
                isPortBusyError(err.code, lastTriedPort)
                    ? busyReason === "twin-collision"
                      ? newerHolds !== undefined && newerHolds !== null
                        ? ` — port ${lastTriedPort} holds a STRICTLY NEWER bili build v${newerHolds.version} (pid ${newerHolds.pid}, lane ${launcherLane}) than this v${VERSION} — exiting instead of hopping: nothing over there is draining, the older generation yields when the resident proves itself newer, and our spawner reads this exit as an adopt signal and rides the newer build instead of deadlocking behind it (#4125/#3544/#3654).`
                        : ` — port ${lastTriedPort} is already served by a same-build bili instance (pid ${peer?.entry.pid}, lane ${launcherLane}) — exiting instead of hopping: the duplicate loses and the serving instance keeps serving; the next launch will attach to it (#3044). A spawner reads this exit as an adopt signal and attaches to the serving instance itself (#3654).`
                      : busyReason === "upgrade-replacement"
                        ? ` — this process is an upgrade-restart replacement (#3044): it must own port ${lastTriedPort} exactly, but the prior instance still holds it. Exiting instead of hopping to ${lastTriedPort + 1} — a drifted replacement serves no client and leaks while the prior instance keeps serving; the upgrade retries on the next cooldown cycle.`
                        : busyReason === "strict-port"
                          ? ` — port ${lastTriedPort} is pinned (strict-port mode) but already in use. Free it or point the client at another port (e.g. BILI_CLAUDE_NATIVE_PORT for the claude native posture).`
                          : ` — port ${lastTriedPort} is already in use. Stop the other process or use --port <N>.`
                    : err.code === "EACCES"
                      ? ` — port ${lastTriedPort} requires privileges. Use a port >= 1024.`
                      : "";
            const listenLine = `listen failed: ${err.code ?? ""} ${err.message}${hint}`;
            log("error", listenLine);
            // #3654/#3116: a spawner's failure message points users at the per-port
            // log, but post-#2864 this child mutes its stderr leg into bili.log —
            // without this line that file stays 0 bytes and the diagnosis dies there.
            if (launchToken !== undefined) writeSpawnPortLog(opts.port, `${logTimestamp()} [error] [v=${VERSION}] ${listenLine}`);
            // #4762: terminal port-busy decisions die with a hint written from
            // REGISTRY evidence alone (pid alive => "serving"). Re-probe the
            // holder once before exiting so a wedged zombie is named as such -
            // bounded by HOLDER_PROBE_TIMEOUT_MS on a process that is dying anyway.
            if (busyReason !== undefined) {
                const holderFragment = await probeHolderForHint({ origin: holderProbeOrigin(opts.host, lastTriedPort), knownPid: peer?.entry.pid });
                const diagLine = `[eaddrinuse-diag] ${holderFragment}`;
                log("error", diagLine);
                if (launchToken !== undefined) writeSpawnPortLog(opts.port, `${logTimestamp()} [error] [v=${VERSION}] ${diagLine}`);
            }
            shuttingDown = true;
            server.close();
            void (async () => {
                await withExitDeadline("busy-port storage flushes", (async () => {
                    await getStore().requestCompactAbortAndWait();
                    await flushAllSessions({ closeStorage: false });
                    await flushPrefixAffinity();
                    await flushSafetyMonitor();
                    await flushTtlCalibration();
                })());
                closeSessionStorage();
                await drainLoggerOnExit();
                process.exit(eaddrinuseExitCode(busyReason));
            })();
        } catch (e) {
            // The listen already failed; a crash here must still end the process
            // cleanly instead of leaving a dead listener running.
            log("error", `listen-error handling crashed: ${String(e)}`);
            shuttingDown = true;
            server.close();
            void (async () => {
                await withExitDeadline("crash-path storage flushes", (async () => {
                    await getStore().requestCompactAbortAndWait();
                    await flushAllSessions({ closeStorage: false });
                    await flushPrefixAffinity();
                    await flushSafetyMonitor();
                    await flushTtlCalibration();
                })());
                closeSessionStorage();
                await drainLoggerOnExit();
                process.exit(1);
            })();
        }
    };
    // Catch stray rejections/throws from background work (compress loops,
    // auto-update, initSessions) that escape the per-request try/catch —
    // Node 20+ aborts the process on these by default. Log loudly and flush.
    let suppressedWriteErrors = 0;
    let suppressedRaceErrors = 0;
    const onUncaughtException = (err: Error): void => {
        if (isStreamWriteError(err)) {
            // Belt-and-suspenders for #1233: the logger's own stderr path is
            // guarded and never reaches here; a stream-write error that does
            // comes from some other writer hitting a dead stream. Log the
            // first, drop the rest — logging a storm through the logger would
            // only feed it.
            if (suppressedWriteErrors === 0) {
                log("error", `uncaughtException (stream-write; suppressing repeats): ${String(err?.stack ?? err)}`);
            }
            suppressedWriteErrors += 1;
            return;
        }
        if (isBenignSocketRaceError(err)) {
            // #1574: keep-alive/idle-cleanup race reaching an already-closed
            // socket — triage-verified benign (touches no live resource), so
            // it must not masquerade as a real error. First at debug level,
            // repeats counted away, mirroring the stream-write branch above.
            if (suppressedRaceErrors === 0) {
                log("debug", `uncaughtException (benign socket race #1574; suppressing repeats): ${String(err?.stack ?? err)}`);
            }
            suppressedRaceErrors += 1;
            return;
        }
        log("error", `uncaughtException: ${String(err?.stack ?? err)}`);
    };
    const onUnhandledRejection = (reason: unknown): void => {
        log("error", `unhandledRejection: ${String(reason)}`);
    };
    // Graceful shutdown: flush all dirty sessions to disk so a restart does
    // not lose recent compression state. SIGKILL/power loss cannot flush, but
    // debounced writes keep disk within ~500ms of in-memory state.
    const finishShutdown = (): void => {
        void (async () => {
            // #5753: affinity now settles into sqlite — await its queued
            // writes so a graceful exit loses nothing recorded this run.
            // #5757: the await is deadline-bounded — a wedged volume must not
            // hold the exit hostage (see src/exit-deadline.ts).
            await withExitDeadline("unified-store flushes (affinity, safety-monitor & ttl-calibration)", (async () => {
                await flushPrefixAffinity();
                await flushSafetyMonitor();
                await flushTtlCalibration();
            })());
            closeSessionStorage();
            servedWriter?.dispose();
            clearProxyInstanceFile(instanceId);
            unregisterInstance(instanceId);
            await drainLoggerOnExit();
            process.exit(0);
        })();
    };
    let drainStarted = false;
    let preFlushPromise: Promise<void> | undefined;
    const finishDrain = (): void => {
        if (drainStarted) return;
        drainStarted = true;
        void (async () => {
            if (preFlushPromise) await preFlushPromise;
            await withExitDeadline("storage compact abort", getStore().requestCompactAbortAndWait());
            await withExitDeadline("session flushes", flushAllSessions({ closeStorage: false }));
            finishShutdown();
        })();
    };
    const shutdown = (sig: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        log("info", `${sig} received — flushing sessions…`);
        // Immediately flush dirty sessions and auxiliary SQLite tables on
        // shutdown entry so even an external stop-timeout kill keeps state warm.
        preFlushPromise = withExitDeadline("shutdown pre-flush", (async () => {
            await flushAllSessions({ closeStorage: false });
            await flushPrefixAffinity();
            await flushSafetyMonitor();
            await flushTtlCalibration();
        })()).catch((err) => {
            log("warn", `shutdown pre-flush failed: ${String(err)}`);
        });
        // Signal any in-flight online storage compaction to abort at its next
        // batch boundary immediately so it releases its HTTP connection and
        // never starts a full VACUUM or touches a closing SQLite handle.
        void getStore().requestCompactAbortAndWait();
        // Stop accepting new requests BEFORE flushing, otherwise a late request
        // could mutate state after its snapshot is taken and be lost.
        // server.close(cb) waits for all keep-alive connections to drain
        // before invoking cb, so in-flight SSE streams get a chance to finish
        // rather than being yanked mid-chunk.
        server.close(() => {
            finishDrain();
        });
        // Close idle post-response HTTP keep-alive sockets immediately so pooled
        // clients do not pin server.close() until external force-kill, while
        // preserving active in-flight requests (inFlight > 0) and bare held
        // sockets/tunnels that never completed a response (requests === 0, #3890).
        for (const [socket, rec] of [...connRecords]) {
            if (rec.inFlight > 0) continue;
            if (rec.requests === 0 || rec.lastResponseEndAt === null) continue;
            scheduleShutdownSocketClose(socket, rec, 150);
        }
        // #4982: the listener just stopped accepting — withdraw the port
        // ownership claim NOW instead of at process exit. The drain can outlive
        // the release by minutes (keep-alive pins), and a stale claim let a
        // same-lane newcomer misclassify us as its twin and die (#4982).
        markPortReleased(instanceId);
        // Hard fallback: if connections hang (client never closes), don't
        // block shutdown forever — force-exit after a grace window. #3890:
        // while connections are still ALIVE the window re-arms (bounded by
        // SHUTDOWN_DRAIN_MAX_PASSES) instead of cutting in-flight upstream
        // streams mid-response — idle keep-alives don't hold the proxy, the
        // keep-alive reaper clears them within one window, so a healthy drain
        // still exits promptly and a stuck socket can pin at most the cap.
        let drainPasses = 0;
        const armDrainBackstop = (): void => {
            setTimeout(() => {
                if (drainPasses >= 1 && connRecords.size > 0) {
                    const reapedSockets = new Set<net.Socket>();
                    for (const [socket, rec] of [...connRecords]) {
                        if (rec.inFlight === 0 && rec.requests === 0 && rec.paired === null) {
                            rec.restartForced = true;
                            reapedSockets.add(socket);
                            socket.destroy();
                        }
                    }
                    if (reapedSockets.size > 0) {
                        const remaining = [...connRecords.keys()].filter((s) => !reapedSockets.has(s)).length;
                        log("info", `reaped ${reapedSockets.size} silent requestless socket(s) during shutdown drain (remainingConns=${remaining})`);
                        if (remaining === 0) {
                            finishDrain();
                            return;
                        }
                    }
                }
                if (connRecords.size > 0 && drainPasses < SHUTDOWN_DRAIN_MAX_PASSES) {
                    drainPasses += 1;
                    log("warn", `shutdown grace window elapsed but liveConns=${connRecords.size} — extending drain ${drainPasses}/${SHUTDOWN_DRAIN_MAX_PASSES} (#3890)`);
                    armDrainBackstop();
                    return;
                }
                log("warn", `shutdown grace window elapsed; forcing exit (liveConns=${connRecords.size})`);
                finishDrain();
            }, SHUTDOWN_DRAIN_GRACE_MS).unref?.();
        };
        armDrainBackstop();
    };
    // #3544: POST /__bili/shutdown (stale-proxy rotation from a newer
    // generation's bring-up) takes this exact graceful path.
    engine.lifecycleHooks.requestShutdown = (reason) => shutdown(reason);
    const onSigterm = () => shutdown("SIGTERM");
    const onSigint = () => shutdown("SIGINT");
    const onSigbreak = () => shutdown("SIGBREAK");
    // #8210: the field case lost a sidecar with NO exit trace — the host only
    // saw ECONNREFUSED and the user had to restart by hand 9 min later. The
    // graceful path (shutdown/finishShutdown) logs, but a process that exits
    // WITHOUT going through it (event-loop drain, a stray process.exit, a
    // native engine crash that unwinds the JS stack) left nothing. The `exit`
    // handler fires on every non-SIGKILL exit and is the one place that
    // catches all of those, so it stamps a final line naming the exit code and
    // whether a graceful shutdown was in flight. SIGKILL/power-loss still
    // cannot log (nothing runs) — that is the host's liveness-check problem,
    // not the sidecar's.
    const onExit = (code: number): void => {
        try {
            const state = shuttingDown ? "graceful-shutdown-in-flight" : "NO graceful shutdown started";
            logSyncOnExit("info", `process exiting (code ${code}; ${state}; pid ${process.pid}, id ${instanceId.slice(0, 8)}) — if the host kept dialing this origin after this line, the sidecar is gone and the host's liveness check should have surfaced it`);
        } catch {
            // Defensive: logSyncOnExit normally never throws, fall back to stderr.
            try { process.stderr.write(`[bili] process exiting (code ${code}; logger write failed)\n`); } catch { /* nothing left to write to */ }
        }
    };
    let processHandlersInstalled = false;
    function installProcessHandlers(): void {
        if (processHandlersInstalled) return;
        processHandlersInstalled = true;
        process.on("uncaughtException", onUncaughtException);
        process.on("unhandledRejection", onUnhandledRejection);
        process.on("SIGTERM", onSigterm);
        process.on("SIGINT", onSigint);
        // Windows service managers deliver SIGBREAK instead of SIGTERM.
        if (process.platform === "win32") process.on("SIGBREAK", onSigbreak);
        process.on("exit", onExit);
    }
    const removeProcessHandlers = (): void => {
        if (!processHandlersInstalled) return;
        // #7026 review: the close event fires when the listener stops accepting,
        // i.e. BEFORE the session flush in finishDrain. Stripping the handlers
        // here would leave a second Ctrl+C during the flush window unhandled —
        // the process would die with unflushed compression state. Keep them
        // until the process actually exits; a closed embedded server that never
        // shut down (port-ladder retry path) still cleans up normally.
        if (shuttingDown) return;
        processHandlersInstalled = false;
        process.removeListener("uncaughtException", onUncaughtException);
        process.removeListener("unhandledRejection", onUnhandledRejection);
        process.removeListener("SIGTERM", onSigterm);
        process.removeListener("SIGINT", onSigint);
        if (process.platform === "win32") process.removeListener("SIGBREAK", onSigbreak);
        process.removeListener("exit", onExit);
    };
    // A closed embedded server must not retain signal-driven shutdown of the
    // hosting process. Port-claim retries can close and re-listen this server.
    installProcessHandlers();
    server.on("close", removeProcessHandlers);
    // Launcher children have no console and TerminateProcess leaves no room
    // for a flush (#414): they watch the launcher pid and run the graceful
    // path themselves when it disappears (≤2s after the parent exits).
    // #7: the watch is a SET — attached sessions register their host via
    // POST /__bili/watcher — so shutdown fires only when every owner is
    // gone. The empty set must persist through WATCHER_IDLE_GRACE_MS first:
    // a spawner that exits right after a second session launches would
    // otherwise kill the proxy before the attacher's registration lands
    // (observed live: spawner died 1s into the second session). A single-
    // owner proxy still reports the historical `parent-gone (pid N)` reason;
    // multi-owner deaths log `watchers-gone`.
    if (initialWatcherPid !== null) {
        let idleSince: number | null = null;
        let lastDead: number[] = [];
        let lastStaleHb: number[] = [];
        // #3890: consecutive failed kill-0 probes per pid (see WATCHER_DEAD_CONFIRM_TICKS).
        const deadStreak = new Map<number, number>();
        // #5152: the stale-heartbeat reading is taken on THIS event loop, so it
        // is only trustworthy while this loop can run at all. A long synchronous
        // turn starves the /__bili/watcher handler AND this ticker equally, so
        // the pause is blindness that must not be charged to the owner. Measured
        // from the ticker's OWN scheduling drift (the timer is armed for
        // WATCHER_TICK_MS; any excess is the loop being unable to run) — a
        // parallel sampling timer would be starved by the very stall it is
        // supposed to report, and reads 0.
        let prevTickAt: number | null = null;
        const observedLoopLagMs = (tickAt: number): number => {
            const lag = prevTickAt === null ? 0 : tickAt - prevTickAt - WATCHER_TICK_MS;
            prevTickAt = tickAt;
            return lag;
        };
        // #4994: consecutive stale-while-alive readings per pid (see WATCHER_HEARTBEAT_CONFIRM_TICKS).
        const hbStreaks = new Map<number, number>();
        const watcher = setInterval(() => {
            const dead: number[] = [];
            const staleByHeartbeat: number[] = [];
            const tickNow = Date.now();
            const heartbeatGraceMs = effectiveHeartbeatGrace(WATCHER_HEARTBEAT_GRACE_MS, observedLoopLagMs(tickNow));
            for (const pid of proxyWatchers) {
                const probe = probePid(pid);
                const lastSeenAt = watcherLastSeen.get(pid);
                // #3544: heartbeat-opted owners ALSO die by liveness-proof
                // expiry — kill(pid,0) is an existence check, identity-blind
                // under Windows pid reuse. Legacy pids (no heartbeat on record)
                // keep kill-0-only semantics. #3890: a failed kill-0 must be
                // CONFIRMED over consecutive ticks before it removes the pid —
                // one transient OpenProcess failure used to be enough to kill
                // the whole proxy while its parent lived on. #4994: the same
                // confirmation now guards the heartbeat branch — that reading
                // is taken across the proxy's OWN event loop, so one stale
                // snapshot from a busy turn used to commit suicide mid-turn
                // while the parent lived on.
                const decision = tickWatchedPid(probe, lastSeenAt, tickNow, deadStreak.get(pid), hbStreaks.get(pid), { heartbeatGraceMs, confirmTicks: WATCHER_DEAD_CONFIRM_TICKS, heartbeatConfirmTicks: WATCHER_HEARTBEAT_CONFIRM_TICKS });
                if (decision.removed) {
                    proxyWatchers.delete(pid);
                    watcherLastSeen.delete(pid);
                    deadStreak.delete(pid);
                    hbStreaks.delete(pid);
                    dead.push(pid);
                    if (decision.staleHeartbeat) {
                        staleByHeartbeat.push(pid);
                        // #4994: attribute the killing branch here — the [stale-heartbeat]
                        // suffix below survives to shutdown only when this very tick also
                        // empties the set, so most heart-death episodes were invisible.
                        log("warn", `[watchdog] pid ${pid} stale-heartbeat confirmed after ${WATCHER_HEARTBEAT_CONFIRM_TICKS} consecutive ticks (last beat ${Math.max(0, tickNow - (lastSeenAt ?? tickNow))}ms ago, pid still reads alive) — removing (#3544/#4994)`);
                    } else {
                        log("warn", `[watchdog] pid ${pid} dead confirmed after ${WATCHER_DEAD_CONFIRM_TICKS} consecutive failed kill-0 probes (last code=${probe.errCode ?? "?"}) — removing (#3890)`);
                    }
                    continue;
                }
                if (probe.alive) {
                    if ((deadStreak.get(pid) ?? 0) > 0) {
                        deadStreak.delete(pid);
                        log("info", `[watchdog] pid ${pid} alive again after failed kill-0 probe(s) — clearing death streak (#3890)`);
                    }
                    if (decision.staleHeartbeat) {
                        if ((hbStreaks.get(pid) ?? 0) === 0) {
                            log("info", `[watchdog] heartbeat stale for pid ${pid} (${Math.max(0, tickNow - (lastSeenAt ?? tickNow))}ms since last beat, pid still reads alive) — requiring ${WATCHER_HEARTBEAT_CONFIRM_TICKS} consecutive stale ticks before believing it (#4994)`);
                        }
                        hbStreaks.set(pid, decision.hbStreak);
                    } else if ((hbStreaks.get(pid) ?? 0) > 0) {
                        hbStreaks.delete(pid);
                        log("info", `[watchdog] pid ${pid} heartbeating again — clearing stale-heartbeat streak (#4994)`);
                    }
                } else {
                    if (decision.streak === 1) {
                        // Field instrumentation (#3890): Windows collapses every
                        // non-ACCESS_DENIED OpenProcess failure into ESRCH, so
                        // the errno is the only clue left to attribute false-dead
                        // episodes — log it once per episode.
                        log("info", `[watchdog] kill-0 probe failed for pid ${pid} (code=${probe.errCode ?? "?"}) — requiring ${WATCHER_DEAD_CONFIRM_TICKS} consecutive failures before believing it (#3890)`);
                    }
                    deadStreak.set(pid, decision.streak);
                    // #4994: a kill-0-failing tick DISAGREES with the heartbeat axis and must
                    // break its run — otherwise a flapping probe (Windows OpenProcess) lets
                    // stale ticks accumulate across the gap and confirm without N CONSECUTIVE
                    // alive-stale readings. The pure function already reports hbStreak 0 here;
                    // persist it (mirrors the alive branch clearing deadStreak).
                    if ((hbStreaks.get(pid) ?? 0) > 0) {
                        hbStreaks.delete(pid);
                        log("info", `[watchdog] pid ${pid} kill-0 probe failing — clearing stale-heartbeat streak (#4994)`);
                    }
                }
            }
            if (dead.length > 0) lastDead = dead;
            if (staleByHeartbeat.length > 0) lastStaleHb = staleByHeartbeat; else lastStaleHb = [];
            if (proxyWatchers.size > 0) {
                idleSince = null;
                return;
            }
            if (idleSince === null) {
                idleSince = tickNow;
                return;
            }
            if (tickNow - idleSince >= WATCHER_IDLE_GRACE_MS) {
                let reason = lastDead.length === 1 && lastDead[0] === initialWatcherPid ? `parent-gone (pid ${lastDead[0]})` : `watchers-gone (pids: ${lastDead.join(", ")})`;
                if (lastStaleHb.length > 0) reason += ` [stale-heartbeat pids: ${lastStaleHb.join(", ")}]`;
                shutdown(reason);
            }
        }, WATCHER_TICK_MS);
        watcher.unref?.();
    }
    return server;
}

// #7: how long the shared-proxy watchdog stays up after its LAST watcher
// died. Long enough for a second session's registration to land when the
// spawner exits immediately after it starts; short enough that an abandoned
// proxy still disappears promptly.
const WATCHER_IDLE_GRACE_MS = 5_000;

// How often the watchdog re-probes every watched pid. Named because the tick
// interval is also the BASELINE for #5152's lag measurement: a tick that
// arrives WATCHER_TICK_MS later than its predecessor was a tick the event loop
// could not run — that excess is the proxy's own blindness, not evidence about
// the owner.
const WATCHER_TICK_MS = 2_000;

// #3544: how long a heartbeat-opted owner may go silent before the watchdog
// counts it dead even though its pid still exists (recycled). 3 missed beats
// at the 5s client interval, tolerant of scheduler skew on a busy host.
const WATCHER_HEARTBEAT_GRACE_MS = 15_000;

/** #3544: pure liveness verdict for one watched pid. A pid is dead when
 *  kill(pid,0) says so, OR when it opted into heartbeats and went quiet past
 *  the grace window (the existence check alone cannot see a RECYCLED pid —
 *  Windows reuses pids aggressively, so a dead owner's number can read alive
 *  under any new process that takes it). No lastSeen = legacy registration =
 *  kill-0-only semantics. */
function watcherIsDead(alive: boolean, lastSeen: number | undefined, nowMs: number, heartbeatGraceMs: number): boolean {
    if (!alive) return true;
    return lastSeen !== undefined && nowMs - lastSeen > heartbeatGraceMs;
}

/** #5152: widen the heartbeat grace by the event-loop lag the watchdog itself
 *  observed. The stale-heartbeat reading is taken on the proxy's OWN loop, so
 *  when the loop could not run for N ms, an age that grew by N ms carries no
 *  information about the owner: the honest window is `grace + N`.
 *
 *  Deliberately UNCAPPED. A 2-minute cap was the obvious first instinct, but it
 *  is wrong for the failure it targets — #5138 records a ~19 MINUTE full-loop
 *  block, and any cap below the real stall reintroduces exactly the false death
 *  the change exists to stop. No cap is needed for safety: the extension is not
 *  sticky. Every tick takes a FRESH measurement, so once the loop recovers the
 *  window snaps back to the constant and a genuinely recycled pid (#3544) is
 *  removed normally — the guarantee is delayed only by the duration of a stall
 *  the proxy itself suffered, which is precisely the time it could not have
 *  observed anything.
 *
 *  Unknown, zero or nonsensical lag falls through to the historical constant,
 *  preserving pre-fix behavior bit-for-bit whenever no measurement exists. */
export function effectiveHeartbeatGrace(heartbeatGraceMs: number, loopLagMs: number | undefined): number {
    if (loopLagMs === undefined || !Number.isFinite(loopLagMs) || loopLagMs <= 0) return heartbeatGraceMs;
    return heartbeatGraceMs + loopLagMs;
}

// #3890: the shutdown backstop window, and how many times it may RE-ARM while
// connections are still alive. One window is the historical hard fallback;
// extra passes exist so an in-flight upstream stream finishes instead of being
// cut mid-response when its owner's death triggers the exit. Worst-case total
// drain ≈ (1 + SHUTDOWN_DRAIN_MAX_PASSES) windows.
const SHUTDOWN_DRAIN_GRACE_MS = 10_000;
const SHUTDOWN_DRAIN_MAX_PASSES = 10;

// #3890: how many CONSECUTIVE failed kill-0 probes must agree before the
// watchdog believes a watched pid has died. Pre-fix, ONE failed probe removed
// the pid from the watcher set and the empty-set grace window that followed
// never re-probed it — a single transient OpenProcess failure on Windows was
// enough to force-exit the proxy ~6s later while its parent lived on (12 such
// events in 2.5h against one live pid). At the 2s tick, three confirmations
// span ~4–6s: long enough to ride out transient failures, short enough that a
// genuinely dead parent still exits promptly.
const WATCHER_DEAD_CONFIRM_TICKS = 3;

// #4994: how many CONSECUTIVE stale-while-alive ticks must agree before the
// watchdog believes a heartbeat-opted owner has died. Pre-fix, ONE stale
// reading removed the pid immediately — but that reading is taken on the
// proxy's OWN event loop: a long synchronous turn (big compression, big
// forward) starves the /__bili/watcher handler while the parent lives on, so
// a busy-but-alive owner read dead ~grace into the stall and the proxy
// committed suicide mid-turn (16 parent-gone events in 24h on Linux, where
// kill-0 never lies — #4994 floor 6). Five ticks (~8s) rather than the
// kill-0 shape's three: the window must span one full 5s beat interval plus
// tick alignment, else the worst case (first stale tick at t0, next live beat
// lands t0+5s and is processed t0+6s) is still a false death at t0+4s. A
// truly recycled pid (#3544's reason for the branch) now exits ~8s later
// than before — the anti-reuse guarantee holds, only slower.
const WATCHER_HEARTBEAT_CONFIRM_TICKS = 5;

interface WatcherTickDecision {
    /** Remove this pid from the watcher set on this tick. */
    removed: boolean;
    /** Removed because the heartbeat expired while the pid still reads alive (#3544). */
    staleHeartbeat: boolean;
    /** Failed-probe streak after this tick (0 when alive or removed). */
    streak: number;
    /** Stale-while-alive streak after this tick (0 when the beat is fresh or removed). #4994. */
    hbStreak: number;
}

/** #3890/#4994: pure per-pid death-streak step. Each axis confirms
 *  independently over CONSECUTIVE agreeing ticks: a failed kill-0 probe
 *  increments its streak and only removes at confirmTicks; a stale-while-alive
 *  reading increments the heartbeat streak and only removes at
 *  heartbeatConfirmTicks. A live probe resets the kill-0 axis, a fresh beat
 *  resets the heartbeat axis, and a tick that disagrees with an axis breaks
 *  THAT axis's run (episodes never accumulate across interruptions). Legacy
 *  pids (no heartbeat record) keep kill-0-only semantics (#3544). */
export function tickWatchedPid(probe: PidProbe, lastSeen: number | undefined, nowMs: number, prevStreak: number | undefined, prevHbStreak: number | undefined, opts: { heartbeatGraceMs: number; confirmTicks: number; heartbeatConfirmTicks: number }): WatcherTickDecision {
    if (probe.alive) {
        const staleHeartbeat = watcherIsDead(true, lastSeen, nowMs, opts.heartbeatGraceMs);
        if (!staleHeartbeat) return { removed: false, staleHeartbeat: false, streak: 0, hbStreak: 0 };
        const hbStreak = (prevHbStreak ?? 0) + 1;
        return hbStreak >= opts.heartbeatConfirmTicks
            ? { removed: true, staleHeartbeat: true, streak: 0, hbStreak: 0 }
            : { removed: false, staleHeartbeat: true, streak: 0, hbStreak };
    }
    const streak = (prevStreak ?? 0) + 1;
    return streak >= opts.confirmTicks
        ? { removed: true, staleHeartbeat: false, streak: 0, hbStreak: 0 }
        : { removed: false, staleHeartbeat: false, streak, hbStreak: 0 };
}


const LOGGER_EXIT_DRAIN_MS = 2000;

/**
 * Drain buffered log writes before process.exit() with an unref'd deadline.
 * Do not wrap closeLogger() in withExitDeadline: its timeout warning calls
 * log(), which would reopen the stream because logPath stays set.
 */
function drainLoggerOnExit(): Promise<void> {
    return new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(finish, LOGGER_EXIT_DRAIN_MS);
        timer.unref?.();
        void closeLogger().finally(finish);
    });
}

function logMsg(opts: ProxyOptions, level: string, msg: string): void {
    if (!opts.log) return;
    loggerLog(level, msg);
}

export { getUnrecognizedPathStats, logDumpFailure, logUnrecognizedPath } from "./server/observability.js";
export { BILI_HOP_HEADER, parseLauncherModelWindows, anthropicBetaContextWindow, anthropicBetaMessageThreads, capRegistryWindowByStandard, expandedContextSuffixWindow } from "./server/context-window.js";
export { BILI_TOOL_NAMES, isAudioOutputCall, isSideRequest, isStructuredOutputCall, outputBudgetField, restoreOutputBudget, sideRequestGuard, stripLeakedBiliTools, _resetNoOutputCeilingWarningsForTest, _resetDshMidBandWarningsForTest, OUTPUT_RESTORE_ABSOLUTE_FLOOR, type OutputBudgetField } from "./server/side-request.js";
export { countSystemAndToolsTokens, estimateInputTokens, estimateWireOverhead, clampOutputBudget, emergencyNudge, projectThinkingMass, type ThinkingMassInput } from "./server/budget.js";
