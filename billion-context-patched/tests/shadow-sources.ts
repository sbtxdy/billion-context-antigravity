import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export function readShadowSources(): string {
    const dir = path.resolve(import.meta.dirname, "../src/storage");
    return readdirSync(dir)
        .filter(name => /^shadow(?:-.+)?\.ts$/.test(name))
        .map(name => readFileSync(path.join(dir, name), "utf8"))
        .join("\n");
}
