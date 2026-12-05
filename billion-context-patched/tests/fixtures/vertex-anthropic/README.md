# Vertex Anthropic wire fixture

Upstream captured/doc-derived fixture for the Vertex AI Anthropic publisher wire (`:rawPredict` / `:streamRawPredict`). Exact artifact list, sizes, SHA-256 digests, and documentation sources live in [`manifest.json`](./manifest.json) and are verified by [`tests/vertex-wire-fixture.test.ts`](../../vertex-wire-fixture.test.ts).

## Notes not encoded in the digests

- **Compact raw UTF-8 preservation**: Captured request bodies (`turn-streaming.body.json`, `probe-nonstreaming.body.json`) are stored byte-exact as emitted by `claude-cli/2.1.300`. Do not pretty-print or re-serialize them; the digests in `manifest.json` are the proof of capture integrity.
- **Documented streaming disagreement**: Google's `:streamRawPredict` docs show a unary JSON `Message` for `"stream": true`, whereas Anthropic documents SSE (`message_start` → `content_block_*` → `message_delta` → `message_stop`, with optional `ping`). Because the real client expects SSE, this fixture uses Anthropic's SSE sequence for streaming and Google's `Message` shape for unary `:rawPredict`.
