// Child-process fixture for AC-S4 in tests/runtime-polish-and-compact.test.ts:
// starts a real bili server with pure-SQLite storage, seeds a prefix-affinity
// entry, and waits for POST /__bili/shutdown so the test exercises the REAL
// server.ts graceful shutdown sequence end-to-end.
import { defaultConfig } from "acp-kernel";
import { hydrateAffinityUnified } from "../../src/affinity-persist.js";
import type { ProxyOptions } from "../../src/config.js";
import { prefixAffinity } from "../../src/prefix-affinity.js";
import { startServer } from "../../src/server.js";

const opts: ProxyOptions = {
    port: 0,
    host: "127.0.0.1",
    upstream: "http://127.0.0.1:1",
    routes: {},
    modelContextLimit: 400_000,
    kernelConfig: defaultConfig(400_000),
    compress: { injectTool: true, injectNudge: true },
    promptCache: { routing: "auto" },
    sessionHeader: "x-acp-session",
    log: true,
    logFile: process.env.BILI_TEST_LOG_FILE || "off",
    debug: false,
    passthrough: false,
    autoUpdate: false,
    autoRestartOnUpdate: false,
    advisoryCheck: false,
    releaseNotesCheck: false,
    compat: { roles: {} },
    passthroughSource: null,
    updateTag: "latest",
    mitm: { enabled: false, domains: [] },
};

startServer(opts).then(async (server) => {
    await hydrateAffinityUnified();
    prefixAffinity.note("sess-e2e-shutdown", 4, "tail-hash-4", ["hash-a", "hash-b", "hash-c", "hash-d"]);
    const announce = () => {
        const port = (server.address() as { port: number }).port;
        console.log(`READY ${port}`);
    };
    if (server.listening) announce();
    else server.on("listening", announce);
});
