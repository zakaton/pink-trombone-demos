import { EditableTinyVoca, applyGlobal } from "../tiny-voca-edit.js";
import { SYMBOLS, SYMBOL_TO_ID } from "../dizione/symbols.js";
import { fakeFile } from "./fake-model.mjs";
const voca = new EditableTinyVoca(fakeFile());
// "<bos> h ə l oʊ <sp> w ɜː l d , <sp> ð ɪ s ɪ z ... ."
const syms = ["<bos>", "h", "ə", "l", "oʊ", "<sp>", "w", "ɜː", "l", "d", ",", "ð", "ɪ", "s", "<sp>", "ɪ", "z", "<sp>", "t", "aɪ", "n", "i", ".", "<eos>"];
const ids = syms.map((s) => SYMBOL_TO_ID.get(s)), stress = syms.map((s) => (["oʊ", "ɜː", "aɪ"].includes(s) ? 1 : 0));
const same = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
let bad = 0;
for (const [voice, speed, pitchShift, pitchRange, seed] of [["F2", 1, 0, 1, 0], ["M2", 1.3, 0.12, 1.4, 3], ["F2", 0.7, -0.2, 0.5, 7]]) {
  const ref = voca.synthesize(ids, stress, { voice, speed, pitchShift, pitchRange, seed });
  const p = voca.predict(ids, stress, { voice, speed });
  const g = applyGlobal(p, { pitchShift, pitchRange });
  const voicing = Float32Array.from(p.voicedLogit, (v) => (v > 0 ? 1 : 0));
  const out = voca.render(ids, stress, { voice, durations: p.durations, pitch: g.pitch, oscillator: g.oscillator, voicing, energy: p.energy, seed });
  const ok = same(Array.from(ref.durations), Array.from(p.durations)) && same(ref.audio, out.audio) && same(ref.f0, out.f0);
  let peak = 0; for (const v of ref.audio) peak = Math.max(peak, Math.abs(v));
  console.log(`${voice} speed ${speed} shift ${pitchShift} range ${pitchRange}: ${p.frames} frames, ${ref.audio.length} samples (peak ${peak.toFixed(2)}) -> ${ok ? "IDENTICAL" : "DIFFERENT"}`);
  if (!ok) bad++;
}
// cache miss path: render without predict first must equal the cached path
const p = voca.predict(ids, stress, { voice: "M2" }), g = applyGlobal(p), v = Float32Array.from(p.voicedLogit, (x) => (x > 0 ? 1 : 0));
const a1 = voca.render(ids, stress, { voice: "M2", durations: p.durations, pitch: g.pitch, voicing: v, energy: p.energy }).audio;
voca._cache = null;
const a2 = voca.render(ids, stress, { voice: "M2", durations: p.durations, pitch: g.pitch, voicing: v, energy: p.energy }).audio;
console.log("render without cache identical:", same(a1, a2)); if (!same(a1, a2)) bad++;
// duration edits
const ov = new Float32Array(ids.length).fill(NaN); ov[4] = 25; ov[5] = 10; ov[1] = 0;   // stretch "oʊ", add pause at <sp>, try 0 on a phoneme
const q = voca.predict(ids, stress, { voice: "F2", durationOverride: ov });
console.log(`override: oʊ=${q.durations[4]} (want 25), <sp>=${q.durations[5]} (want 10), h=${q.durations[1]} (want 1: phonemes keep 1 frame), frames=${q.frames}, curves=${q.logF0.length}`);
if (q.durations[4] !== 25 || q.durations[5] !== 10 || q.durations[1] !== 1 || q.logF0.length !== q.frames) bad++;
const sc = new Float32Array(ids.length).fill(1); sc[7] = 2;
const r = voca.predict(ids, stress, { voice: "F2", durationScale: sc }), base = voca.predict(ids, stress, { voice: "F2" });
console.log(`scale x2 on ɜː: ${base.durations[7]} -> ${r.durations[7]} frames`);
// edited curves render, with fractional voicing
const e = voca.render(ids, stress, { voice: "F2", durations: q.durations, pitch: applyGlobal(q).pitch.map((x) => x + 0.3), voicing: new Float32Array(q.frames).fill(0.5), energy: q.energy.map((x) => x - 1) });
console.log("edited render:", e.audio.length === q.frames * 256 && e.audio.every(Number.isFinite) ? "ok" : "BAD");
process.exit(bad ? 1 : 0);
