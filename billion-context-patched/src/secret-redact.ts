/**
 * Deterministic, linear-time credential redaction for live tool outputs and
 * committed compression summaries.
 *
 * Design invariants:
 * - Zero randomness or wall-clock output (Prompt Cache byte-identical replay).
 * - Strictly idempotent: running twice produces identical output with changed=false.
 * - Linear time without catastrophic backtracking (PEM blocks scanned with indexOf).
 * - High-confidence patterns only to avoid corrupting normal code identifiers or docs.
 */

interface SecretRedactResult {
    text: string;
    changed: boolean;
    redactedCount: number;
    kinds: string[];
}

interface SecretRule {
    kind: string;
    re: RegExp;
    format: (...args: string[]) => string | null;
    context?: (offset: number, input: string, match: string) => boolean;
}

const PLACEHOLDER_SECRETS = new Set([
    "password",
    "passwd",
    "secret",
    "changeme",
    "your_password",
    "your-password",
    "your_secret",
    "your-secret",
    "placeholder",
    "example",
    "dummy",
    "testpass",
    "testpassword",
    "postgres",
    "root",
    "admin",
    "123456",
    "12345678",
    "undefined",
    "null",
    "true",
    "false",
    "none",
    "empty",
    "redacted",
    "n/a",
    "na",
]);

function tailHint(secret: string): string {
    if (secret.length < 12) return "";
    return `:…${secret.slice(-4)}`;
}

function tokenTag(kind: string, secret: string): string {
    return `[REDACTED:${kind}${tailHint(secret)}]`;
}

function isPlaceholderValue(value: string): boolean {
    const trimmed = value.trim();
    if (trimmed.length === 0) return true;
    if (trimmed.startsWith("[REDACTED:")) return true;
    if (trimmed.startsWith("<masked")) return true;
    if (trimmed.startsWith("<") && trimmed.endsWith(">")) return true;
    if (trimmed.startsWith("${") && trimmed.endsWith("}")) return true;
    if (trimmed.startsWith("$") && /^[A-Z0-9_]+$/.test(trimmed.slice(1))) return true;
    if (/^[*xX.#_-]+$/.test(trimmed)) return true;
    const lower = trimmed.toLowerCase();
    if (PLACEHOLDER_SECRETS.has(lower)) return true;
    if (/^(?:your|my|example|sample|dummy|fake|test)[_-]/.test(lower)) return true;
    return false;
}

const NPMRC_REGISTRY_PREFIX_RE = /(?:^|[\s"'`(])\/\/[^\s/:][^/\s]*\/[^\s"'`]*$/;

const ODBC_PEER_ATTR_RE =
    /(?:^|[;,"'`(\s])(?:Server|Data[ \t]+Source|Database|Initial[ \t]+Catalog|Uid|User[ \t]+ID|Driver|Provider|Trusted_Connection|TrustServerCertificate|Encrypt|DSN)[ \t]*=/gi;

function hasOdbcConnectionContext(offset: number, input: string, match: string): boolean {
    const before = input.slice(Math.max(0, offset - 20), offset);
    if (/(?:^|[^\w$])(?:const|let|var)\s+$/i.test(before)) return false;
    const winStart = Math.max(0, offset - 512);
    const winEnd = Math.min(input.length, offset + match.length + 512);
    const lineStart = input.lastIndexOf("\n", offset);
    const lineEnd = input.indexOf("\n", offset + match.length);
    const start = lineStart >= winStart ? lineStart + 1 : winStart;
    const end = lineEnd !== -1 && lineEnd <= winEnd ? lineEnd : winEnd;
    const lineSlice = input.slice(start, end);
    if (!lineSlice.includes(";")) return false;
    ODBC_PEER_ATTR_RE.lastIndex = 0;
    let peer: RegExpExecArray | null;
    while ((peer = ODBC_PEER_ATTR_RE.exec(lineSlice)) !== null) {
        const beforePeer = lineSlice.slice(Math.max(0, peer.index - 20), peer.index);
        if (!/(?:^|[^\w$])(?:const|let|var)\s+$/i.test(beforePeer)) return true;
    }
    return false;
}

/** Replace PEM and PGP private key blocks using linear indexOf scanning (immune to ReDoS). */
function redactPemPrivateKeys(input: string): { text: string; count: number; kinds: string[] } {
    const BEGIN_PREFIX = "-----BEGIN ";
    const END_PREFIX = "-----END ";
    const PEM_SUFFIX = "PRIVATE KEY-----";
    const PGP_SUFFIX = "PGP PRIVATE KEY BLOCK-----";

    if (!input.includes(PEM_SUFFIX) && !input.includes(PGP_SUFFIX)) {
        return { text: input, count: 0, kinds: [] };
    }

    let cursor = 0;
    let count = 0;
    let out = "";
    const kinds = new Set<string>();

    while (cursor < input.length) {
        const beginIdx = input.indexOf(BEGIN_PREFIX, cursor);
        if (beginIdx === -1) break;
        const headerEnd = input.indexOf("-----", beginIdx + BEGIN_PREFIX.length);
        if (headerEnd === -1) break;
        const header = input.slice(beginIdx, headerEnd + 5);
        const isPgp = header === `${BEGIN_PREFIX}${PGP_SUFFIX}`;
        const isPem = !isPgp && header.endsWith(PEM_SUFFIX);
        if ((!isPgp && !isPem) || header.length > 64 || header.includes("\n")) {
            out += input.slice(cursor, beginIdx + BEGIN_PREFIX.length);
            cursor = beginIdx + BEGIN_PREFIX.length;
            continue;
        }

        const endSearchStart = headerEnd + 5;
        const endMarkerIdx = input.indexOf(END_PREFIX, endSearchStart);
        if (endMarkerIdx === -1) {
            out += input.slice(cursor, endSearchStart);
            cursor = endSearchStart;
            continue;
        }
        const footerEnd = input.indexOf("-----", endMarkerIdx + END_PREFIX.length);
        if (footerEnd === -1) {
            out += input.slice(cursor, endSearchStart);
            cursor = endSearchStart;
            continue;
        }
        const footer = input.slice(endMarkerIdx, footerEnd + 5);
        const footerMatches = isPgp
            ? footer === `${END_PREFIX}${PGP_SUFFIX}`
            : footer.endsWith(PEM_SUFFIX);
        if (!footerMatches || footer.length > 64 || footer.includes("\n")) {
            out += input.slice(cursor, endSearchStart);
            cursor = endSearchStart;
            continue;
        }

        const kind = isPgp ? "private_key_pgp" : "private_key_pem";
        out += input.slice(cursor, beginIdx);
        out += `[REDACTED:${kind}]`;
        cursor = footerEnd + 5;
        count++;
        kinds.add(kind);
    }

    if (count === 0) return { text: input, count: 0, kinds: [] };
    out += input.slice(cursor);
    return { text: out, count, kinds: [...kinds] };
}

// A tool can return an HTTP trace directly or as a JSON-escaped string.
const COOKIE_PAIR = String.raw`[\w!#$%&'*+.^|~-]+=(?:\\"[^"\\,;\r\n]*\\"|"[^",;\r\n]*"|[^\s;,"\\]*)`;

const SECRET_RULES: readonly SecretRule[] = [
    // Anthropic API keys (sk-ant-api03-... or sk-ant-...)
    {
        kind: "anthropic_key",
        re: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}\b/g,
        format: (match) => tokenTag("anthropic_key", match),
    },
    // OpenAI scoped keys (sk-proj-..., sk-svcacct-..., sk-admin-...) and legacy T3BlbkFJ keys
    {
        kind: "openai_key",
        re: /\bsk-(?:(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{16,}T3BlbkFJ[A-Za-z0-9]{16,})\b/g,
        format: (match) => tokenTag("openai_key", match),
    },
    // Google / Gemini API keys (AIza + 35 base64url chars)
    {
        kind: "google_api_key",
        re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
        format: (match) => tokenTag("google_api_key", match),
    },
    // Google OAuth2 access tokens (ya29.<payload>)
    {
        kind: "google_oauth_token",
        re: /(?<![A-Za-z0-9._-])ya29\.[0-9A-Za-z._-]{20,}/g,
        format: (match) => tokenTag("google_oauth_token", match),
    },
    // Google OAuth2 refresh tokens (1//0...)
    {
        kind: "google_refresh_token",
        re: /(?<![A-Za-z0-9_/-])1\/\/0[0-9A-Za-z_-]{20,}(?![A-Za-z0-9_-])/g,
        format: (match) => tokenTag("google_refresh_token", match),
    },
    // Explicit Google API key header/kv pairs (e.g. x-goog-api-key: <secret>)
    {
        kind: "google_api_key",
        re: /(\bx-goog-api-key\b["']?[ \t]*[:=][ \t]*)(["']?)([A-Za-z0-9._~+\/-]{12,128})\2/gi,
        format: (_match, prefix, quote, value) => {
            if (isPlaceholderValue(value)) return null;
            return `${prefix}${quote}${tokenTag("google_api_key", value)}${quote}`;
        },
    },
    // GitHub classic & fine-grained PATs
    {
        kind: "github_token",
        re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
        format: (match) => tokenTag("github_token", match),
    },
    // GitLab PATs
    {
        kind: "gitlab_token",
        re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
        format: (match) => tokenTag("gitlab_token", match),
    },
    // npm access tokens
    {
        kind: "npm_token",
        re: /(?<![A-Za-z0-9_-])npm_[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/g,
        format: (match) => tokenTag("npm_token", match),
    },
    // PyPI API tokens
    {
        kind: "pypi_token",
        re: /(?<![A-Za-z0-9_-])pypi-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
        format: (match) => tokenTag("pypi_token", match),
    },
    // Docker personal access tokens
    {
        kind: "docker_pat",
        re: /(?<![A-Za-z0-9_-])dckr_pat_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
        format: (match) => tokenTag("docker_pat", match),
    },
    // Hugging Face tokens
    {
        kind: "huggingface_token",
        re: /(?<![A-Za-z0-9_-])hf_[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/g,
        format: (match) => tokenTag("huggingface_token", match),
    },
    // Groq API keys
    {
        kind: "groq_key",
        re: /(?<![A-Za-z0-9_-])gsk_[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/g,
        format: (match) => tokenTag("groq_key", match),
    },
    // OpenRouter API keys
    {
        kind: "openrouter_key",
        re: /(?<![A-Za-z0-9_-])sk-or-v1-[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/g,
        format: (match) => tokenTag("openrouter_key", match),
    },
    // AWS access key IDs (AKIA / ASIA + 16 uppercase alnum)
    {
        kind: "aws_access_key",
        re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
        format: (match) => tokenTag("aws_access_key", match),
    },
    // Slack tokens (xoxb-, xoxp-, xoxa-, xoxr-, xoxs-)
    {
        kind: "slack_token",
        re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
        format: (match) => tokenTag("slack_token", match),
    },
    // Stripe live / test secret & restricted keys
    {
        kind: "stripe_key",
        re: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{20,}\b/g,
        format: (match) => tokenTag("stripe_key", match),
    },
    // Bearer JWT tokens (three base64url segments starting with eyJ)
    {
        kind: "bearer_jwt",
        re: /\b(Bearer[ \t]+)(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/gi,
        format: (_match, prefix, jwt) => `${prefix}${tokenTag("bearer_jwt", jwt)}`,
    },
    // Standalone JWT tokens (both header and payload base64url JSON objects starting with eyJ)
    {
        kind: "jwt",
        re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
        format: (match) => tokenTag("jwt", match),
    },
    // High-confidence opaque Bearer tokens (non-JWT, >=20 chars with digits/entropy)
    {
        kind: "bearer_token",
        re: /\b(Bearer[ \t]+)([A-Za-z0-9._~+\/-]{20,}={0,2})(?![A-Za-z0-9._~+\/=-])/gi,
        format: (_match, prefix, tok) => {
            if (isPlaceholderValue(tok)) return null;
            if (/^eyJ/i.test(tok) || !/\d/.test(tok)) return null;
            return `${prefix}${tokenTag("bearer_token", tok)}`;
        },
    },
    // Explicit HTTP headers also identify short credentials that are too
    // ambiguous in prose. Keep more specific vendor/JWT tags from above.
    {
        kind: "http_auth",
        re: /(\b(?:proxy-)?authorization["']?[ \t]*:[ \t]*["']?(?:Basic|Bearer)[ \t]+)([A-Za-z0-9._~+\/-]+=*)(?![A-Za-z0-9._~+\/=-])/gi,
        // A complete documentation placeholder is safe. A "your_" or
        // "test_" prefix alone cannot excuse an explicit HTTP credential.
        format: (_match, prefix, value) => value === "your_access_token_here" && /Bearer[ \t]+$/i.test(prefix)
            ? null : prefix + "[REDACTED:http_auth]",
    },
    // Require a cookie pair. Quoted JSON fields can contain escaped quotes,
    // and an empty value must not consume the closing quote and next key.
    {
        kind: "http_cookie",
        re: /(\b(?:set-)?cookie["']?[ \t]*:[ \t]*)(["'])(?=[\w!#$%&'*+.^|~-]+=)(?:\\[^\r\n]|(?!\2)[^\\\r\n])*\2/gi,
        format: (_match, prefix, quote) => prefix + quote + "[REDACTED:http_cookie]" + quote,
    },
    {
        kind: "http_cookie",
        re: new RegExp(String.raw`(\b(?:set-)?cookie[ \t]*:[ \t]*)${COOKIE_PAIR}(?:;[ \t]*${COOKIE_PAIR})*`, "gi"),
        format: (_match, prefix) => prefix + "[REDACTED:http_cookie]",
    },
    // PowerShell $env:* secret assignments (keep variable name, mask value only)
    {
        kind: "powershell_env_secret",
        re: /(\$env:[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[ \t]*=[ \t]*)(['"]?)([^\s'"]{8,})\2/gi,
        format: (_match, prefix, quote, rawVal) => {
            let value = rawVal;
            let trailing = "";
            if (!quote && value.endsWith(";")) {
                value = value.slice(0, -1);
                trailing = ";";
            }
            if (value.length < 8 || isPlaceholderValue(value) || /^\$env:[A-Za-z0-9_]+$/i.test(value)) return null;
            return `${prefix}${quote}${tokenTag("powershell_env_secret", value)}${quote}${trailing}`;
        },
    },
    // .npmrc authToken entries (//registry/:_authToken=...)
    {
        kind: "npmrc_auth_token",
        re: /(:_authToken=)(["']?)([A-Za-z0-9._~+/=-]{8,})\2(?=$|[\s;#"'`),\]}])/g,
        context: (offset, input) => {
            const lineStart = input.lastIndexOf("\n", offset);
            const prefix = input.slice(Math.max(lineStart + 1, offset - 256), offset);
            return NPMRC_REGISTRY_PREFIX_RE.test(prefix) || !/[/([]$/.test(prefix);
        },
        format: (_match, prefix, quote, value) => {
            if (isPlaceholderValue(value)) return null;
            if (!/[A-Za-z0-9]/.test(value)) return null;
            return `${prefix}${quote}${tokenTag("npmrc_auth_token", value)}${quote}`;
        },
    },
    // Database / proxy / HTTP URL inline credentials (scheme://user:PASS@host)
    {
        kind: "url_password",
        // RFC 3986: authority userinfo cannot contain '/', '?', '#', '[', or ']';
        // matching through the last '@' before host[:port] scrubs passwords that
        // contain '@' while leaving path/query/fragment '@' literals untouched.
        re: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|socks5h?|https?):\/\/[^:\s/@"'<>?#[\]`]{0,64}:)([^/\s"'<>?#[\]`]{1,128})(@(?=(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+)(?::\d{1,5})?(?:[/?#\s"'<>),;\]}\\`]|$)))/gi,
        format: (_match, head, pass, at) => {
            if (isPlaceholderValue(pass)) return null;
            if (/^https?:\/\//i.test(head) && /^\d{1,5}[,;)]/.test(pass)) return null;
            return `${head}[REDACTED:url_password]${at}`;
        },
    },
    // ODBC connection string passwords (Password=... / Pwd=...)
    {
        kind: "odbc_password",
        re: /((?<![.$\w])(?:Password|Pwd)[ \t]*=[ \t]*)(?![=>])([^;\s"']+)/gi,
        context: hasOdbcConnectionContext,
        format: (_match, prefix, value) => {
            if (isPlaceholderValue(value)) return null;
            if (/^[A-Za-z_$][A-Za-z0-9_$.]*\(/.test(value)) return null;
            if (/^(?:process\.env|os\.environ|env|config|opts|options|req|ctx|this)\./i.test(value)) return null;
            return `${prefix}${tokenTag("odbc_password", value)}`;
        },
    },
];

/**
 * Deterministically redact high-confidence credentials in arbitrary text.
 * Returns `{ text, changed, redactedCount, kinds }`.
 */
export function redactSecretsInText(input: string): SecretRedactResult {
    if (typeof input !== "string" || input.length < 9) {
        return { text: input, changed: false, redactedCount: 0, kinds: [] };
    }

    let current = input;
    let totalCount = 0;
    const kindsSet = new Set<string>();

    const pem = redactPemPrivateKeys(current);
    if (pem.count > 0) {
        current = pem.text;
        totalCount += pem.count;
        for (const k of pem.kinds) kindsSet.add(k);
    }

    for (const rule of SECRET_RULES) {
        rule.re.lastIndex = 0;
        let ruleHits = 0;
        const next = current.replace(rule.re, (...args: unknown[]) => {
            const match = args[0] as string;
            const hasNamedGroups = typeof args[args.length - 1] === "object" && args[args.length - 1] !== null;
            const tailLen = hasNamedGroups ? 3 : 2;
            const offset = args[args.length - tailLen] as number;
            const full = args[args.length - tailLen + 1] as string;
            if (rule.context && !rule.context(offset, full, match)) return match;
            // Capture groups precede offset & full string in String.prototype.replace callback.
            const captures = args.slice(1, -tailLen).filter((v): v is string => typeof v === "string");
            const replacement = rule.format(match, ...captures);
            if (replacement === null || replacement === match) return match;
            ruleHits++;
            return replacement;
        });
        if (ruleHits > 0) {
            current = next;
            totalCount += ruleHits;
            kindsSet.add(rule.kind);
        }
    }

    if (totalCount === 0 || current === input) {
        return { text: input, changed: false, redactedCount: 0, kinds: [] };
    }
    return {
        text: current,
        changed: true,
        redactedCount: totalCount,
        kinds: [...kindsSet],
    };
}
