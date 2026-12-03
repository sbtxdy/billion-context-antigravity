// Web quick-config form: the protectedTools row must address the CANONICAL
// compress.protectedTools location (or providers[Antigravity].compress.protectedTools
// when an Antigravity provider override is present) — NEVER top-level draft.protectedTools
// (absent from KNOWN_TOP_LEVEL_KEYS, src/config.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { WEB_CLIENT } from "../src/web/client.ts";

test("ptools row reads the effective compress-level value, never top-level", () => {
    assert.ok(
        WEB_CLIENT.includes('const rawPt = effectiveCompressVal(draft, "protectedTools");'),
        "syncAll reads effective compress.protectedTools (with AG provider override precedence)",
    );
    assert.ok(
        WEB_CLIENT.includes('ptInp.value = Array.isArray(rawPt) ? rawPt.join(", ") : "";'),
        "syncAll formats effective protectedTools into ptInp.value",
    );
    assert.ok(!WEB_CLIENT.includes("draft.protectedTools"), "top-level read wiring must not regress");
});

test("ptools row writes under compress (or AG provider compress), never top-level", () => {
    assert.ok(
        WEB_CLIENT.includes("const target = ensureAgCompress(d);"),
        "commit resolves target compress object (AG provider compress or top-level d.compress)",
    );
    assert.ok(
        WEB_CLIENT.includes("target.protectedTools = list;"),
        "set path writes protectedTools into target compress object",
    );
    assert.ok(
        WEB_CLIENT.includes("delete target.protectedTools;"),
        "clear path deletes protectedTools inside target compress object",
    );
    assert.ok(!WEB_CLIENT.includes("d.protectedTools"), "top-level write wiring must not regress");
});
