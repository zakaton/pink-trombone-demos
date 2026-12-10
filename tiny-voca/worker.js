// Runs the tiny-voca phonemizer and model off the page's main thread.
import { readGGUF, EditableTinyVoca } from "./tiny-voca-edit.js";
import { fromGGUF } from "./dizione/engine.js";
import { utterancesOf } from "./text.js";

let voca = null, phonemizer = null;

// Same rule as text.js: an utterance without end punctuation gets a full stop,
// otherwise the model can cut off the last word.
function finished(text) {
  const body = text.replace(/\s+$/, "");
  if (!body) return text;
  const last = body.split(/\s+/).pop();
  const marked = /[\p{L}\p{N}]/u.test(last) ? /[.!?…,;:]["'”’)\]»]*$/.test(last) : /[.!?…]/.test(last) || /^[,;:]$/.test(last);
  return marked ? text : body + ".";
}

async function download(url, id) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const total = +response.headers.get("content-length") || 8e6, reader = response.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    postMessage({ id, progress: Math.min(got / total, 1), got });
  }
  const bytes = new Uint8Array(got);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.length; }
  return bytes.buffer;
}

const handlers = {
  async load({ url, buffer }, id) {
    const t0 = performance.now();
    if (!buffer) buffer = await download(url, id);
    const file = readGGUF(buffer);
    voca = new EditableTinyVoca(file);
    phonemizer = await fromGGUF(file);
    return { voices: voca.voices, symbols: voca.symbols, isPause: voca.isPause, isVowel: voca.isVowel,
             config: voca.config, megabytes: buffer.byteLength / 1e6, ms: performance.now() - t0 };
  },
  phonemize({ text }) {
    const limit = voca.config.max_tokens - 12;
    let result, truncated = false;
    try { result = phonemizer.phonemize(finished(text)); } catch (error) { if (!/nothing to pronounce|must not be empty/.test(error.message)) throw error; }
    if (!result || result.ids.length > limit) { // too long as one utterance: edit its first part
      const parts = utterancesOf(text, phonemizer, limit);
      if (!parts.length) throw new Error("tiny-voca found nothing to pronounce (it reads English only)");
      result ={ ids: parts[0].ids, stress: parts[0].stress, symbols: parts[0].ids.map((i) => voca.symbols[i]), unknown: [] };
      truncated = parts.length > 1;
    }
    return { ids: result.ids, stress: result.stress, symbols: result.symbols, unknown: result.unknown || [], truncated };
  },
  predict({ ids, stress, options }) {
    const t0 = performance.now(), p = voca.predict(ids, stress, options);
    return { ...p, ms: performance.now() - t0 };
  },
  render({ ids, stress, options }) {
    const t0 = performance.now(), r = voca.render(ids, stress, options);
    return { audio: r.audio, f0: r.f0, ms: performance.now() - t0 };
  },
};

onmessage = async ({ data }) => {
  const { id, cmd, ...args } = data;
  try {
    const result = await handlers[cmd](args, id);
    const transfer = [];
    for (const value of Object.values(result || {})) if (ArrayBuffer.isView(value)) transfer.push(value.buffer);
    postMessage({ id, ok: true, result }, [...new Set(transfer)]);
  } catch (error) {
    postMessage({ id, ok: false, error: String(error?.message || error) });
  }
};
