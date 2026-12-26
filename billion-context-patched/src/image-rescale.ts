// #3400: egress image rescale — the simplified re-do of the removed #3295
// image pipeline. One shared pass over the decoded generic message structure
// (BiliMessage[]) at every egress point AFTER the kernel fold and BEFORE
// protocol encoding: big images are re-encoded SMALLER on the outbound copy
// only; session storage keeps the originals byte-exact (the wire received
// them, the storage holds them — we never rewrite history). A stable
// annotation rides beside each shrunken image telling the model both sizes
// and how to fetch the original (acp_read_original_image, registered only on
// lanes that support injected tools; codex gets sizes only).
//
// Design constraints (issue #3400):
//  - ZERO kernel changes: no version bump, no golden ledger, no kernel source.
//  - Deterministic: same input bytes → same output bytes AND same annotation
//    text, so the outbound body is byte-stable across rounds for the same
//    history (the #3266 75%→28% cache-hit lesson). A bounded process-wide hash
//    cache reuses completed encodes and de-duplicates in-flight work.
//  - Structural loop guard: images carried by a acp_read_original_image tool
//    result are NEVER re-shrunk (that exemption is what kills the #3266
//    read→resend→re-shrink cycle). Zero state, survives restarts.
//  - Pure-JS encoder (jimp, optionalDependency loaded lazily at first use):
//    sharp stays out, zero native dependencies; jimp stays EXTERNAL to the
//    bundle because its transitive dep zod must never be statically linked
//    into dist (#3516 P0 — see tsup.config.ts). When jimp cannot be resolved
//    (file-copy installs without a node_modules tree) rescaling degrades to
//    pass-through: originals forward untouched, proxy fully functional.
//    png/jpeg/bmp are handled; gif/webp/unknown formats pass through
//    untouched (no reliable pure-JS round-trip).
//  - No system-prompt injection, no sticky-restore state machine, no shrink
//    records, no stats counters (logs are the observability surface).

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseDataUrl, type BiliMessage } from "acp-kernel/wire";
import { b64Bytes, clearRescaleEncodeCache, normalizeMime, outputMimeFor, rescaleImage, type RescaledImage } from "./image-rescale-engine.js";
import { archiveImageGroup, isBaseImageRef, parseImageRef, resolveGoogleInlineImageMime } from "./image-restore.js";
import { imageRescaleEnabled } from "./knobs.js";
import { READ_ORIGINAL_IMAGE_TOOL_NAME } from "./compress-tool.js";
import { toolFail, toolOk, type ProxyToolResult } from "./proxy-tool-result.js";
import type { Session } from "./session.js";
import { type Logger } from "./logger.js";

export { clearRescaleEncodeCache };

function formatKb(bytes: number): number {
    return Math.round(bytes / 1024);
}

/** Deterministic annotation text beside a shrunken image. Derived ONLY from
 *  the image dims/bytes and the message ref — no timestamps, no counters —
 *  so the same history always produces the same outbound bytes. */
export function buildRescaleNote(opts: {
    ref?: string;
    toolArmed: boolean;
    width: number;
    height: number;
    kb: number;
    origWidth: number;
    origHeight: number;
    origKb: number;
    ratio: number;
}): string {
    const head = `[bili][resized] 本图已降采样/downsampled: now ${opts.width}×${opts.height} (${opts.kb}KB), original ${opts.origWidth}×${opts.origHeight} (${opts.origKb}KB)`;
    if (opts.ref !== undefined && opts.toolArmed) {
        return `${head}. (≈${opts.ratio.toFixed(1)}×) Call acp_read_original_image("${opts.ref}") to read the original when full-resolution detail matters (small text, colors, alignment). 需要原分辨率细节时调用该工具读取原图,按需读取。`;
    }
    return `${head}。`;
}

function noteFor(ctx: RescaleCtx, ref: string | undefined, r: RescaledImage): string {
    return buildRescaleNote({
        ref,
        toolArmed: ctx.toolArmed,
        width: r.width,
        height: r.height,
        kb: formatKb(r.newBytes),
        origWidth: r.origWidth,
        origHeight: r.origHeight,
        origKb: formatKb(r.origBytes),
        ratio: r.newBytes > 0 ? r.origBytes / r.newBytes : 0,
    });
}

interface RescaleCtx {
    session: Session;
    sessionId: string;
    log: Logger;
    /** Longest-edge target; resolved from the knob by the caller. */
    maxDim: number;
    /** True when acp_read_original_image is registered for this session's lane —
     *  the annotation then carries the invocation entry; otherwise (codex,
     *  plugin mode) it reports sizes only. */
    toolArmed: boolean;
}

function refFor(session: Session, id: string | undefined): string | undefined {
    if (typeof id !== "string" || id.length === 0) return undefined;
    const ref = session.state.messageRefs.byRaw[id];
    return isBaseImageRef(ref) ? ref : undefined;
}

function indexedImageRef(ref: string | undefined, imageIndex: number): string | undefined {
    if (ref === undefined) return undefined;
    return imageIndex > 0 ? `${ref}[-${imageIndex}]` : ref;
}

interface PendingCompressionLog {
    ref: string | undefined;
    res: RescaledImage;
}

interface RescaledMessageResult {
    messages: BiliMessage[];
    logs: PendingCompressionLog[];
}

function logCompression(ctx: RescaleCtx, ref: string | undefined, r: RescaledImage): void {
    // Spec (#3400 §8): the compression log fires ONCE per unique image — a
    // hash-cache hit serves the same bytes without re-logging.
    if (!r.fresh) return;
    ctx.log("info", `[${ctx.sessionId}] [image-rescale] ${r.mime}${ref !== undefined ? ` ${ref}` : ""} ${r.origWidth}x${r.origHeight}/${formatKb(r.origBytes)}KB -> ${r.width}x${r.height}/${formatKb(r.newBytes)}KB`);
}

type Part = Record<string, unknown>;

function asPart(v: unknown): Part | undefined {
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Part) : undefined;
}

// ---------------------------------------------------------------------------
// Per-shape writers. Each returns a COPY (or copies) of the message with the
// shrunk bytes + annotation attached; the input array and its objects are
// never mutated (session state and persistence keep the originals).
// ---------------------------------------------------------------------------

/** Non-security, caller-fabricable convention: only exact decoded image bytes in
 *  this tool output match. The receipt line may ride any text part of the same
 *  output — typed on the Anthropic/Responses wires ({type:"text"} /
 *  {type:"input_text"}), untyped on the Google wire ({text}) — so the scan is
 *  shape-agnostic over string .text fields. Never search other messages or
 *  cache an exemption. */
function matchesOriginalImageReceipt(b64: string, parts: unknown[]): boolean {
    const hashes = new Set<string>();
    for (const part of parts) {
        const p = asPart(part);
        if (typeof p?.text !== "string") continue;
        for (const line of p.text.split(/\r?\n/)) {
            const match = /^Billion original image receipt v1 sha256=([a-f0-9]{64})$/.exec(line);
            if (match) hashes.add(match[1]);
        }
    }
    if (hashes.size === 0) return false;
    return hashes.has(createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex"));
}

async function rescaleAnthropic(m: BiliMessage, ctx: RescaleCtx): Promise<RescaledMessageResult | undefined> {
    const block = asPart(m.rawAnthropicBlock);
    if (!block) return undefined;
    if (block.type === "image") {
        const src = asPart(block.source);
        if (!src || src.type !== "base64" || typeof src.data !== "string") return undefined;
        const origMt = typeof src.media_type === "string" ? src.media_type : "image/png";
        const r = await rescaleImage(origMt, src.data, ctx.maxDim);
        if (!r) return undefined;
        const ref = refFor(ctx.session, m.id);
        const copy: BiliMessage = { ...m, rawAnthropicBlock: { ...block, source: { ...src, ...(typeof src.media_type === "string" ? { media_type: outputMimeFor(origMt, r.mime) } : r.mime !== "image/png" ? { media_type: r.mime } : {}), data: r.base64 } } };
        // The codec drops m.text ("[image]") when rawAnthropicBlock is set, so
        // the annotation rides a SEPARATE adjacent core message: same role →
        // coreToAnthropic merges both into one wire message [image, text].
        const noteMsg: BiliMessage = { id: `acp_imgnote_${m.id}`, role: m.role, contentType: "text", text: noteFor(ctx, ref, r) };
        return { messages: [copy, noteMsg], logs: [{ ref, res: r }] };
    }
    if (block.type === "tool_result" && Array.isArray(block.content)) {
        const content = block.content as unknown[];
        const ref = refFor(ctx.session, m.id);
        let imageIdx = 0;
        const tasks = content.map((part) => {
            const p = asPart(part);
            if (p?.type === "image") {
                const src = asPart(p.source);
                if (src?.type === "base64" && typeof src.data === "string") {
                    const imgRef = indexedImageRef(ref, imageIdx++);
                    if (!matchesOriginalImageReceipt(src.data, content)) {
                        const origMt = typeof src.media_type === "string" ? src.media_type : "image/png";
                        return { kind: "image" as const, part, p, src, origMt, imgRef, promise: rescaleImage(origMt, src.data, ctx.maxDim) };
                    }
                } else if (src?.type === "url" && typeof src.url === "string" && parseDataUrl(src.url)?.base64) {
                    imageIdx++;
                }
            }
            return { kind: "keep" as const, part };
        });
        const resolved = await Promise.all(tasks.map((t) => (t.kind === "image" ? t.promise : Promise.resolve(null))));
        const changed: unknown[] = [];
        const logs: PendingCompressionLog[] = [];
        let any = false;
        for (let i = 0; i < tasks.length; i++) {
            const t = tasks[i]!;
            const r = resolved[i] ?? null;
            if (t.kind === "image" && r) {
                any = true;
                logs.push({ ref: t.imgRef, res: r });
                changed.push({ ...t.p, source: { ...t.src, ...(typeof t.src.media_type === "string" ? { media_type: outputMimeFor(t.origMt, r.mime) } : r.mime !== "image/png" ? { media_type: r.mime } : {}), data: r.base64 } });
                changed.push({ type: "text", text: noteFor(ctx, t.imgRef, r) });
                continue;
            }
            changed.push(t.part);
        }
        if (!any) return undefined;
        return { messages: [{ ...m, rawAnthropicBlock: { ...block, content: changed } }], logs };
    }
    return undefined;
}

async function rescaleOpenaiParts(m: BiliMessage, ctx: RescaleCtx): Promise<RescaledMessageResult | undefined> {
    const ref = refFor(ctx.session, m.id);
    if (Array.isArray(m.rawOpenaiContentParts)) {
        const parts = m.rawOpenaiContentParts as unknown[];
        let imageIdx = 0;
        const tasks = parts.map((part) => {
            const p = asPart(part);
            if (p?.type === "image_url") {
                const url = asPart(p.image_url)?.url;
                if (typeof url === "string" && url.startsWith("data:")) {
                    const d = parseDataUrl(url);
                    if (d) {
                        const imgRef = indexedImageRef(ref, imageIdx++);
                        return { kind: "image" as const, part, p, d, imgRef, promise: rescaleImage(d.mediaType, d.base64, ctx.maxDim) };
                    }
                }
            }
            return { kind: "keep" as const, part };
        });
        const resolved = await Promise.all(tasks.map((t) => (t.kind === "image" ? t.promise : Promise.resolve(null))));
        const changed: unknown[] = [];
        const logs: PendingCompressionLog[] = [];
        let any = false;
        for (let i = 0; i < tasks.length; i++) {
            const t = tasks[i]!;
            const r = resolved[i] ?? null;
            if (t.kind === "image" && r) {
                any = true;
                logs.push({ ref: t.imgRef, res: r });
                changed.push({ ...t.p, image_url: { ...(asPart(t.p.image_url) ?? {}), url: `data:${outputMimeFor(t.d.mediaType, r.mime)};base64,${r.base64}` } });
                changed.push({ type: "text", text: noteFor(ctx, t.imgRef, r) });
                continue;
            }
            changed.push(t.part);
        }
        if (!any) return undefined;
        return { messages: [{ ...m, rawOpenaiContentParts: changed }], logs };
    }
    if (m.rawOpenaiContent !== undefined) {
        const p = asPart(m.rawOpenaiContent);
        if (!p || p.type !== "image_url") return undefined;
        const url = asPart(p.image_url)?.url;
        if (typeof url !== "string" || !url.startsWith("data:")) return undefined;
        const d = parseDataUrl(url);
        if (!d) return undefined;
        const r = await rescaleImage(d.mediaType, d.base64, ctx.maxDim);
        if (!r) return undefined;
        // Convert the singular sidecar to the plural one carrying the note —
        // the codec prefers rawOpenaiContentParts when present, so the copy
        // drops the singular fields instead of double-rendering.
        const copy: BiliMessage = {
            ...m,
            rawOpenaiContentParts: [
                { ...p, image_url: { ...(asPart(p.image_url) ?? {}), url: `data:${outputMimeFor(d.mediaType, r.mime)};base64,${r.base64}` } },
                { type: "text", text: noteFor(ctx, ref, r) },
            ],
        };
        delete copy.rawOpenaiContent;
        delete copy.imageBase64;
        delete copy.imageMediaType;
        return { messages: [copy], logs: [{ ref, res: r }] };
    }
    return undefined;
}

function googleInlineData(part: Part): { key: "inlineData" | "inline_data"; inline: Part; explicitMime?: string; data: string } | undefined {
    for (const key of ["inlineData", "inline_data"] as const) {
        const inline = asPart(part[key]);
        if (inline && typeof inline.data === "string") {
            const explicitMime = typeof inline.mimeType === "string"
                ? inline.mimeType
                : typeof inline.mime_type === "string"
                    ? inline.mime_type
                    : undefined;
            return { key, inline, explicitMime, data: inline.data };
        }
    }
    return undefined;
}

function collectStringValues(value: unknown, out: string[], depth = 0): void {
    if (depth > 8 || value == null) return;
    if (typeof value === "string") {
        out.push(value);
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value) collectStringValues(item, out, depth + 1);
        return;
    }
    if (typeof value === "object") {
        for (const v of Object.values(value as Record<string, unknown>)) {
            collectStringValues(v, out, depth + 1);
        }
    }
}

async function rescaleGoogle(m: BiliMessage, ctx: RescaleCtx): Promise<RescaledMessageResult | undefined> {
    if (!Array.isArray(m.rawGoogleParts)) return undefined;
    const parts = m.rawGoogleParts as unknown[];
    const ref = refFor(ctx.session, m.id);
    // Protected messages have an explicit shared sentinel, unlike unassigned
    // synthetic messages. The original cannot be recovered by that handle.
    if (ctx.toolArmed && ref === undefined && ctx.session.state.messageRefs.byRaw[m.id] !== undefined) return undefined;
    let imageIdx = 0;

    type TopInlineTask = { kind: "top"; part: unknown; p: Part; inline: NonNullable<ReturnType<typeof googleInlineData>>; mime: string; imgRef: string | undefined; promise: Promise<RescaledImage | null> };
    type SubInlineTask = { kind: "sub"; sub: unknown; sp: Part; inline: NonNullable<ReturnType<typeof googleInlineData>>; mime: string; imgRef: string | undefined; promise: Promise<RescaledImage | null> };
    type SubKeepTask = { kind: "sub-keep"; sub: unknown };
    type FrTask = { kind: "fr"; part: unknown; p: Part; fr: Part; subTasks: Array<SubInlineTask | SubKeepTask> };
    type KeepTask = { kind: "keep"; part: unknown };
    type PartTask = TopInlineTask | FrTask | KeepTask;

    const partTasks: PartTask[] = [];
    const pendingPromises: Promise<RescaledImage | null>[] = [];
    const slotOf = (promise: Promise<RescaledImage | null>): number => {
        const idx = pendingPromises.length;
        pendingPromises.push(promise);
        return idx;
    };
    const topSlots = new Map<TopInlineTask, number>();
    const subSlots = new Map<SubInlineTask, number>();

    for (const part of parts) {
        const p = asPart(part);
        if (p) {
            const topInline = googleInlineData(p);
            const topMime = topInline ? resolveGoogleInlineImageMime(topInline.explicitMime, topInline.data) : undefined;
            if (topInline && topMime) {
                const imgRef = indexedImageRef(ref, imageIdx++);
                if (!matchesOriginalImageReceipt(topInline.data, parts)) {
                    const task: TopInlineTask = { kind: "top", part, p, inline: topInline, mime: topMime, imgRef, promise: rescaleImage(topMime, topInline.data, ctx.maxDim) };
                    topSlots.set(task, slotOf(task.promise));
                    partTasks.push(task);
                    continue;
                }
            }
            const fr = asPart(p.functionResponse);
            if (fr && Array.isArray(fr.parts)) {
                const frParts = fr.parts as unknown[];
                let receiptSources: unknown[] | undefined;
                const getReceiptSources = (): unknown[] => {
                    if (receiptSources === undefined) {
                        const responseTexts: string[] = [];
                        collectStringValues(fr.response, responseTexts);
                        receiptSources = [
                            ...frParts,
                            ...responseTexts.map((text) => ({ text })),
                        ];
                    }
                    return receiptSources;
                };
                const subTasks: Array<SubInlineTask | SubKeepTask> = [];
                for (const sub of frParts) {
                    const sp = asPart(sub);
                    if (sp) {
                        const subInline = googleInlineData(sp);
                        const subMime = subInline ? resolveGoogleInlineImageMime(subInline.explicitMime, subInline.data) : undefined;
                        if (subInline && subMime) {
                            const imgRef = indexedImageRef(ref, imageIdx++);
                            if (!matchesOriginalImageReceipt(subInline.data, getReceiptSources())) {
                                const st: SubInlineTask = { kind: "sub", sub, sp, inline: subInline, mime: subMime, imgRef, promise: rescaleImage(subMime, subInline.data, ctx.maxDim) };
                                subSlots.set(st, slotOf(st.promise));
                                subTasks.push(st);
                                continue;
                            }
                        }
                    }
                    subTasks.push({ kind: "sub-keep", sub });
                }
                partTasks.push({ kind: "fr", part, p, fr, subTasks });
                continue;
            }
        }
        partTasks.push({ kind: "keep", part });
    }

    if (pendingPromises.length === 0) return undefined;
    const resolved = await Promise.all(pendingPromises);
    // prepare can assign this ref after the first indexing pass. Confirm the
    // entire group is recoverable before advertising a downscaled copy.
    const index = ctx.session.incomingImageIndex;
    if (index && ref && !index.has(ref) && resolved.some(Boolean) &&
        !archiveImageGroup(index, ref, m, ctx.sessionId)) return undefined;

    const changed: unknown[] = [];
    const notes: string[] = [];
    const logs: PendingCompressionLog[] = [];
    let any = false;
    let rescaledFunctionResponse = false;

    for (const task of partTasks) {
        if (task.kind === "top") {
            const r = resolved[topSlots.get(task)!] ?? null;
            if (r) {
                any = true;
                logs.push({ ref: task.imgRef, res: r });
                const mimePatch = r.mime !== normalizeMime(task.mime) ? ("mimeType" in task.inline.inline ? { mimeType: r.mime } : "mime_type" in task.inline.inline ? { mime_type: r.mime } : task.inline.key === "inline_data" ? { mime_type: r.mime } : { mimeType: r.mime }) : {};
                changed.push({ ...task.p, [task.inline.key]: { ...task.inline.inline, ...mimePatch, data: r.base64 } });
                notes.push(noteFor(ctx, task.imgRef, r));
                continue;
            }
            changed.push(task.part);
            continue;
        }
        if (task.kind === "fr") {
            const changedFrParts: unknown[] = [];
            let frAny = false;
            for (const st of task.subTasks) {
                if (st.kind === "sub") {
                    const r = resolved[subSlots.get(st)!] ?? null;
                    if (r) {
                        any = true;
                        frAny = true;
                        rescaledFunctionResponse = true;
                        logs.push({ ref: st.imgRef, res: r });
                        const mimePatch = r.mime !== normalizeMime(st.mime) ? ("mimeType" in st.inline.inline ? { mimeType: r.mime } : "mime_type" in st.inline.inline ? { mime_type: r.mime } : st.inline.key === "inline_data" ? { mime_type: r.mime } : { mimeType: r.mime }) : {};
                        changedFrParts.push({ ...st.sp, [st.inline.key]: { ...st.inline.inline, ...mimePatch, data: r.base64 } });
                        notes.push(noteFor(ctx, st.imgRef, r));
                        continue;
                    }
                    changedFrParts.push(st.sub);
                } else {
                    changedFrParts.push(st.sub);
                }
            }
            if (frAny) {
                changed.push({ ...task.p, functionResponse: { ...task.fr, parts: changedFrParts } });
            } else {
                changed.push(task.part);
            }
            continue;
        }
        changed.push(task.part);
    }

    if (!any) return undefined;
    const isPureFunctionResponse =
        (m.role === "tool" || m.contentType === "tool-result") &&
        changed.length > 0 &&
        changed.every((part) => asPart(asPart(part)?.functionResponse) !== undefined);
    if (rescaledFunctionResponse || isPureFunctionResponse) {
        // coreToGoogle's toolResultParts returns rawGoogleParts verbatim when
        // every part is a functionResponse, ignoring m.text. Ride the note on
        // an adjacent user text message (matching rescaleAnthropic /
        // rescaleResponsesItem); coreToGoogle merges both into one user
        // content and normalizeGoogleUserPartOrder orders the text safely.
        const copy: BiliMessage = { ...m, rawGoogleParts: changed };
        const noteMsg: BiliMessage = { id: `acp_imgnote_${m.id}`, role: "user", contentType: "text", text: notes.join("\n") };
        return { messages: [copy, noteMsg], logs };
    }
    if (m.imagePart === true) {
        // #3642 / AC-R2-2: googleToCore sets imagePart: true on inlineData /
        // inline_data cores and coreToGoogle's contentParts intentionally skips
        // m.text when imagePart is true (preventing "<acp>" ref tags from
        // rendering as text parts). Ride the note on an adjacent core of the
        // same role (matching rescaleAnthropic / rescaleResponsesItem);
        // coreToGoogle merges same-role runs into one user or model content
        // without breaking role alternation.
        const copy: BiliMessage = { ...m, rawGoogleParts: changed };
        const noteMsg: BiliMessage = { id: `acp_imgnote_${m.id}`, role: m.role, contentType: "text", text: notes.join("\n") };
        return { messages: [copy, noteMsg], logs };
    }
    // The note appends to the core TEXT (never as a raw text part): the
    // codec's re-render path drops raw text parts whose joined value diverges
    // from m.text, but a changed m.text re-renders cleanly with every
    // non-text part kept verbatim.
    const text = (m.text ?? "") + ((m.text ?? "").length > 0 ? "\n\n" : "") + notes.join("\n");
    return { messages: [{ ...m, rawGoogleParts: changed, text }], logs };
}

async function rescaleResponsesItem(m: BiliMessage, ctx: RescaleCtx): Promise<RescaledMessageResult | undefined> {
    const item = asPart(m.rawResponsesItem);
    if (!item) return undefined;
    const toolOutput = item.type === "function_call_output" || item.type === "custom_tool_call_output";
    const partsKey = toolOutput ? "output" : item.type === "message" ? "content" : undefined;
    if (partsKey === undefined || !Array.isArray(item[partsKey])) return undefined;
    const content = item[partsKey] as unknown[];
    const ref = refFor(ctx.session, m.id);

    // Split multi-part user image cores (#3642/#7824): each imagePart core owns
    // exactly ONE image in incomingImageIndex (bare ref, never mNNNNN[-1]) and
    // carries rawResponseImagePart + imageBase64 while sharing rawResponsesItem.
    if (!toolOutput && m.imagePart === true) {
        const rawImgPart = asPart(m.rawResponseImagePart);
        let mediaType = m.imageMediaType;
        let origB64 = typeof m.imageBase64 === "string" && m.imageBase64.length > 0 ? m.imageBase64 : undefined;
        let origUrl: string | undefined;
        if (rawImgPart?.type === "input_image" && typeof rawImgPart.image_url === "string" && rawImgPart.image_url.startsWith("data:")) {
            const parsed = parseDataUrl(rawImgPart.image_url);
            if (parsed) {
                mediaType = parsed.mediaType;
                origB64 = parsed.base64;
                origUrl = rawImgPart.image_url;
            }
        }
        if (!origB64) return undefined;
        const mt = mediaType ?? "image/png";
        const r = await rescaleImage(mt, origB64, ctx.maxDim);
        if (!r) return undefined;
        const outMt = outputMimeFor(mt, r.mime);
        const newUrl = `data:${outMt};base64,${r.base64}`;
        const nextRawImgPart = rawImgPart
            ? { ...rawImgPart, type: "input_image" as const, image_url: newUrl }
            : undefined;
        let replacedInItem = false;
        const nextContent = content.map((part) => {
            if (replacedInItem) return part;
            const p = asPart(part);
            if (!p || p.type !== "input_image" || typeof p.image_url !== "string") return part;
            if ((origUrl && p.image_url === origUrl) || (!origUrl && parseDataUrl(p.image_url)?.base64 === origB64)) {
                replacedInItem = true;
                return { ...p, image_url: newUrl };
            }
            return part;
        });
        const copy: BiliMessage = {
            ...m,
            imageBase64: r.base64,
            imageMediaType: outMt,
            ...(nextRawImgPart ? { rawResponseImagePart: nextRawImgPart } : {}),
            ...(replacedInItem ? { rawResponsesItem: { ...item, [partsKey]: nextContent } } : {}),
        };
        const noteMsg: BiliMessage = { id: `acp_imgnote_${m.id}`, role: "user", contentType: "text", text: noteFor(ctx, ref, r) };
        return { messages: [copy, noteMsg], logs: [{ ref, res: r }] };
    }

    let imageIdx = 0;
    const tasks = content.map((part) => {
        const p = asPart(part);
        if (p?.type === "input_image" && typeof p.image_url === "string" && p.image_url.startsWith("data:")) {
            const d = parseDataUrl(p.image_url);
            if (d) {
                const imgRef = indexedImageRef(ref, imageIdx++);
                if (!(toolOutput && matchesOriginalImageReceipt(d.base64, content))) {
                    return { kind: "image" as const, part, p, d, imgRef, promise: rescaleImage(d.mediaType, d.base64, ctx.maxDim) };
                }
            }
        }
        return { kind: "keep" as const, part };
    });
    const resolved = await Promise.all(tasks.map((t) => (t.kind === "image" ? t.promise : Promise.resolve(null))));
    const changed: unknown[] = [];
    const notes: string[] = [];
    const logs: PendingCompressionLog[] = [];
    for (let i = 0; i < tasks.length; i++) {
        const t = tasks[i]!;
        const r = resolved[i] ?? null;
        if (t.kind === "image" && r) {
            logs.push({ ref: t.imgRef, res: r });
            notes.push(noteFor(ctx, t.imgRef, r));
            changed.push({ ...t.p, image_url: `data:${outputMimeFor(t.d.mediaType, r.mime)};base64,${r.base64}` });
            // NO note part inside the item: coreToResponses' verbatim
            // condition compares the item's display text against
            // m.text — an inserted text part breaks the round-trip and
            // silently drops the image. The annotation rides a
            // separate adjacent message instead.
            continue;
        }
        changed.push(t.part);
    }
    if (notes.length === 0) return undefined;
    const copy: BiliMessage = { ...m, rawResponsesItem: { ...item, [partsKey]: changed } };
    const joinedNotes = notes.join("\n");
    if (toolOutput) return { messages: [{ ...copy, text: `${m.text ?? ""}\n\n${joinedNotes}` }], logs };
    const noteMsg: BiliMessage = { id: `acp_imgnote_${m.id}`, role: "user", contentType: "text", text: joinedNotes };
    return { messages: [copy, noteMsg], logs };
}

async function rescaleBareSidecar(m: BiliMessage, ctx: RescaleCtx): Promise<RescaledMessageResult | undefined> {
    if (typeof m.imageBase64 !== "string" || m.imageBase64.length === 0) return undefined;
    const r = await rescaleImage(m.imageMediaType ?? "image/png", m.imageBase64, ctx.maxDim);
    if (!r) return undefined;
    const ref = refFor(ctx.session, m.id);
    const note = noteFor(ctx, ref, r);
    const text = (m.text ?? "") + ((m.text ?? "").length > 0 ? "\n\n" : "") + note;
    return {
        messages: [{ ...m, imageBase64: r.base64, ...(m.imageMediaType ? { imageMediaType: outputMimeFor(m.imageMediaType, r.mime) } : r.mime !== "image/png" ? { imageMediaType: r.mime } : {}), text }],
        logs: [{ ref, res: r }],
    };
}

/** The shared egress pass: walks the generic message structure once and
 *  returns a NEW array (untouched messages keep their object identity).
 *  No-op (same array) when the feature is disabled or nothing qualifies. */
export async function applyImageRescalePass(messages: BiliMessage[], ctx: RescaleCtx): Promise<BiliMessage[]> {
    if (!imageRescaleEnabled()) return messages;
    const handledList = await Promise.all(messages.map((m): Promise<RescaledMessageResult | undefined> => {
        // STRUCTURAL LOOP GUARD: a acp_read_original_image result carries the
        // original bytes by design — re-shrinking it would recreate the #3266
        // read→resend→re-shrink cycle. Zero state: the marker is the tool
        // name on the message itself.
        if (m.toolName === READ_ORIGINAL_IMAGE_TOOL_NAME) return Promise.resolve(undefined);
        if (m.rawAnthropicBlock !== undefined) return rescaleAnthropic(m, ctx);
        if (Array.isArray(m.rawGoogleParts)) return rescaleGoogle(m, ctx);
        if (m.rawResponsesItem !== undefined) return rescaleResponsesItem(m, ctx);
        if (m.rawOpenaiContentParts !== undefined || m.rawOpenaiContent !== undefined) return rescaleOpenaiParts(m, ctx);
        if (m.imageBase64 !== undefined) return rescaleBareSidecar(m, ctx);
        return Promise.resolve(undefined);
    }));
    if (!handledList.some(Boolean)) return messages;
    const out: BiliMessage[] = [];
    for (let i = 0; i < messages.length; i++) {
        const handled = handledList[i];
        if (handled) {
            for (const entry of handled.logs) logCompression(ctx, entry.ref, entry.res);
            out.push(...handled.messages);
        } else {
            out.push(messages[i]!);
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Responses-API item-level walker (steady path only). patchResponsesInput
// rebuilds wire items from the RAW parsed input (input_image parts always come
// from slot.original), so the BiliMessage-level pass cannot reach the steady
// responses egress — this walker applies the same engine to the final
// ResponseInputItem[] instead. Annotations ride an input_text part directly
// after each shrunk input_image part in the same item's content/output array.
// ---------------------------------------------------------------------------

/** Resolve the mNNNNN ref of an image by matching its bytes against the
 *  session's incoming-image index (rebuilt from the raw inbound body every
 *  request). Ambiguous matches (same image under several refs) degrade to a
 *  size-only note rather than guess. Exported for the image-rescale
 *  receipt paths and their tests. */
export async function refForItemBytes(session: Session, mediaType: string, b64: string): Promise<string | undefined> {
    const index = session.incomingImageIndex;
    if (!index) return undefined;
    const want = b64Bytes(b64);
    const candidates: Array<{ baseRef: string; handle: string; mediaType: string; bytes: number; path: string }> = [];
    for (const [ref, entries] of index.entries()) {
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i]!;
            const handle = indexedImageRef(ref, i)!;
            if (e.bytes === want && e.mediaType === mediaType) candidates.push({ baseRef: ref, handle, mediaType: e.mediaType, bytes: e.bytes, path: e.path });
        }
    }
    if (candidates.length === 0) return undefined;
    // A resized outbound image can share its byte count with a different
    // original. Size/MIME only narrow the search; even a sole candidate must
    // still match its readable spill before the model is sent to that ref.
    // Duplicate identical bytes under the SAME baseRef are not ambiguous
    // (preserve the first matching handle); distinct baseRefs remain ambiguous.
    let matchedBaseRef: string | undefined;
    let matchedHandle: string | undefined;
    for (const c of candidates) {
        try {
            const buf = await readFile(c.path);
            if (buf.toString("base64") === b64) {
                if (matchedBaseRef !== undefined && matchedBaseRef !== c.baseRef) return undefined;
                if (matchedBaseRef === undefined) {
                    matchedBaseRef = c.baseRef;
                    matchedHandle = c.handle;
                }
            }
        } catch {
            // evicted spill — not the match
        }
    }
    return matchedHandle;
}

/** Egress pass for the responses steady path (see module header). No-op
 *  (same array) when disabled or nothing qualifies. */
export async function applyImageRescaleItems(items: unknown[], ctx: RescaleCtx): Promise<unknown[]> {
    if (!imageRescaleEnabled()) return items;
    // call_id → tool name, for the structural exemption on tool outputs.
    const nameByCallId = new Map<string, string>();
    for (const item of items) {
        const i = asPart(item);
        if ((i?.type === "function_call" || i?.type === "custom_tool_call") && typeof i.call_id === "string" && typeof i.name === "string") {
            nameByCallId.set(i.call_id, i.name);
        }
    }
    const processed = await Promise.all(items.map(async (item): Promise<{ item: unknown; logs: PendingCompressionLog[] }> => {
        const i = asPart(item);
        // Structural loop guard, item form: an output answering a
        // acp_read_original_image call carries the original image by design.
        if (i && (i.type === "function_call_output" || i.type === "custom_tool_call_output")
            && typeof i.call_id === "string"
            && nameByCallId.get(i.call_id) === READ_ORIGINAL_IMAGE_TOOL_NAME) {
            return { item, logs: [] };
        }
        // Image-bearing shapes on the Responses wire: user/message items
        // (content array) and tool outputs (output array — see
        // responsesToolImageParts, which models both).
        const partsKey = i?.type === "message" ? "content" : i?.type === "function_call_output" || i?.type === "custom_tool_call_output" ? "output" : undefined;
        if (partsKey !== undefined && i !== undefined && Array.isArray(i[partsKey])) {
            const parts = i[partsKey] as unknown[];
            const tasks = parts.map((part) => {
                const p = asPart(part);
                if (p?.type === "input_image" && typeof p.image_url === "string" && p.image_url.startsWith("data:")) {
                    const d = parseDataUrl(p.image_url);
                    if (d && !(partsKey === "output" && matchesOriginalImageReceipt(d.base64, parts))) {
                        return { kind: "image" as const, part, p, d, promise: rescaleImage(d.mediaType, d.base64, ctx.maxDim) };
                    }
                }
                return { kind: "keep" as const, part };
            });
            const resolved = await Promise.all(tasks.map((t) => (t.kind === "image" ? t.promise : Promise.resolve(null))));
            const changed: unknown[] = [];
            const logs: PendingCompressionLog[] = [];
            let any = false;
            for (let idx = 0; idx < tasks.length; idx++) {
                const t = tasks[idx]!;
                const r = resolved[idx] ?? null;
                if (t.kind === "image" && r) {
                    any = true;
                    const ref = await refForItemBytes(ctx.session, t.d.mediaType, t.d.base64);
                    logs.push({ ref, res: r });
                    changed.push({ ...t.p, image_url: `data:${outputMimeFor(t.d.mediaType, r.mime)};base64,${r.base64}` });
                    changed.push({ type: "input_text", text: noteFor(ctx, ref, r) });
                    continue;
                }
                changed.push(t.part);
            }
            if (any) {
                return { item: { ...i, [partsKey]: changed }, logs };
            }
        }
        return { item, logs: [] };
    }));
    const out: unknown[] = [];
    for (const entry of processed) {
        for (const l of entry.logs) logCompression(ctx, l.ref, l.res);
        out.push(entry.item);
    }
    return out;
}

// ---------------------------------------------------------------------------
// acp_read_original_image execution.
// ---------------------------------------------------------------------------

/** Execute acp_read_original_image: fetch the ORIGINAL bytes for a message ref
 *  from the local session storage (incoming-image index + spill dir) and
 *  return them as an image attachment — the tool result itself stays TEXT.
 *  Direct callers use the structural toolName exemption. PTC hosts must forward
 *  the receipt text beside the actual image in the SAME tool output. The digest
 *  is a caller-fabricable convention, not authenticated restore provenance. */
export async function executeReadOriginalImage(
    args: Record<string, unknown>,
    session: Session,
    log: Logger,
): Promise<ProxyToolResult & { image?: { base64: string; mediaType: string } }> {
    const ref = typeof args.ref === "string" ? args.ref.trim() : "";
    const parsed = parseImageRef(ref);
    if (!parsed) {
        return toolFail(`acp_read_original_image: invalid ref "${ref}" — pass the mNNNNN (or mNNNNN[-k] for multi-image messages) message ref quoted in the [bili] note beside the shrunken image.`);
    }
    let effectiveBaseRef = parsed.baseRef;
    let entries = session.incomingImageIndex?.get(effectiveBaseRef);
    let redirectPrefix = "";
    if ((!entries || entries.length === 0) && session.state.messageRefs?.byRef?.[effectiveBaseRef] === undefined) {
        const supersededRaw = session.restampSuperseded?.get(effectiveBaseRef);
        const liveRef = supersededRaw !== undefined ? session.state.messageRefs?.byRaw?.[supersededRaw] : undefined;
        const liveEntries = typeof liveRef === "string" && liveRef !== effectiveBaseRef ? session.incomingImageIndex?.get(liveRef) : undefined;
        if (liveEntries && liveEntries.length > 0 && typeof liveRef === "string") {
            redirectPrefix = `[Note: #${effectiveBaseRef} -> #${liveRef} after ledger alignment]\n`;
            effectiveBaseRef = liveRef;
            entries = liveEntries;
        }
    }
    if (!entries || entries.length === 0) {
        return toolFail(`acp_read_original_image: no original image stored for ${ref} (it may no longer ride the conversation history). Work from the downscaled version you already have.`);
    }
    const effectiveRefLabel = parsed.index !== undefined ? `${effectiveBaseRef}[-${parsed.index}]` : effectiveBaseRef;
    const idx = parsed.index ?? 0;
    if (idx < 0 || idx >= entries.length) {
        const available = entries.map((_, i) => (i === 0 ? effectiveBaseRef : `${effectiveBaseRef}[-${i}]`)).join(", ");
        return toolFail(`acp_read_original_image: image index ${idx} is out of range for ${effectiveBaseRef} (${entries.length} stored image(s): ${available}).`);
    }
    const entry = entries[idx]!;
    let buf: Buffer;
    try {
        buf = await readFile(entry.path);
    } catch {
        return toolFail(`acp_read_original_image: the original for ${effectiveRefLabel} was evicted from local storage; it becomes readable again while the image rides the resent history.`);
    }
    const counterMeta = session.metadata.imageRescaleReads;
    const counter = counterMeta && typeof counterMeta === "object"
        ? (counterMeta as { count: number; bytes: number })
        : { count: 0, bytes: 0 };
    counter.count += 1;
    counter.bytes += buf.length;
    session.metadata.imageRescaleReads = counter;
    log("info", `[${session.id}] [image-rescale] acp_read_original_image ${effectiveRefLabel}: ${entry.width ?? "?"}x${entry.height ?? "?"}/${formatKb(buf.length)}KB session-cumulative ${counter.count} read(s)/${formatKb(counter.bytes)}KB`);
    // The receipt always names the local spill path: on the loop/injection
    // lanes the bytes also ride an ephemeral carrier message (see the loop's
    // proxyResults handling), but on the plugin lane the string tool protocol
    // carries TEXT only — the host agent opens this file with its own tools.
    const dims = `${entry.width ?? "?"}x${entry.height ?? "?"}`;
    return {
        ...toolOk(`${redirectPrefix}Original image for ${effectiveRefLabel} restored (${dims}, ${formatKb(buf.length)}KB${entry.mediaType ? `, ${entry.mediaType}` : ""}). Local copy: ${entry.path}. It is larger than the downscaled copy you saw — use it for fine detail (small text, colors, alignment).\nBillion original image receipt v1 sha256=${createHash("sha256").update(buf).digest("hex")}`),
        image: { base64: buf.toString("base64"), mediaType: entry.mediaType },
    };
}
