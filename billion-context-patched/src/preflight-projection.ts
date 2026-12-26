import type { Config, CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { normalizeBatchPruneLedger, replayBatchPruneCommitted } from "./batch-prune.js";
import { contentStoreOf, retrieveToolName } from "./ccr-store.js";
import type { ResolvedKernelConfig } from "./compress-settings.js";
import type { Session } from "./session.js";

export function preflightProjection(session: Session, config: Config, messages: CoreMessage[]): CoreMessage[] {
    const settings = config as ResolvedKernelConfig;
    if (!settings.batchPrune?.enabled || !session.metadata.batchPrune) return messages;
    return replayBatchPruneCommitted(messages as BiliMessage[], normalizeBatchPruneLedger(session.metadata.batchPrune), {
        refByRawId: session.state.messageRefs.byRaw,
        recoverableRefs: new Set(session.incomingImageIndex?.keys()),
        contentStore: contentStoreOf(session),
        retrieveToolName: retrieveToolName(session),
        maxHeadChars: settings.ccr?.maxHeadChars,
    }).messages;
}
