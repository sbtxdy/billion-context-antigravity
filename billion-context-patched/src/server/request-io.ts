import http from "node:http";
import { limitsReceiveBytes as knobLimitsReceiveBytes } from "../knobs.js";

export function headerValue(req: http.IncomingMessage, name: string): string | undefined {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : v;
    }
    return undefined;
}

/** Thrown by readBody when the request body exceeds the configured receive-body
 *  budget (limitsReceiveBytes). handle() catches this and attempts a 413 response;
 *  readBody also destroys the request socket so a client that keeps streaming a
 *  pathological body cannot hold the connection open. */
export class BodyTooLargeError extends Error {
    readonly limit: number;
    constructor(limit: number) {
        super(`request body exceeds ${limit} bytes`);
        this.limit = limit;
        this.name = "BodyTooLargeError";
    }
}

export function readBody(req: http.IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        const cleanup = () => {
            settled = true;
            chunks.length = 0;
            req.off("data", onData);
            req.off("end", onEnd);
            req.off("error", onError);
            req.off("close", onClose);
        };
        const onError = (error: unknown) => {
            if (settled) return;
            cleanup();
            reject(error);
        };
        const onData = (c: Buffer) => {
            if (settled) return;
            size += c.length;
            const limit = knobLimitsReceiveBytes();
            if (size > limit) {
                onError(new BodyTooLargeError(limit));
                req.destroy();
                return;
            }
            chunks.push(c);
        };
        const onEnd = () => {
            if (settled) return;
            try {
                const body = Buffer.concat(chunks);
                cleanup();
                resolve(body);
            } catch (error) {
                onError(error);
            }
        };
        // IncomingMessage also closes after a normal end, whose handler has
        // already settled and removed this premature-close fallback.
        const onClose = () => onError(new Error("request closed before body completed"));
        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
        req.on("close", onClose);
    });
}
