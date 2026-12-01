// Routes kernel mid-turn diagnostics to the proxy logger.
import type { Ports } from "acp-kernel";
import { log as loggerLog } from "./logger.js";

type KernelDiagLane = "server";

export function kernelWarnSink(lane: KernelDiagLane | undefined): Pick<Ports, "warn"> {
    if (lane === "server") {
        return { warn: (message: string) => loggerLog("warn", message) };
    }
    return {};
}
