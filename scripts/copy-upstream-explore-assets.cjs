const fs = require('node:fs');
// Remove any stale duplicated upstream-explore wasm directory from prior builds;
// runtime resolves grammars from shared `dist/extraction/wasm` and `tree-sitter-wasms`.
fs.rmSync('dist/upstream-explore/extraction/wasm', { recursive: true, force: true });
fs.mkdirSync('dist/upstream-explore', { recursive: true });
fs.copyFileSync('src/upstream-explore/UPSTREAM_LICENSE', 'dist/upstream-explore/UPSTREAM_LICENSE');
