# Notice

This folder contains code from **tiny-voca** by Muhammed Nazeem (n4ze3m),
https://github.com/n4ze3m/tiny-voca, licensed under the Apache License 2.0 (see `LICENSE`),
taken at commit 8ecb8f250ef9a7fea00a885662b80053e9de81ed.

Unchanged upstream files: `dizione/` (the phonemizer port) and `text.js`.

Modified file: `tiny-voca-edit.js` is upstream `js/tiny-voca.js` unchanged, with an appended,
clearly marked section ("EDITING EXTENSIONS") that adds `EditableTinyVoca` (`predict` and
`render`, including source-level voicing edits) and `applyGlobal`.

New files: `index.html`, `worker.js`, `serve.py`, `tests/`, `README.md`, this notice.

The model weights (`tiny-voca-js.gguf`) are downloaded at runtime from
https://huggingface.co/n4ze3m/tiny-voca and are also Apache-2.0.
