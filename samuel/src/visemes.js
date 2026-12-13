// Mouth shapes from articulation: the phoneme table (utils.js: where each phoneme puts the tongue, tongue tip and lips on Pink
// Trombone) says what each phoneme's mouth looks like (phonemeToMorphTargets, phoneme-morph-targets.js). To get a mouth for
// any articulation Samuel finds, take the few phoneme poses closest to it and mix their morph targets, nearest counting most.
// Needs the classic scripts utils.js and phoneme-morph-targets.js loaded first (globals `phonemes`, `phonemeToMorphTargets`).

// How the six numbers compare: a distance of 1 along each is about "clearly a different sound". Index differences count in
// units of tract cells; a diameter above OPEN is "open" (anything wider looks the same), so 3 and 5 are the same mouth.
const SCALE = {
  tongueIndex: 6,
  tongueDiameter: 0.8,
  frontIndex: 6,
  frontDiameter: 1,
  lipDiameter: 1.2,
};
const OPEN = 3;
// what a phoneme leaves unspecified: a relaxed tongue, and the tip and lips out of the way
const REST = {
  tongueIndex: 20.8,
  tongueDiameter: 2.8,
  frontIndex: 40,
  frontDiameter: 5,
  lipDiameter: 5,
};

let cache = null;
function poses() {
  if (cache) return cache;
  const out = [],
    seenPhonemes = new Set(),
    seenPoses = new Map(),
    names = new Set();
  for (const symbol in phonemes) {
    const info = phonemes[symbol];
    if (seenPhonemes.has(info)) continue; // aliases ("ɡ" for "g") share one entry
    seenPhonemes.add(info);
    const base = phonemeToMorphTargets[symbol];
    if (!base || !Object.keys(base).length || !info.constrictions) continue; // no mouth shape defined: nothing to blend towards
    info.constrictions.forEach((c, i) => {
      if (!c) return;
      // as /lip-sync does: a later constriction uses "<phoneme><i>" if there is one, else the same shape with the mouth half open
      const morph =
        i > 0
          ? (phonemeToMorphTargets[symbol + i] ?? { ...base, mouthOpen: 0.5 })
          : base;
      const pose = {
        tongueIndex: c.tongue?.index ?? REST.tongueIndex,
        tongueDiameter: c.tongue?.diameter ?? REST.tongueDiameter,
        frontIndex: c.front?.index ?? REST.frontIndex,
        frontDiameter: c.front?.diameter ?? REST.frontDiameter,
        lipDiameter: c.lip?.diameter ?? REST.lipDiameter,
      };
      const voiced = info.type === "consonant" ? !!info.voiced : undefined; // only consonants come in voiced/voiceless pairs (t and d)
      const key = JSON.stringify(pose) + JSON.stringify(morph);
      if (seenPoses.has(key)) {
        // k and g (same articulation, same shape) would otherwise count twice, and voicing can't tell them apart
        const twin = seenPoses.get(key);
        if (twin.voiced !== voiced) twin.voiced = undefined;
        return;
      }
      Object.keys(morph).forEach((n) => names.add(n));
      const entry = {
        symbol: i ? `${symbol}${i}` : symbol,
        pose,
        morph,
        voiced,
      };
      seenPoses.set(key, entry);
      out.push(entry);
    });
  }
  cache = { list: out, names: [...names] };
  return cache;
}

const open = (d) => Math.min(d, OPEN);
function distance(a, b) {
  // the tip's index only matters when the tip is actually narrowing the tract, so it counts for less the wider either pose is
  const tipMatters =
    1 -
    Math.min(1, Math.min(open(a.frontDiameter), open(b.frontDiameter)) / OPEN);
  return Math.hypot(
    (a.tongueIndex - b.tongueIndex) / SCALE.tongueIndex,
    (a.tongueDiameter - b.tongueDiameter) / SCALE.tongueDiameter,
    ((a.frontIndex - b.frontIndex) / SCALE.frontIndex) * tipMatters,
    (open(a.frontDiameter) - open(b.frontDiameter)) / SCALE.frontDiameter,
    (open(a.lipDiameter) - open(b.lipDiameter)) / SCALE.lipDiameter,
  );
}

const VOICING = 0.5; // how much picking the wrong one of a voiced/voiceless pair (t/d, s/z...) counts as distance
function scoreAll(articulation) {
  const target = {
    tongueIndex: articulation.tongueIndex ?? REST.tongueIndex,
    tongueDiameter: articulation.tongueDiameter ?? REST.tongueDiameter,
    frontIndex: articulation.frontIndex ?? REST.frontIndex,
    frontDiameter: articulation.frontDiameter ?? REST.frontDiameter,
    lipDiameter: articulation.lipDiameter ?? REST.lipDiameter,
  };
  const { voiceness } = articulation;
  return poses()
    .list.map((p) => {
      let d = distance(target, p.pose);
      // phonemes with identical articulation (t and d) differ by voicing, which the voiceness says
      if (p.voiced !== undefined && voiceness !== undefined)
        d = Math.hypot(d, VOICING * Math.abs(voiceness - (p.voiced ? 1 : 0)));
      return { p, d };
    })
    .sort((a, b) => a.d - b.d);
}

/** The morph targets for one articulation: { viseme_PP: 0.4, mouthOpen: 0.1, ... } (every morph target any phoneme uses).
 *  Mixes the `nearest` closest phoneme poses; closer ones count much more, so a pose on a phoneme is just that phoneme. */
export function visemes(articulation, nearest = 3) {
  const { names } = poses();
  const scored = scoreAll(articulation).slice(
    0,
    Math.max(1, Math.round(nearest)),
  );
  const weights = scored.map(({ d }) => 1 / (d * d + 0.02) ** 2);
  const total = weights.reduce((s, w) => s + w, 0);
  const values = Object.fromEntries(names.map((n) => [n, 0]));
  scored.forEach(({ p }, i) => {
    for (const n in p.morph) values[n] += (p.morph[n] * weights[i]) / total;
  });
  return values;
}

/** Add those morph targets to a keyframe or pose as "mt.<name>" numbers, so they interpolate like every other number in it. */
export function withVisemes(frame, nearest = 3) {
  const values = visemes(
    {
      tongueIndex: frame["tongue.index"],
      tongueDiameter: frame["tongue.diameter"],
      frontIndex: frame["frontConstriction.index"],
      frontDiameter: frame["frontConstriction.diameter"],
      lipDiameter: frame["lipConstriction.diameter"],
      // keyframes carry tenseness, not voiceness: undo tenseness = 1 - cos(voiceness * PI / 2)
      voiceness: Number.isFinite(frame.voiceness)
        ? frame.voiceness
        : Number.isFinite(frame.tenseness)
          ? Math.acos(1 - Math.min(1, Math.max(0, frame.tenseness))) /
            (Math.PI / 2)
          : undefined,
    },
    nearest,
  );
  const out = { ...frame };
  for (const n in values) out[`mt.${n}`] = Math.round(values[n] * 1000) / 1000;
  return out;
}

/** Which phonemes an articulation is closest to, nearest first (for showing in a readout). */
export function nearestPhonemes(articulation, count = 3) {
  return scoreAll(articulation)
    .slice(0, count)
    .map(({ p, d }) => ({ symbol: p.symbol, d }));
}
