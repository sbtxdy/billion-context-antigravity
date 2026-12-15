import * as posixPath from "node:path/posix";

const WINDOWS_DRIVE_RE = /^([a-zA-Z]):(?:\/(.*))?$/;
const FILE_URI_PREFIX_RE = /^file:\/\//i;
const PERCENT_HEX_RE = /%[0-9a-fA-F]{2}/g;

function decodeFileUriPath(raw: string): string {
    if (!raw.includes("%")) return raw;
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw.replace(PERCENT_HEX_RE, (seq) => {
            try {
                return decodeURIComponent(seq);
            } catch {
                return seq;
            }
        });
    }
}

function stripFileUri(raw: string): string {
    if (!FILE_URI_PREFIX_RE.test(raw)) return raw;
    let rest = raw.replace(FILE_URI_PREFIX_RE, "");
    if (/^localhost\//i.test(rest)) {
        rest = rest.slice("localhost".length);
    }
    if (rest.startsWith("/")) {
        const decoded = decodeFileUriPath(rest).replace(/\\/g, "/");
        if (/^\/+[a-zA-Z]:\//.test(decoded)) {
            return decoded.replace(/^\/+/, "");
        }
        return decoded;
    }
    return "//" + decodeFileUriPath(rest).replace(/\\/g, "/");
}

function trimTrailingSlashKeepRoot(p: string): string {
    if (p.length <= 1 || p === "//" || /^[a-z]:\/$/i.test(p)) return p;
    return p.endsWith("/") ? p.slice(0, -1) : p;
}

/**
 * Normalize file paths across Windows, POSIX, UNC, and `file:///` URI formats:
 * - strips `file:///` (decoding `%3A`/URI escapes and leading `/C:/` slash)
 * - converts `\` to `/`
 * - collapses `.` and `..` via `path.posix.normalize` without dropping drive/UNC roots
 * - lowercases Windows drive letter (`C:/...` -> `c:/...`) while preserving segment case for display.
 */
export function normalizeFilePath(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed) return "";

    let p = stripFileUri(trimmed).replace(/\\/g, "/");

    if (p.startsWith("//")) {
        const uncBody = p.slice(2).replace(/^\/+/, "");
        if (!uncBody) return "//";
        const normalizedUnc = posixPath.normalize("/" + uncBody);
        return trimTrailingSlashKeepRoot("//" + normalizedUnc.slice(1));
    }

    const driveMatch = WINDOWS_DRIVE_RE.exec(p);
    if (driveMatch) {
        const drive = driveMatch[1]!.toLowerCase();
        const tail = driveMatch[2] ?? "";
        const normalizedTail = posixPath.normalize("/" + tail);
        return trimTrailingSlashKeepRoot(`${drive}:${normalizedTail}`);
    }

    if (/^[a-zA-Z]:$/.test(p)) {
        return `${p[0]!.toLowerCase()}:/`;
    }

    let normalized = posixPath.normalize(p);
    if (normalized.startsWith("./")) normalized = normalized.slice(2);
    return trimTrailingSlashKeepRoot(normalized);
}

/**
 * Produce a canonical map comparison key for a normalized file path:
 * Windows drive (`c:/...`) and UNC (`//server/share/...`) paths are case-insensitive
 * and folded to lowercase; POSIX paths preserve exact case.
 */
export function pathCompareKey(normalizedPath: string): string {
    if (!normalizedPath) return "";
    if (/^[a-zA-Z]:\//.test(normalizedPath) || normalizedPath.startsWith("//")) {
        return normalizedPath.toLowerCase();
    }
    return normalizedPath;
}
