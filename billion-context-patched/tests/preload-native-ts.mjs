// Lightweight synchronous .js -> .ts fallback for Node's native TypeScript
// type-stripping (Node >= 22.15/26). Allows running NodeNext-style `.ts`
// sources and tests directly under `node --test` without spawning `tsx`.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

if (typeof registerHooks === "function") {
    registerHooks({
        resolve(specifier, context, nextResolve) {
            if (
                specifier.endsWith(".js") &&
                (specifier.startsWith(".") || specifier.startsWith("file:")) &&
                context.parentURL?.startsWith("file:")
            ) {
                try {
                    const resolvedUrl = new URL(specifier, context.parentURL);
                    const fsPath = fileURLToPath(resolvedUrl);
                    if (!existsSync(fsPath)) {
                        const tsPath = `${fsPath.slice(0, -3)}.ts`;
                        if (existsSync(tsPath)) {
                            return nextResolve(pathToFileURL(tsPath).href, context);
                        }
                    }
                } catch {
                    // Fall back to default resolution on malformed specifiers.
                }
            }
            return nextResolve(specifier, context);
        },
    });
}
