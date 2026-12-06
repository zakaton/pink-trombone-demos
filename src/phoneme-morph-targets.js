// Which Ready Player Me morph targets make each phoneme's mouth shape. Moved here from /lip-sync's script.js so other pages
// (/samuel) can use it too. Needs utils.js first (alternateIPAs). Entries can be a string (the same shape as another phoneme);
// "g1" and "t1" are the second constriction of phonemes that have two (the release), as /lip-sync reads them.
const phonemeToMorphTargets = {
  // phoneme: {...morphTarget: value}
  b: {
    viseme_PP: 1,
  },
  d: {
    viseme_DD: 0.55,
  },
  f: {
    viseme_FF: 0.55,
  },
  g: {
    viseme_CH: 0.5,
    mouthShrugLower: -0.03,
    mouthShrugUpper: -0.08,
  },
  g1: {
    mouthOpen: 0.5,
    viseme_CH: 0.5,
    mouthShrugLower: 0.32,
    mouthShrugUpper: -0.33,
  },
  h: {
    viseme_aa: 0.31,
  },
  dʒ: {
    viseme_CH: 0.43,
  },
  k: "g",
  l: {
    mouthOpen: -0.34,
    viseme_aa: 0.12,
    viseme_E: 0.35,
    viseme_O: 0.15,
    mouthShrugLower: -0.24,
  },
  m: {
    viseme_PP: 0.8,
  },
  n: {
    viseme_nn: 0.28,
  },
  p: "b",
  r: {
    mouthOpen: 0.42,
    viseme_RR: 0.35,
    mouthPucker: 0.62,
    mouthShrugLower: 0.05,
    mouthShrugUpper: 0.3,
  },
  s: {
    viseme_SS: 1,
    mouthShrugLower: -0.1,
  },
  t: {
    viseme_SS: 1,
  },
  t1: {
    mouthOpen: 0.11,
    viseme_SS: 0.08,
    viseme_E: 0.53,
  },
  v: "f",
  w: {
    mouthOpen: -0.03,
    viseme_O: 0.38,
    viseme_U: 0.77,
    mouthShrugLower: 1,
    mouthShrugUpper: -0.55,
  },
  z: "s",
  ʒ: {
    viseme_CH: 0.3,
    viseme_U: 0.5,
  },
  tʃ: "dʒ",
  ʃ: "ʒ",
  θ: {
    viseme_TH: 0.5,
  },
  ð: "θ",
  ŋ: "g",
  j: "i",
  æ: {
    viseme_aa: 0.5,
  },
  eɪ: "i",
  ɛ: {
    viseme_aa: 0.22,
    viseme_E: 0.7,
  },
  i: {
    mouthOpen: 0.21,
    viseme_I: 0.92,
    mouthStretchLeft: 0.3,
    mouthStretchRight: 0.19,
  },
  ɪ: {
    viseme_aa: 0.32,
    viseme_I: 0.64,
  },
  aɪ: {},
  ɒ: {
    viseme_aa: 0.7,
  },
  a: {
    viseme_aa: 0.7,
  },
  oʊ: {},
  ʊ: {
    mouthOpen: 0.29,
    viseme_O: 0.43,
    viseme_U: 0.84,
    mouthShrugLower: 1,
    mouthShrugUpper: -0.55,
  },
  ʌ: {
    mouthOpen: 0.19,
    viseme_O: 0.3,
  },
  u: {
    mouthOpen: 0.79,
    viseme_U: 1,
    mouthPucker: 0.29,
    mouthShrugLower: 0.49,
    mouthShrugUpper: -0.4,
  },
  ɔɪ: {},
  aʊ: {},
  ə: "ʌ",
  "👄": {
    viseme_aa: 0.57,
  },
  "👅": {
    viseme_aa: 0.42,
  },
  eəʳ: {},
  "ɑ:": {},
  "ɜ:ʳ": {},
  ɔ: {
    viseme_aa: 0.62,
  },
  ɪəʳ: {},
  ʊəʳ: {},
  ".": {},
};

// resolve the aliases: "k": "g" becomes g's shape, and so do its numbered variants (k1 -> g1) when the target has them
for (const phoneme in phonemeToMorphTargets) {
  if (typeof phonemeToMorphTargets[phoneme] == "string") {
    const aliasedPhoneme = phonemeToMorphTargets[phoneme];
    phonemeToMorphTargets[phoneme] = phonemeToMorphTargets[aliasedPhoneme];

    for (let i = 0; i < 3; i++) {
      // (/lip-sync tests `typeof ... ` here, which is always truthy, so an alias without variants got "p1": undefined, and
      // "p1" in the table then hid "p" itself. Only copy variants that exist.)
      if (typeof phonemeToMorphTargets[aliasedPhoneme + i] == "object") {
        phonemeToMorphTargets[phoneme + i] =
          phonemeToMorphTargets[aliasedPhoneme + i];
      }
    }
  }
}
for (const alternatePhoneme in alternateIPAs) {
  const phoneme = alternateIPAs[alternatePhoneme];
  phonemeToMorphTargets[alternatePhoneme] = phonemeToMorphTargets[phoneme];
}
