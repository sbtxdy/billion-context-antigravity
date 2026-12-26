import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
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
const WORKER_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_TASK_TIMEOUT_MS = 10_000;
const MAX_WORKER_POOL_SIZE = Math.min(4, Math.max(1, availableParallelism() - 1));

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

// null is a completed no-op (e.g. insufficient savings). undefined means
// the worker never finished this encode and a later request may retry it.
type WorkerAttempt = WorkerRescaleResult | null | undefined;

interface QueuedTask {
    req: WorkerRescaleRequest;
    timeout: number;
    resolve: (result: WorkerAttempt) => void;
}

interface PendingTask {
    id: number;
    resolve: QueuedTask["resolve"];
    timer: ReturnType<typeof setTimeout>;
}

interface WorkerSlot {
    worker: Worker;
    pending: PendingTask | null;
    idleTimer: ReturnType<typeof setTimeout> | null;
}

let resolvedJimpPath: string | null | undefined;
const workerPool: WorkerSlot[] = [];
const queue: QueuedTask[] = [];
let nextTaskId = 1;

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

function clearSlotIdleTimer(slot: WorkerSlot): void {
    if (slot.idleTimer !== null) { clearTimeout(slot.idleTimer); slot.idleTimer = null; }
}

function removeSlotFromPool(slot: WorkerSlot): boolean {
    const idx = workerPool.indexOf(slot);
    if (idx < 0) return false;
    workerPool.splice(idx, 1);
    return true;
}

function scheduleSlotIdleShutdown(slot: WorkerSlot): void {
    clearSlotIdleTimer(slot);
    if (slot.pending || !workerPool.includes(slot)) return;
    // Allow the parent process (including short-lived test runners) to exit
    // cleanly without waiting for the 5-minute idle worker recycle timer.
    slot.worker.unref();
    slot.idleTimer = setTimeout(() => {
        slot.idleTimer = null;
        if (!slot.pending && removeSlotFromPool(slot)) {
            void slot.worker.terminate().catch(() => {});
        }
    }, WORKER_IDLE_TIMEOUT_MS);
    slot.idleTimer.unref?.();
}

function dropSlotAndFailPending(slot: WorkerSlot): void {
    if (!removeSlotFromPool(slot)) return;
    clearSlotIdleTimer(slot);
    const task = slot.pending;
    if (task) {
        clearTimeout(task.timer);
        slot.pending = null;
        task.resolve(undefined);
    }
    void slot.worker.terminate().catch(() => {});
    if (queue.length) queueMicrotask(dispatchQueuedTasks);
}

function spawnWorkerSlot(jimpPath: string): WorkerSlot | null {
    try {
        const w = new Worker(RESCALE_WORKER_SOURCE, { eval: true, workerData: { jimpPath } });
        const slot: WorkerSlot = { worker: w, pending: null, idleTimer: null };
        w.on("message", (msg: { id?: number; result?: WorkerRescaleResult | null }) => {
            const task = slot.pending;
            if (!task || task.id !== msg?.id) return;
            clearTimeout(task.timer);
            slot.pending = null;
            task.resolve(msg.result);
            if (queue.length) dispatchQueuedTasks();
            else scheduleSlotIdleShutdown(slot);
        });
        w.on("error", (err) => {
            log("warn", `[image-rescale] rescale worker error (${err instanceof Error ? err.message : String(err)}) — falling back to pass-through`);
            dropSlotAndFailPending(slot);
        });
        w.on("exit", () => dropSlotAndFailPending(slot));
        // Call unref() AFTER attaching the "message" listener — registering a
        // message listener on Worker/MessagePort implicitly calls ref().
        w.unref();
        workerPool.push(slot);
        return slot;
    } catch (err) {
        log("warn", `[image-rescale] failed to spawn rescale worker (${err instanceof Error ? err.message : String(err)}) — originals pass through`);
        return null;
    }
}

// Never post a second image to a busy worker: recycling that worker would
// discard unrelated images, and time spent waiting would use their timeout.
function dispatchQueuedTasks(): void {
    while (queue.length > 0) {
        let slot = workerPool.find(s => !s.pending);
        if (!slot) {
            if (workerPool.length >= MAX_WORKER_POOL_SIZE) return;
            const path = resolveJimpModulePath();
            const created = path && spawnWorkerSlot(path);
            if (!created) {
                // A surviving busy worker can drain the queue on completion.
                if (workerPool.length === 0) {
                    for (const task of queue.splice(0)) task.resolve(undefined);
                }
                return;
            }
            slot = created;
        }
        clearSlotIdleTimer(slot);
        const { req, timeout, resolve } = queue.shift()!;
        const id = nextTaskId++;
        const timer = setTimeout(() => {
            if (slot.pending?.id !== id) return;
            log("warn", `[image-rescale] rescale worker timed out after ${timeout}ms — recycling worker and passing original through`);
            dropSlotAndFailPending(slot);
        }, timeout);
        timer.unref?.();
        slot.pending = { id, resolve, timer };
        slot.worker.ref();
        try {
            slot.worker.postMessage({ id, ...req });
        } catch {
            dropSlotAndFailPending(slot);
            return;
        }
    }
}

export function tryRescaleImageInWorker(req: WorkerRescaleRequest, taskTimeoutMs = DEFAULT_TASK_TIMEOUT_MS): Promise<WorkerAttempt> {
    const timeout = Number.isFinite(taskTimeoutMs) && taskTimeoutMs > 0 ? Math.floor(taskTimeoutMs) : DEFAULT_TASK_TIMEOUT_MS;
    return new Promise(resolve => {
        queue.push({ req, timeout, resolve });
        dispatchQueuedTasks();
    });
}

/** Direct callers forward the original for both no-op and unavailable encodes. */
export async function rescaleImageInWorker(req: WorkerRescaleRequest, taskTimeoutMs = DEFAULT_TASK_TIMEOUT_MS): Promise<WorkerRescaleResult | null> {
    return (await tryRescaleImageInWorker(req, taskTimeoutMs)) ?? null;
}
