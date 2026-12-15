import { test } from "node:test";
import assert from "node:assert/strict";
import { coreToGoogle, googleToCore } from "../src/wire/google.js";

// Characterization pin for issue #3939 (Google codec): unknown parts survive
// verbatim via the rawGoogleParts sidecar.

test("pin: google preserves unknown parts verbatim via the rawGoogleParts sidecar (fileData round-trips)", () => {
  const body = {
    contents: [
      {
        role: "user" as const,
        parts: [
          { text: "hi" },
          {
            fileData: {
              mimeType: "application/pdf",
              fileUri: "gs://bucket/f.pdf",
            },
          },
        ],
      },
    ],
  };

  const flat = googleToCore(body as never);

  assert.equal(flat.msgs.length, 1);
  assert.equal(flat.msgs[0]!.text, "hi");
  assert.deepEqual(
    (flat.msgs[0] as { rawGoogleParts?: unknown }).rawGoogleParts,
    body.contents[0]!.parts,
  );

  const rebuilt = coreToGoogle(flat.msgs);
  assert.deepEqual(rebuilt, body.contents);
});
