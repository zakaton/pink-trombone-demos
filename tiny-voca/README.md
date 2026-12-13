# tiny-voca prosody editor

Edit tiny-voca's timing, pitch (Hz), voicing and energy in the browser. Plain JavaScript, no installs.

    python3 serve.py            # then open http://localhost:8000/
    python3 serve.py --strict   # Safari

The page downloads `tiny-voca-js.gguf` (8 MB) from Hugging Face. To work offline, download it from
https://huggingface.co/n4ze3m/tiny-voca/tree/main/gguf, put it in this folder and open
http://localhost:8000/?file=tiny-voca-js.gguf (or use "Load a local .gguf").

`tests/test-split.mjs` (run with `node tests/test-split.mjs`) checks that the editor's split of the model
(`predict` + `render`) gives sample-identical audio to upstream `synthesize()`, using random weights in the
real shapes. `tests/test-voicing.mjs` checks the voicing edits (whisper and buzz) and that, without edits, they leave the audio untouched.
