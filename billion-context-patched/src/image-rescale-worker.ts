import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { classifyImagePixels, isValidJpegBuffer, type PerceptualImageKind } from "./image-perceptual.js";
import { log } from "./logger.js";

export type RescaleWorkerMime = "image/png" | "image/jpeg" | "image/bmp";

interface WorkerRescaleRequest {
    mime: RescaleWorkerMime;
    b64: string;
    origBytes: number;
    maxDim: number;
    keepRatio: number;
    jpegQuality: number;
    photoJpegQuality?: number;
    triggerBytes: number;
}

interface WorkerRescaleResult {
    base64: string;
    width: number;
    height: number;
    origWidth: number;
    origHeight: number;
    origBytes: number;
    newBytes: number;
    mime: string;
    classification?: PerceptualImageKind;
}

const JIMP_SPEC = "jimp";
const WORKER_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_TASK_TIMEOUT_MS = 10_000;

const RESCALE_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const jimpMod = require(workerData.jimpPath);
const Jimp = jimpMod.Jimp || jimpMod.default || jimpMod;
const classifyImagePixels = (${classifyImagePixels.toString()});
const isValidJpegBuffer = (${isValidJpegBuffer.toString()});

parentPort.on("message", async (msg) => {
    const { id, mime, b64, origBytes, maxDim, keepRatio, jpegQuality, photoJpegQuality, triggerBytes } = msg;
    const photoQuality = typeof photoJpegQuality === "number" && photoJpegQuality > 0 ? photoJpegQuality : 88;
    const maxKeptBytes = Math.min(origBytes, origBytes * keepRatio);
    try {
        const img = await Jimp.read(Buffer.from(b64, "base64"));
        const ow = img.width;
        const oh = img.height;
        const scale = Math.min(1, maxDim / Math.max(ow, oh));
        if (scale >= 1 && origBytes <= triggerBytes) {
            parentPort.postMessage({ id, result: null });
            return;
        }
        const tw = Math.max(1, Math.round(ow * scale));
        const th = Math.max(1, Math.round(oh * scale));

        if (mime === "image/jpeg") {
            if (tw !== ow || th !== oh) await img.resize({ w: tw, h: th });
            const out = await img.getBuffer("image/jpeg", { quality: jpegQuality });
            if (!isValidJpegBuffer(out) || out.length >= maxKeptBytes) {
                parentPort.postMessage({ id, result: null });
                return;
            }
            parentPort.postMessage({
                id,
                result: {
                    base64: out.toString("base64"),
                    width: tw,
                    height: th,
                    origWidth: ow,
                    origHeight: oh,
                    origBytes,
                    newBytes: out.length,
                    mime: "image/jpeg",
                },
            });
            return;
        }

        // Classify on the ORIGINAL decoded RGBA pixels BEFORE resizing so
        // bilinear downscaling never blurs sharp 1px code/UI edges into fake
        // photographic gradients.
        const cls = classifyImagePixels(img.bitmap.data, ow, oh);
        const isRawLikePng = mime === "image/png" && origBytes >= ow * oh * 3.5;

        // Already within maxDim: skip pointless PNG->PNG re-encoding for
        // compressed UI/code/transparent screenshots; photographic PNGs still
        // proceed to JPEG q=88 evaluation.
        if (scale >= 1 && mime === "image/png" && cls.kind !== "photo" && !isRawLikePng) {
            parentPort.postMessage({ id, result: null });
            return;
        }
        // Keep low-benefit UI BMPs untouched when dimensions barely shrink;
        // downscaled UI BMPs unify onto lossless image/png output.
        if (mime === "image/bmp" && cls.kind !== "photo" && tw * th >= ow * oh * keepRatio) {
            parentPort.postMessage({ id, result: null });
            return;
        }

        if (tw !== ow || th !== oh) await img.resize({ w: tw, h: th });

        if (cls.kind === "photo") {
            const jpgOut = await img.getBuffer("image/jpeg", { quality: photoQuality });
            const jpgValid = isValidJpegBuffer(jpgOut);
            if (scale >= 1 && mime === "image/png" && !isRawLikePng) {
                // Same-dimension compressed PNG: original bytes ARE the PNG baseline.
                if (!jpgValid || jpgOut.length >= maxKeptBytes) {
                    parentPort.postMessage({ id, result: null });
                    return;
                }
                parentPort.postMessage({
                    id,
                    result: {
                        base64: jpgOut.toString("base64"),
                        width: tw,
                        height: th,
                        origWidth: ow,
                        origHeight: oh,
                        origBytes,
                        newBytes: jpgOut.length,
                        mime: "image/jpeg",
                        classification: "photo",
                    },
                });
                return;
            }
            const pngOut = await img.getBuffer("image/png");
            if (jpgValid && jpgOut.length < pngOut.length && jpgOut.length < maxKeptBytes) {
                parentPort.postMessage({
                    id,
                    result: {
                        base64: jpgOut.toString("base64"),
                        width: tw,
                        height: th,
                        origWidth: ow,
                        origHeight: oh,
                        origBytes,
                        newBytes: jpgOut.length,
                        mime: "image/jpeg",
                        classification: "photo",
                    },
                });
                return;
            }
            if (pngOut.length < maxKeptBytes) {
                parentPort.postMessage({
                    id,
                    result: {
                        base64: pngOut.toString("base64"),
                        width: tw,
                        height: th,
                        origWidth: ow,
                        origHeight: oh,
                        origBytes,
                        newBytes: pngOut.length,
                        mime: "image/png",
                        classification: "photo",
                    },
                });
                return;
            }
            parentPort.postMessage({ id, result: null });
            return;
        }

        // Sharp code / terminal / UI / transparent path: preserve lossless PNG.
        const out = await img.getBuffer("image/png");
        if (out.length >= maxKeptBytes) {
            parentPort.postMessage({ id, result: null });
            return;
        }
        parentPort.postMessage({
            id,
            result: {
                base64: out.toString("base64"),
                width: tw,
                height: th,
                origWidth: ow,
                origHeight: oh,
                origBytes,
                newBytes: out.length,
                mime: "image/png",
                classification: "ui",
            },
        });
    } catch {
        parentPort.postMessage({ id, result: null });
    }
});
`;

interface PendingTask {
    resolve: (result: WorkerRescaleResult | null) => void;
    timer: ReturnType<typeof setTimeout>;
}

let resolvedJimpPath: string | null | undefined;
let workerInstance: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextTaskId = 1;
const pendingTasks = new Map<number, PendingTask>();

/** Lazily resolve the filesystem absolute path to the optional jimp module.
 *  Returns null on thin installs (no node_modules), triggering graceful pass-through. */
export function resolveJimpModulePath(): string | null {
    if (resolvedJimpPath !== undefined) return resolvedJimpPath;
    try {
        const req = createRequire(import.meta.url);
        const resolved = req.resolve(JIMP_SPEC);
        resolvedJimpPath = typeof resolved === "string" && resolved.length > 0 && !resolved.startsWith("file://")
            ? resolved
            : null;
    } catch (err) {
        resolvedJimpPath = null;
        log("warn", `[image-rescale] jimp unavailable (${err instanceof Error ? err.message : String(err)}) — image rescaling disabled for this process (originals pass through)`);
    }
    return resolvedJimpPath;
}

function clearIdleTimer(): void {
    if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
}

function scheduleIdleShutdown(): void {
    clearIdleTimer();
    if (pendingTasks.size > 0 || workerInstance === null) return;
    idleTimer = setTimeout(() => {
        idleTimer = null;
        if (pendingTasks.size === 0 && workerInstance !== null) {
            const w = workerInstance;
            workerInstance = null;
            void w.terminate().catch(() => {});
        }
    }, WORKER_IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
}

function dropWorkerAndFailPending(target?: Worker): void {
    clearIdleTimer();
    if (target && workerInstance !== target) return;
    const w = workerInstance;
    workerInstance = null;
    for (const [id, task] of pendingTasks) {
        clearTimeout(task.timer);
        pendingTasks.delete(id);
        task.resolve(null);
    }
    if (w !== null) void w.terminate().catch(() => {});
}

function getOrSpawnWorker(jimpPath: string): Worker | null {
    if (workerInstance !== null) return workerInstance;
    try {
        const w = new Worker(RESCALE_WORKER_SOURCE, { eval: true, workerData: { jimpPath } });
        w.unref();
        w.on("message", (msg: { id?: number; result?: WorkerRescaleResult | null }) => {
            if (typeof msg?.id !== "number") return;
            const task = pendingTasks.get(msg.id);
            if (!task) return;
            clearTimeout(task.timer);
            pendingTasks.delete(msg.id);
            task.resolve(msg.result ?? null);
            scheduleIdleShutdown();
        });
        w.on("error", (err) => {
            log("warn", `[image-rescale] rescale worker error (${err instanceof Error ? err.message : String(err)}) — falling back to pass-through`);
            dropWorkerAndFailPending(w);
        });
        w.on("exit", () => { if (workerInstance === w) dropWorkerAndFailPending(w); });
        workerInstance = w;
        return w;
    } catch (err) {
        log("warn", `[image-rescale] failed to spawn rescale worker (${err instanceof Error ? err.message : String(err)}) — originals pass through`);
        return null;
    }
}

/** Execute heavy Jimp decode/resize/re-encode inside a reusable background
 *  Worker thread. Returns null on thin installs, worker crash, timeout, or
 *  low-benefit encodes so the caller forwards the original untouched. */
export function rescaleImageInWorker(req: WorkerRescaleRequest, taskTimeoutMs: number = DEFAULT_TASK_TIMEOUT_MS): Promise<WorkerRescaleResult | null> {
    const jimpPath = resolveJimpModulePath();
    if (jimpPath === null) return Promise.resolve(null);
    const worker = getOrSpawnWorker(jimpPath);
    if (worker === null) return Promise.resolve(null);
    clearIdleTimer();
    const id = nextTaskId++;
    const timeout = Number.isFinite(taskTimeoutMs) && taskTimeoutMs > 0 ? Math.floor(taskTimeoutMs) : DEFAULT_TASK_TIMEOUT_MS;
    return new Promise<WorkerRescaleResult | null>((resolve) => {
        const timer = setTimeout(() => {
            const task = pendingTasks.get(id);
            if (!task) return;
            pendingTasks.delete(id);
            log("warn", `[image-rescale] rescale worker timed out after ${timeout}ms — recycling worker and passing original through`);
            dropWorkerAndFailPending(worker);
            task.resolve(null);
        }, timeout);
        timer.unref?.();
        pendingTasks.set(id, { resolve, timer });
        try {
            worker.postMessage({ id, ...req });
        } catch {
            clearTimeout(timer);
            pendingTasks.delete(id);
            dropWorkerAndFailPending(worker);
            resolve(null);
        }
    });
}
