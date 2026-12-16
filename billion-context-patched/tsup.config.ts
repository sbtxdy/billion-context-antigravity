import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import ts from "typescript";
import { defineConfig } from "tsup";

const require = createRequire(import.meta.url);
const undiciRoot = path.dirname(require.resolve("undici/package.json"));

/** Bundle only the undici primitives bili actually constructs (Agent, Pool,
 *  ProxyAgent + Dispatcher.prototype API for ProxyAgent CONNECT tunnels),
 *  excluding MockAgent, WebSocket, EventSource, CacheInterceptor, FormData, etc. */
const slimUndiciPlugin: esbuild.Plugin = {
    name: "bili-slim-undici",
    setup(build) {
        build.onResolve({ filter: /^undici$/ }, () => ({ path: "undici-slim", namespace: "bili-shim" }));
        build.onLoad({ filter: /.*/, namespace: "bili-shim" }, () => ({
            resolveDir: undiciRoot,
            contents: [
                'const Dispatcher = require("./lib/dispatcher/dispatcher");',
                'const api = require("./lib/api");',
                "Object.assign(Dispatcher.prototype, api);",
                'export const Agent = require("./lib/dispatcher/agent");',
                'export const Pool = require("./lib/dispatcher/pool");',
                'export const ProxyAgent = require("./lib/dispatcher/proxy-agent");',
            ].join("\n"),
            loader: "js",
        }));
    },
};

function escapeTemplateLiteral(text: string): string {
    return text.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
}

/** Minify embedded browser CSS (WEB_STYLES) and JS (WEB_CLIENT) at bundle time
 *  while keeping source files readable and preserving every `${...}` interpolation
 *  and identifier name in browser devtools. */
const minifyWebAssetsPlugin: esbuild.Plugin = {
    name: "bili-minify-web-assets",
    setup(build) {
        build.onLoad({ filter: /[\\/]src[\\/]web[\\/](client|styles)\.ts$/ }, (args) => {
            const raw = fs.readFileSync(args.path, "utf8");
            const sf = ts.createSourceFile(args.path, raw, ts.ScriptTarget.Latest, true);
            if (args.path.endsWith("styles.ts")) {
                let css: string | null = null;
                ts.forEachChild(sf, (node) => {
                    if (!ts.isVariableStatement(node)) return;
                    for (const d of node.declarationList.declarations) {
                        if (
                            ts.isIdentifier(d.name) &&
                            d.name.text === "WEB_STYLES" &&
                            d.initializer &&
                            ts.isTaggedTemplateExpression(d.initializer) &&
                            ts.isNoSubstitutionTemplateLiteral(d.initializer.template)
                        ) {
                            css = d.initializer.template.rawText ?? d.initializer.template.text;
                        }
                    }
                });
                if (css === null) return null;
                const minCss = esbuild.transformSync(css, { loader: "css", minify: true }).code;
                return { contents: `export const WEB_STYLES = ${JSON.stringify(minCss)};\n`, loader: "ts" };
            }

            let tplNode: ts.TemplateExpression | null = null;
            ts.forEachChild(sf, (node) => {
                if (!ts.isVariableStatement(node)) return;
                for (const d of node.declarationList.declarations) {
                    if (
                        ts.isIdentifier(d.name) &&
                        d.name.text === "WEB_CLIENT" &&
                        d.initializer &&
                        ts.isTemplateExpression(d.initializer)
                    ) {
                        tplNode = d.initializer;
                    }
                }
            });
            if (!tplNode) return null;
            const tpl = tplNode as ts.TemplateExpression;
            const exprs: string[] = [];
            let js = tpl.head.text;
            for (const span of tpl.templateSpans) {
                const idx = exprs.length;
                exprs.push(raw.slice(span.expression.getStart(sf), span.expression.getEnd()));
                js += `__BILI_TPL_${idx}__${span.literal.text}`;
            }
            const minJs = esbuild.transformSync(js, {
                loader: "js",
                minifyWhitespace: true,
                minifySyntax: true,
                minifyIdentifiers: false,
                target: "es2020",
            }).code;
            let rebuilt = `\`${escapeTemplateLiteral(minJs)}\``;
            for (let i = 0; i < exprs.length; i++) {
                const ph = `__BILI_TPL_${i}__`;
                if (!rebuilt.includes(ph)) throw new Error(`minifyWebAssetsPlugin: missing placeholder ${ph}`);
                rebuilt = rebuilt.replace(ph, `\${${exprs[i]}}`);
            }
            return {
                contents: raw.slice(0, tpl.getStart(sf)) + rebuilt + raw.slice(tpl.getEnd()),
                loader: "ts",
            };
        });
    },
};

// tsup `clean: true` removes files under outDir (`**/*`) but leaves empty
// subdirectories behind (e.g. legacy dist/agent, dist/kimi, dist/zcode).
// Prune genuinely empty subdirectories bottom-up with rmdirSync (which refuses
// non-empty directories atomically) so fresh outputs and dist/build-info.json
// are never affected.
function pruneEmptySubdirs(dir: string, isRoot = true): boolean {
    if (!fs.existsSync(dir)) return false;
    let empty = true;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (pruneEmptySubdirs(full, false)) {
                try {
                    fs.rmdirSync(full);
                } catch {
                    empty = false;
                }
            } else {
                empty = false;
            }
        } else {
            empty = false;
        }
    }
    return !isRoot && empty;
}

export default defineConfig({
    entry: ["src/index.ts"],
    format: ["esm"],
    target: "node22",
    platform: "node",
    esbuildPlugins: [slimUndiciPlugin, minifyWebAssetsPlugin],
    esbuildOptions(options) {
        options.minifyWhitespace = true;
        options.minifySyntax = true;
    },
    outDir: "dist",
    clean: true,
    async onSuccess() {
        const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "dist");
        pruneEmptySubdirs(distDir);
    },
    sourcemap: false,
    splitting: false,
    shims: false,
    external: ["jimp"],
    noExternal: ["acp-kernel", "fzstd", "undici", "jsonc-parser"],
    banner: {
        js: "import { createRequire as __biliCreateRequire } from 'node:module';\nconst require = __biliCreateRequire(import.meta.url);",
    },
});
