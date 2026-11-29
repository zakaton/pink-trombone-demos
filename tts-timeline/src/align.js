// Grapheme-phoneme alignment: which letters of a word produce which phonemes.
// A small dynamic-programming aligner over a table of common English spellings (many-to-many: "sh" -> ʃ, "x" -> ks,
// "eigh" -> eɪ, silent letters -> nothing). Spellings that aren't in the table fall back to vowel-letter <-> vowel
// and consonant-letter <-> consonant matches, so any word still gets a sensible alignment.
// alignGraphemes(word, phonemes, isVowel) -> [{ letters, phonemes: [index…], silent }] covering every letter and phoneme.
(() => {
  const SPELLINGS = {
    // consonants
    b: ["b"], c: ["k", "s", "ʃ"], d: ["d"], f: ["f", "v"], g: ["g", "dʒ", "ʒ"], h: ["h"], j: ["dʒ", "j", "ʒ"], k: ["k"], l: ["l"], m: ["m"], n: ["n", "ŋ"],
    p: ["p"], q: ["k"], r: ["r", "ɹ"], s: ["s", "z", "ʃ", "ʒ"], t: ["t", "ʃ", "tʃ"], v: ["v"], w: ["w"], x: ["ks", "gz", "z", "k"], z: ["z", "ʒ", "s"],
    ch: ["tʃ", "k", "ʃ"], sh: ["ʃ"], th: ["θ", "ð"], ph: ["f"], gh: ["g", "f", ""], ng: ["ŋ", "ŋg"], ck: ["k"], wh: ["w", "h"], qu: ["kw", "k"], kn: ["n"],
    wr: ["r", "ɹ"], gn: ["n"], mb: ["m"], tch: ["tʃ"], dg: ["dʒ"], dge: ["dʒ"], sc: ["s", "sk"], ss: ["s", "ʃ", "z"], ci: ["ʃ"], ti: ["ʃ"], si: ["ʒ", "ʃ"],
    ll: ["l"], tt: ["t"], dd: ["d"], ff: ["f"], nn: ["n"], mm: ["m"], pp: ["p"], rr: ["r", "ɹ"], zz: ["z"], bb: ["b"], cc: ["k", "ks"], gg: ["g"], ps: ["s"],
    // vowels
    a: ["æ", "ɑ", "eɪ", "ɔ", "ə", "ɛ", "e"], e: ["ɛ", "i", "ə", "ɪ", "e"], i: ["ɪ", "aɪ", "i", "ə"], o: ["ɑ", "oʊ", "ɔ", "ʌ", "ə", "ʊ", "u", "o"], u: ["ʌ", "ju", "u", "ʊ", "ə"],
    y: ["j", "i", "ɪ", "aɪ"], ee: ["i"], ea: ["i", "ɛ", "eɪ"], oo: ["u", "ʊ"], ou: ["aʊ", "ʌ", "u", "oʊ", "ɔ", "ʊ"], ow: ["oʊ", "aʊ"], ai: ["eɪ", "ɛ"], ay: ["eɪ"],
    oa: ["oʊ"], oi: ["ɔɪ"], oy: ["ɔɪ"], au: ["ɔ", "ɑ"], aw: ["ɔ"], ew: ["ju", "u"], eu: ["ju", "u"], eau: ["ju", "oʊ"], ie: ["i", "aɪ"], ei: ["eɪ", "i"], igh: ["aɪ"], eigh: ["eɪ"], ey: ["eɪ", "i"],
    ue: ["u", "ju"], ui: ["u", "ɪ"], ar: ["ɑr", "ɑɹ", "ɛr"], er: ["ɝ", "ɚ", "ɛr", "ɜr", "ɚr"], ir: ["ɝ", "ɪr", "ɜr"], ur: ["ɝ", "ɜr", "ʌr"], or: ["ɔr", "ɔɹ", "ɚ"],
    ear: ["ɪr", "ɝ", "iɹ"], air: ["ɛr", "ɛɹ"], are: ["ɛr", "ɛɹ"], ire: ["aɪr", "aɪɚ"], ore: ["ɔr"], oar: ["ɔr"], our: ["aʊr", "aʊɚ", "ɔr"],
  };
  const MAX_L = 4, MAX_Q = 3;
  const VOWEL_LETTERS = new Set("aeiouy");
  const SILENT_COST = { e: 2.5, h: 3, w: 3, b: 3, g: 3, k: 3, l: 3, t: 3, n: 3, u: 3, a: 3.5, d: 3.5, p: 3.5, s: 3.5, c: 4, o: 4, i: 4 };
  const OPTION_STEP = 0.3, MISMATCH = 8, UNALIGNED_PHONEME = 4;

  function alignGraphemes(wordText, phonemes, isVowel) {
    const word = String(wordText || ""), lower = word.toLowerCase(), n = word.length, m = phonemes.length;
    const letterOf = (i, L) => lower.substr(i, L);
    // cost of letters [i, i+L) producing phonemes [j, j+Q)
    function cost(i, L, j, Q) {
      const g = letterOf(i, L), isAlpha = /^[a-z]+$/.test(g), here = phonemes.slice(j, j + Q).join("");
      if (L === 0) return Q === 1 ? (isVowel(phonemes[j]) && phonemes[j] === "ə" ? 3 : UNALIGNED_PHONEME) : Infinity;
      if (!isAlpha) return Q === 0 ? 0 : Infinity; // punctuation and digits are never pronounced here
      if (Q === 0) {
        const last = i + L === n;
        return (L === 1 ? (g === "e" && last ? 1 : SILENT_COST[g] ?? 6) : g === "gh" ? SPELLINGS.gh.indexOf("") * OPTION_STEP + 1 : Infinity);
      }
      const options = SPELLINGS[g];
      if (options) { const k = options.indexOf(here); if (k >= 0) return k * OPTION_STEP + (L > 1 ? -0.4 : 0); }
      if (L > 1) return Infinity; // only listed multi-letter spellings are allowed
      const vowelLetter = VOWEL_LETTERS.has(g);
      const ps = phonemes.slice(j, j + Q);
      if (Q === 1) return vowelLetter === isVowel(ps[0]) ? (vowelLetter ? 2 : 3) : MISMATCH;
      if (Q === 2) return vowelLetter && ps.every(isVowel) ? 2.5 : vowelLetter !== ps.some((p) => isVowel(p)) ? MISMATCH + 2 : 5;
      return 9;
    }
    // dp[i][j] = cheapest alignment of the first i letters with the first j phonemes
    const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(Infinity)), back = Array.from({ length: n + 1 }, () => new Array(m + 1));
    dp[0][0] = 0;
    for (let i = 0; i <= n; i++) for (let j = 0; j <= m; j++) {
      const base = dp[i][j];
      if (base === Infinity) continue;
      for (let L = 0; L <= MAX_L && i + L <= n; L++) for (let Q = 0; Q <= MAX_Q && j + Q <= m; Q++) {
        if (L === 0 && Q !== 1) continue;
        if (L > 0 && Q === 0 && L > 3) continue;
        const c = base + cost(i, L, j, Q);
        if (c < dp[i + L][j + Q]) { dp[i + L][j + Q] = c; back[i + L][j + Q] = [i, j, L, Q]; }
      }
    }
    // read the best path back into groups
    const raw = [];
    for (let i = n, j = m; i > 0 || j > 0;) {
      const step = back[i][j];
      if (!step) { raw.unshift({ letters: word.slice(0, i), phonemes: Array.from({ length: j }, (_, k) => k) }); break; } // can't happen with the fallbacks; keep everything anyway
      const [pi, pj, L, Q] = step;
      raw.unshift({ letters: word.substr(pi, L), phonemes: Array.from({ length: Q }, (_, k) => pj + k) });
      i = pi; j = pj;
    }
    // silent letters ride along with a neighbour; phonemes with no letter extend the previous group
    const groups = [];
    for (const g of raw) {
      if (!g.letters && g.phonemes.length) {
        if (groups.length) groups[groups.length - 1].phonemes.push(...g.phonemes);
        else groups.push({ letters: "", phonemes: g.phonemes.slice(), silent: "" });
      } else groups.push({ letters: g.phonemes.length ? g.letters : "", phonemes: g.phonemes.slice(), silent: g.phonemes.length ? "" : g.letters });
    }
    // attach each silent run to the previous sounding group (or the next one at the start of a word)
    const out = [];
    let pending = "";
    for (const g of groups) {
      if (g.phonemes.length) { out.push({ letters: g.letters, phonemes: g.phonemes, silent: "", lead: pending }); pending = ""; }
      else if (out.length) out[out.length - 1].silent += g.silent;
      else pending += g.silent;
    }
    if (!out.length && pending) out.push({ letters: "", phonemes: [], silent: "", lead: pending });
    return out;
  }
  if (typeof window !== "undefined") window.alignGraphemes = alignGraphemes;
  if (typeof module !== "undefined") module.exports = { alignGraphemes };
})();
