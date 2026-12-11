import type { Session } from "./session.js";

/** In-memory resident session table, isolated as a leaf module so persist.ts
 *  can read resident sessions without forming a runtime cycle with session.ts. */
export const sessions = new Map<string, Session>();

/** Read-only in-memory lookup. Unlike getSession, never creates or reloads a
 *  session — used by the plugin tool API, which must not conjure state for a
 *  conversation it has never seen. */
export function peekSession(id: string): Session | undefined {
    return sessions.get(id);
}
