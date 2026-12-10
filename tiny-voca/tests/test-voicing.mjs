import { EditableTinyVoca, applyGlobal } from "../tiny-voca-edit.js";
import { SYMBOL_TO_ID } from "../dizione/symbols.js";
import { fakeFile } from "./fake-model.mjs";
const voca = new EditableTinyVoca(fakeFile());
const syms = ["<bos>", "h", "ə", "l", "oʊ", "<sp>", "w", "ɜː", "l", "d", ".", "<eos>"];
const ids = syms.map((s) => SYMBOL_TO_ID.get(s)), stress = syms.map((s) => (["oʊ", "ɜː"].includes(s) ? 1 : 0));
const p = voca.predict(ids, stress, { voice: "M2" }), g = applyGlobal(p);
const ref = Float32Array.from(p.voicedLogit, (v) => (v > 0 ? 1 : 0));
const base = { voice: "M2", durations: p.durations, pitch: g.pitch, voicing: ref, energy: p.energy, seed: 0 };
const up = voca.synthesize(ids, stress, { voice: "M2", seed: 0 }).audio;
const same = (a, b) => a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
let bad = 0;
const a0 = voca.render(ids, stress, { ...base, voicedRef: ref }).audio;
console.log("voicedRef given, no edits -> identical to upstream:", same(a0, up)); if (!same(a0, up)) bad++;
const rms = (a, s, e) => { let x = 0; for (let i = s; i < e; i++) x += a[i] * a[i]; return Math.sqrt(x / (e - s)); };
const starts = []; let acc = 0; for (const d of p.durations) { starts.push(acc); acc += d; }
const span = (t) => [starts[t] * 256, (starts[t] + p.durations[t]) * 256];
// whisper the vowel "oʊ" (token 4): audio changes inside it, untouched well away from it
const w = Float32Array.from(ref); for (let f = starts[4]; f < starts[4] + p.durations[4]; f++) w[f] = 0;
console.log(`model voicing on oʊ: ${ref.slice(starts[4], starts[4] + p.durations[4]).join("")}`);
const aw = voca.render(ids, stress, { ...base, voicing: w, voicedRef: ref }).audio;
const [s4, e4] = span(4);
let diffIn = 0, diffFar = 0;
for (let i = 0; i < aw.length; i++) { const d = Math.abs(aw[i] - up[i]); if (i >= s4 && i < e4) diffIn = Math.max(diffIn, d); else if (i < s4 - 1024 || i >= e4 + 1024) diffFar = Math.max(diffFar, d); }
console.log(`whisper oʊ: max change inside ${diffIn.toFixed(3)}, far away ${diffFar.toExponential(1)} (want >0 and ~0)`);
if (!(diffIn > 0)) bad++;
// buzz an unvoiced stretch if the fake model has one (force voicing on frames the model left unvoiced)
const unv = [...ref.keys()].filter((f) => !ref[f]);
if (unv.length) {
  const b = Float32Array.from(ref); for (const f of unv) b[f] = 1;
  const ab = voca.render(ids, stress, { ...base, voicing: b, voicedRef: ref }).audio;
  const f = unv[0], s = f * 256, e = Math.min((unv.at(-1) + 1) * 256, ab.length);
  console.log(`buzz ${unv.length} unvoiced frames: RMS ${rms(up, s, e).toFixed(3)} -> ${rms(ab, s, e).toFixed(3)}`);
} else console.log("(fake model voiced every frame; buzz path not exercised)");
process.exit(bad ? 1 : 0);
