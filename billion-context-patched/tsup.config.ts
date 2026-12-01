import { defineConfig } from "tsup";

export default defineConfig({
    entry: ["src/index.ts"],
    format: ["esm"],
    target: "node20",
    platform: "node",
    esbuildOptions(options) {
        options.minifyWhitespace = true;
    },
    outDir: "dist",
    clean: true,
    sourcemap: false,
    splitting: false,
    shims: false,
    external: ["jimp"],
    noExternal: ["acp-kernel", "fzstd", "node-forge", "semver", "tar", "undici", "jsonc-parser", "ws"],
    banner: {
        js: "import { createRequire as __biliCreateRequire } from 'node:module';\nconst require = __biliCreateRequire(import.meta.url);",
    },
});
