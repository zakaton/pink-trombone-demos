import { GAMES, createGames } from "./games.js";

// Controller: a point inside a convex shape (2 to 4 corners) that follows your voice. Each corner holds an articulation captured
// from your voice with Samuel; live, the point sits at the mix of the corners, each counting more the closer your current
// articulation is to it (inverse-distance weights, so the point always stays inside the shape).

// Samuel's files are shared with the /samuel page; change this if yours live somewhere else.
const SAMUEL_SRC = new URL("../../samuel/src/", import.meta.url);
const STORE = "controller-config";
const FRAME_RATE = 44100 / 512;

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const setStatus = (text, isError = false) => {
  $("status").textContent = text;
  $("status").className = isError ? "err" : "mute";
};

// [key, label, range a difference is divided by, compared by default]
const PARAMS = [
  ["tongueIndex", "tongue index", 17, true],
  ["tongueDiameter", "tongue diameter", 1.45, true],
  ["constrictionIndex", "tip index", 24, true],
  ["constrictionDiameter", "tip diameter", 5, true],
  ["lipDiameter", "lip diameter", 5, true],
  ["frequency", "pitch", 1, false],
  ["voiceness", "voiceness", 1, false],
  ["intensity", "intensity", 1, false],
];
const COLORS = ["#ff6b9a", "#8fe3a0", "#7fd1c7", "#ffd27a"],
  NAMES = ["A", "B", "C", "D"];
const LAYOUTS = {
  2: [
    [0.2, 0.5],
    [0.8, 0.5],
  ],
  3: [
    [0.5, 0.12],
    [0.1, 0.84],
    [0.9, 0.84],
  ],
  4: [
    [0.15, 0.15],
    [0.85, 0.15],
    [0.85, 0.85],
    [0.15, 0.85],
  ],
};
const DEFAULTS = {
  sharpness: 2,
  smoothing: 0.3,
  gate: -42,
  gateOn: true,
  intOn: false,
  intMin: 0.3,
  quiet: "stay",
  playPT: false,
  avatarOn: true,
  sliderCorner: 1,
  btnThr: 0.7,
};
const RANGES = {
  sharpness: [0.5, 6],
  smoothing: [0, 0.9],
  gate: [-70, -20],
  intMin: [0, 1],
  btnThr: [0.3, 0.95],
};

// ---------------------------------------------------------------- the configuration
const num = (v) => typeof v === "number" && Number.isFinite(v);
function layout(points) {
  points.forEach((p, i) => ([p.x, p.y] = LAYOUTS[points.length][i]));
}
function freshConfig() {
  const config = {
    points: [
      { x: 0, y: 0, input: null },
      { x: 0, y: 0, input: null },
      { x: 0, y: 0, input: null },
    ],
    params: {},
    settings: { ...DEFAULTS },
  };
  layout(config.points);
  PARAMS.forEach(([key, , , on]) => (config.params[key] = on));
  return config;
}
const cross = (o, a, b) =>
  (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
/** A shape is fine when no two corners are close and (from 3 corners) every turn goes the same way: that is what convex means. */
function validShape(pts) {
  const n = pts.length;
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++)
      if (Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y) < 0.1)
        return false;
  if (n < 3) return true;
  let sign = 0;
  for (let i = 0; i < n; i++) {
    const c = cross(pts[i], pts[(i + 1) % n], pts[(i + 2) % n]);
    if (Math.abs(c) < 0.004) return false;
    if (sign && Math.sign(c) !== sign) return false;
    sign = Math.sign(c);
  }
  return true;
}
/** Anything parsed from a file or storage -> a clean configuration. Throws if it isn't one. */
function normalize(raw) {
  if (
    !raw ||
    typeof raw !== "object" ||
    !Array.isArray(raw.points) ||
    raw.points.length < 2
  )
    throw new Error("not a controller configuration");
  const config = freshConfig();
  config.points = raw.points.slice(0, 4).map((p) => {
    const point = {
      x: num(p?.x) ? clamp(p.x, 0.03, 0.97) : 0.5,
      y: num(p?.y) ? clamp(p.y, 0.03, 0.97) : 0.5,
      input: null,
    };
    if (
      p?.input &&
      typeof p.input === "object" &&
      PARAMS.every(([k]) => num(p.input[k]))
    ) {
      point.input = {};
      PARAMS.forEach(([k]) => (point.input[k] = p.input[k]));
    }
    return point;
  });
  if (!validShape(config.points)) layout(config.points);
  if (raw.params && typeof raw.params === "object")
    PARAMS.forEach(([k]) => {
      if (typeof raw.params[k] === "boolean") config.params[k] = raw.params[k];
    });
  const s = raw.settings ?? {};
  for (const [k, [lo, hi]] of Object.entries(RANGES))
    if (num(s[k])) config.settings[k] = clamp(s[k], lo, hi);
  for (const k of ["gateOn", "intOn", "playPT", "avatarOn"])
    if (typeof s[k] === "boolean") config.settings[k] = s[k];
  if (s.quiet === "stay" || s.quiet === "centre")
    config.settings.quiet = s.quiet;
  if (num(s.sliderCorner))
    config.settings.sliderCorner = clamp(Math.round(s.sliderCorner), 0, 3);
  return config;
}
let config = freshConfig();
try {
  const saved = localStorage.getItem(STORE);
  if (saved) config = normalize(JSON.parse(saved));
} catch (error) {
  console.warn("couldn't read the saved controller", error);
}
let saveTimer = 0;
const save = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(STORE, JSON.stringify(config));
    } catch {}
  }, 200);
};
const settings = () => config.settings;

// ---------------------------------------------------------------- Samuel (speech model only)
let samuel = null;
(async () => {
  try {
    setStatus("loading Samuel…");
    const { Samuel, loadOrt } = await import(
      new URL("samuel.js", SAMUEL_SRC).href
    );
    const ort = await loadOrt({ base: new URL("ort/", SAMUEL_SRC).href });
    samuel = await Samuel.load({
      ort,
      models: new URL("models/", SAMUEL_SRC).href,
      tts: false,
      onProgress: (stage, got, total) =>
        setStatus(
          `loading ${stage} model…${total ? " " + Math.round((got / total) * 100) + "%" : ""}`,
        ),
    });
    setStatus("ready");
  } catch (error) {
    console.error(error);
    setStatus("couldn't load Samuel: " + error.message, true);
  }
  refreshButtons();
})();

// ---------------------------------------------------------------- microphone -> Samuel.liveMimic (as in /samuel-live)
let mic = null,
  micBusy = false;
async function refreshMics() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const select = $("mic"),
    current = select.value;
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === "audioinput",
  );
  select.replaceChildren(new Option("default microphone", ""));
  devices.forEach((d, i) =>
    select.append(new Option(d.label || `microphone ${i + 1}`, d.deviceId)),
  );
  select.value = devices.some((d) => d.deviceId === current) ? current : "";
}
navigator.mediaDevices?.addEventListener?.("devicechange", refreshMics);
refreshMics();
async function startMic() {
  if (mic || micBusy || !samuel) return Boolean(mic);
  micBusy = true;
  try {
    // Echo cancellation is the one option that spoils the signal (found with /mic-test), so it is turned off.
    const audio = { echoCancellation: false, channelCount: 1 };
    if ($("mic").value) audio.deviceId = { exact: $("mic").value };
    const stream = await navigator.mediaDevices.getUserMedia({ audio });
    refreshMics();
    const [track] = stream.getAudioTracks(),
      now = track.getSettings?.() ?? {};
    const stillOn = ["echoCancellation"].filter((k) => now[k] === true);
    if (stillOn.length)
      await track
        .applyConstraints(Object.fromEntries(stillOn.map((k) => [k, false])))
        .catch(() => {});
    let context, source;
    try {
      context = new AudioContext({
        sampleRate: 44100,
        latencyHint: "interactive",
      });
      source = context.createMediaStreamSource(stream);
    } catch {
      context?.close();
      context = new AudioContext({ latencyHint: "interactive" });
      source = context.createMediaStreamSource(stream);
    }
    await context.audioWorklet.addModule(
      new URL("./hop-worklet.js", import.meta.url),
    );
    const node = new AudioWorkletNode(context, "hop-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 0,
    });
    source.connect(node);
    await context.resume();
    const live = samuel.liveMimic({ onFrame: onFrame });
    node.port.onmessage = (e) => live.push(e.data);
    mic = { stream, context, source, node, live };
    return true;
  } catch (error) {
    console.error(error);
    setStatus("couldn't use the microphone: " + error.message, true);
    return false;
  } finally {
    micBusy = false;
    refreshButtons();
  }
}
function stopMic() {
  if (!mic) return;
  const { stream, context, source, node, live } = mic;
  mic = null;
  live.close();
  node.port.onmessage = null;
  source.disconnect();
  node.disconnect();
  stream.getTracks().forEach((t) => t.stop());
  context.close();
  goQuiet();
  setMeter(0, false);
  refreshButtons();
}
window.addEventListener("pagehide", stopMic);
$("listen").addEventListener("click", async () => {
  if (mic) {
    if (capturing) finishCapture();
    stopMic();
  } else await startMic();
});

/** The level gate /samuel-live uses: opens at the threshold, closes 200 ms after the level drops below 70% of it. */
function makeGate() {
  let open = false,
    quiet = 0;
  const hangover = Math.round(0.2 * FRAME_RATE);
  return (level) => {
    if (!settings().gateOn) return (open = true);
    const threshold = 10 ** (settings().gate / 20);
    if (level >= (open ? threshold * 0.7 : threshold)) {
      quiet = 0;
      open = true;
    } else if (open && ++quiet > hangover) open = false;
    return open;
  };
}
const gate = makeGate();
function setMeter(level, loud) {
  const frac = (rms) =>
    clamp((20 * Math.log10(Math.max(rms, 1e-5)) + 70) / 70, 0, 1);
  $("meterFill").style.width = `${Math.round(frac(level) * 100)}%`;
  $("meterFill").classList.toggle("quiet", !loud);
  $("gateMark").style.left = `${frac(10 ** (settings().gate / 20)) * 100}%`;
  $("gateMark").hidden = !settings().gateOn;
}

// ---------------------------------------------------------------- how close, and the point
const activeParams = () => PARAMS.filter(([key]) => config.params[key]);
/** Distance between two articulations over the ticked values; pitch counts in octaves. */
function distance(a, b) {
  let sum = 0;
  for (const [key, , range] of activeParams()) {
    const d =
      key === "frequency"
        ? Math.log2(Math.max(a.frequency, 1) / Math.max(b.frequency, 1))
        : (a[key] - b[key]) / range;
    sum += d * d;
  }
  return Math.sqrt(sum);
}
/** Each corner's share (they add up to 1): inverse distance to the power of "sharpness"; corners with no articulation get 0. */
function weightsFor(articulation) {
  const ds = config.points.map((p) =>
    p.input ? distance(articulation, p.input) : null,
  );
  if (ds.every((d) => d === null)) return null;
  const near = ds.findIndex((d) => d !== null && d < 1e-6);
  if (near >= 0) return ds.map((_, i) => (i === near ? 1 : 0));
  const w = ds.map((d) => (d === null ? 0 : 1 / d ** settings().sharpness)),
    total = w.reduce((x, y) => x + y, 0);
  return w.map((x) => x / total);
}
const pointFrom = (w) => ({
  x: config.points.reduce((s, p, i) => s + p.x * w[i], 0),
  y: config.points.reduce((s, p, i) => s + p.y * w[i], 0),
});
const centre = () => ({
  x: config.points.reduce((s, p) => s + p.x, 0) / config.points.length,
  y: config.points.reduce((s, p) => s + p.y, 0) / config.points.length,
});

let smoothed = null,
  pointNow = null,
  weightsNow = null,
  trail = [],
  applied = false,
  liveFrame = null;
function onFrame(frame) {
  const params = frame.params,
    loud = gate(frame.level);
  setMeter(frame.level, loud);
  if (capturing && loud) {
    capturing.frames.push({ ...params });
    updateCaptureButton();
  }
  liveFrame = params;
  const intensityOk =
    !settings().intOn || params.intensity >= settings().intMin;
  if (!loud || !intensityOk) {
    goQuiet(loud ? "below the intensity threshold" : "quiet");
    return;
  }
  // smooth the articulation a little (pitch in the log domain), then find the point
  const k = smoothed ? 1 - settings().smoothing : 1;
  smoothed ??= { ...params };
  for (const [key] of PARAMS) {
    const a =
        key === "frequency"
          ? Math.log(Math.max(smoothed[key], 1))
          : smoothed[key],
      b =
        key === "frequency" ? Math.log(Math.max(params[key], 1)) : params[key];
    const v = a + (b - a) * k;
    smoothed[key] = key === "frequency" ? Math.exp(v) : v;
  }
  const w = weightsFor(smoothed);
  if (!w) {
    $("live").textContent =
      "capture an articulation for at least one corner first";
    return;
  }
  weightsNow = w;
  pointNow = pointFrom(w);
  applied = true;
  trail.push(pointNow);
  if (trail.length > 40) trail.shift();
  $("live").textContent = describe(smoothed);
  output(w, params, true);
  draw();
}
/** Nothing is applied: the point stays (or drifts to the centre), and the output goes quiet. */
let quietNote = "";
function goQuiet(note = "quiet") {
  quietNote = note;
  smoothed = null;
  if (applied) {
    output(null, null, false);
    applied = false;
  }
  if (settings().quiet === "centre" && config.points.length && weightsNow) {
    const c = centre(),
      n = config.points.length;
    weightsNow = weightsNow.map((w) => w + (1 / n - w) * 0.1);
    pointNow = pointFrom(weightsNow);
    if (Math.hypot(pointNow.x - c.x, pointNow.y - c.y) > 0.002) draw(); // keeps easing while frames arrive
  }
  if (mic) $("live").textContent = note;
  else draw();
}
const describe = (a) =>
  `tongue ${a.tongueIndex.toFixed(1)} / ${a.tongueDiameter.toFixed(2)} · tip ${a.constrictionIndex.toFixed(1)} / ${a.constrictionDiameter.toFixed(2)} · lip ${a.lipDiameter.toFixed(2)} · ${a.frequency.toFixed(0)} Hz · voiceness ${a.voiceness.toFixed(2)} · intensity ${a.intensity.toFixed(2)}`;

// ---------------------------------------------------------------- capturing a corner
let capturing = null; // { index, frames }
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b),
    m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
async function toggleCapture(index) {
  if (capturing) {
    const same = capturing.index === index;
    finishCapture();
    if (same) return;
  }
  if (!mic && !(await startMic())) return;
  capturing = { index, frames: [] };
  setStatus(`capturing corner ${NAMES[index]}: say the sound, then press stop`);
  renderVertices();
}
function finishCapture() {
  const { index, frames } = capturing;
  capturing = null;
  if (!frames.length)
    setStatus(
      "nothing was heard: speak louder, or lower the level threshold",
      true,
    );
  else {
    const input = {};
    PARAMS.forEach(([key]) => (input[key] = median(frames.map((f) => f[key]))));
    config.points[index].input = input;
    save();
    setStatus(
      `corner ${NAMES[index]} captured from ${frames.length} frames (${(frames.length / FRAME_RATE).toFixed(1)} s)`,
    );
  }
  renderVertices();
  draw();
}
function updateCaptureButton() {
  const b = document.querySelector(`.vertex[data-i="${capturing.index}"] .cap`);
  if (b)
    b.textContent = `stop (${(capturing.frames.length / FRAME_RATE).toFixed(1)} s)`;
}

// ---------------------------------------------------------------- output to Pink Trombone and the avatar
const { send } = setupConnection("controller", () => {});
const targets = () => [
  ...(settings().playPT ? ["pink-trombone"] : []),
  ...(settings().avatarOn ? ["samuel-morphtargets"] : []),
];
const poseOf = (a) => ({
  "tongue.index": a.tongueIndex,
  "tongue.diameter": a.tongueDiameter,
  "frontConstriction.index": a.constrictionIndex,
  "frontConstriction.diameter": a.constrictionDiameter,
  "backConstriction.diameter": 5,
  "lipConstriction.diameter": a.lipDiameter,
  tractLength: 44,
});
let lastSent = 0;
function output(w, live, sounding) {
  const to = targets();
  if (!to.length) return;
  if (!sounding) {
    send({ to, type: "message", intensity: 0 });
    return;
  }
  const now = performance.now();
  if (now - lastSent < 30) return;
  lastSent = now;
  // the shape of the mouth is the mix of the corners; pitch, voicing and loudness come from your voice
  const blend = {};
  for (const [key] of PARAMS)
    blend[key] = config.points.reduce(
      (s, p, i) => s + (p.input ? p.input[key] * w[i] : 0),
      0,
    );
  send({
    to,
    type: "message",
    ...poseOf(blend),
    frequency: live.frequency,
    intensity: live.intensity,
    voiceness: live.voiceness,
  });
}
let hearTimer = 0;
function hear(index) {
  // a corner's own articulation, for a moment
  const p = config.points[index];
  if (!p.input) return;
  const to = [
    "pink-trombone",
    ...(settings().avatarOn ? ["samuel-morphtargets"] : []),
  ];
  send({
    to,
    type: "message",
    ...poseOf(p.input),
    frequency: p.input.frequency,
    intensity: 0.8,
    voiceness: p.input.voiceness,
    lastKeyframe: true,
  });
  clearTimeout(hearTimer);
  hearTimer = setTimeout(
    () => send({ to, type: "message", intensity: 0 }),
    900,
  );
}

// ---------------------------------------------------------------- the shape on screen
const canvas = $("stage"),
  ctx = canvas.getContext("2d");
let W = 0,
  H = 0;
const MARGIN = 28;
const toPx = (p) => [
  MARGIN + p.x * (W - 2 * MARGIN),
  MARGIN + p.y * (H - 2 * MARGIN),
];
function resize() {
  const dpr = devicePixelRatio || 1,
    r = canvas.getBoundingClientRect();
  W = r.width;
  H = r.height;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
}
new ResizeObserver(resize).observe(canvas);
function draw() {
  if (!W) return;
  ctx.clearRect(0, 0, W, H);
  const pts = config.points,
    px = pts.map(toPx);
  // faint grid
  ctx.strokeStyle = "#2a2333";
  ctx.lineWidth = 1;
  for (let i = 1; i < 10; i++) {
    const x = MARGIN + (i / 10) * (W - 2 * MARGIN),
      y = MARGIN + (i / 10) * (H - 2 * MARGIN);
    ctx.beginPath();
    ctx.moveTo(x, MARGIN);
    ctx.lineTo(x, H - MARGIN);
    ctx.moveTo(MARGIN, y);
    ctx.lineTo(W - MARGIN, y);
    ctx.stroke();
  }
  // the shape
  ctx.beginPath();
  px.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  if (px.length > 2) {
    ctx.closePath();
    ctx.fillStyle = "rgba(255,107,154,.08)";
    ctx.fill();
  }
  ctx.strokeStyle = "#6a5a80";
  ctx.lineWidth = 2;
  ctx.stroke();
  // the pull of each corner on the point
  const p = pointNow ? toPx(pointNow) : null;
  if (p && weightsNow)
    px.forEach(([x, y], i) => {
      if (weightsNow[i] > 0.005) {
        ctx.strokeStyle = COLORS[i];
        ctx.globalAlpha = 0.25 + 0.6 * weightsNow[i];
        ctx.lineWidth = 1 + 4 * weightsNow[i];
        ctx.beginPath();
        ctx.moveTo(p[0], p[1]);
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    });
  // the trail, then the point
  trail.forEach((t, i) => {
    const [x, y] = toPx(t);
    ctx.fillStyle = `rgba(255,255,255,${(i / trail.length) * 0.25})`;
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, 7);
    ctx.fill();
  });
  if (p) {
    ctx.fillStyle = applied ? "#ffffff" : "#8d8497";
    ctx.beginPath();
    ctx.arc(p[0], p[1], 8, 0, 7);
    ctx.fill();
    ctx.strokeStyle = applied
      ? "rgba(255,255,255,.35)"
      : "rgba(141,132,151,.35)";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(p[0], p[1], 13, 0, 7);
    ctx.stroke();
  }
  // the corners
  px.forEach(([x, y], i) => {
    const has = Boolean(pts[i].input),
      cap = capturing?.index === i;
    ctx.fillStyle = has ? COLORS[i] : "#2b2335";
    ctx.strokeStyle = COLORS[i];
    ctx.lineWidth = cap ? 4 : 2;
    ctx.beginPath();
    ctx.arc(x, y, 13, 0, 7);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = has ? "#1d1824" : COLORS[i];
    ctx.font = "bold 13px system-ui";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(NAMES[i], x, y + 1);
  });
  renderWeights();
}
function renderWeights() {
  const box = $("weights");
  if (box.children.length !== config.points.length) {
    box.replaceChildren(
      ...config.points.map((_, i) => {
        const d = document.createElement("div");
        d.className = "w";
        d.innerHTML = `<span class="dot" style="background:${COLORS[i]}">${NAMES[i]}</span><span class="track"><span class="fill" style="display:block;background:${COLORS[i]}"></span></span><span class="v"></span>`;
        return d;
      }),
    );
  }
  [...box.children].forEach((d, i) => {
    const w = weightsNow?.[i] ?? 0;
    d.querySelector(".fill").style.width = `${Math.round(w * 100)}%`;
    d.querySelector(".v").textContent = `${Math.round(w * 100)}%`;
  });
}
// dragging the corners: a move that would make the shape non-convex slides along one axis if that works, otherwise stays put
let dragging = -1;
function pointerPos(e) {
  const r = canvas.getBoundingClientRect();
  return {
    x: clamp(
      (e.clientX - r.left - MARGIN) / (r.width - 2 * MARGIN),
      0.03,
      0.97,
    ),
    y: clamp(
      (e.clientY - r.top - MARGIN) / (r.height - 2 * MARGIN),
      0.03,
      0.97,
    ),
  };
}
canvas.addEventListener("pointerdown", (e) => {
  const r = canvas.getBoundingClientRect(),
    mx = e.clientX - r.left,
    my = e.clientY - r.top;
  let best = -1,
    bestD = 22;
  config.points.forEach((p, i) => {
    const [x, y] = toPx(p),
      d = Math.hypot(x - mx, y - my);
    if (d < bestD) {
      best = i;
      bestD = d;
    }
  });
  if (best < 0) return;
  dragging = best;
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener("pointermove", (e) => {
  if (dragging < 0) return;
  const target = pointerPos(e),
    pts = config.points,
    p = pts[dragging],
    was = { x: p.x, y: p.y };
  for (const candidate of [
    target,
    { x: target.x, y: was.y },
    { x: was.x, y: target.y },
  ]) {
    p.x = candidate.x;
    p.y = candidate.y;
    if (validShape(pts)) {
      weightsNow && (pointNow = pointFrom(weightsNow));
      save();
      draw();
      return;
    }
  }
  p.x = was.x;
  p.y = was.y;
});
canvas.addEventListener("pointerup", () => {
  dragging = -1;
});
canvas.addEventListener("pointercancel", () => {
  dragging = -1;
});

// ---------------------------------------------------------------- the panels
function renderVertices() {
  const box = $("vertices");
  box.replaceChildren(
    ...config.points.map((p, i) => {
      const row = document.createElement("div");
      row.className = "vertex";
      row.dataset.i = i;
      row.innerHTML = `<span class="dot" style="background:${COLORS[i]}"></span><span class="name">${NAMES[i]}</span>
      <button class="cap">capture</button><button class="hear" title="play this articulation on Pink Trombone for a moment">hear</button><button class="clear">clear</button>
      <span style="flex:1"></span><button class="remove" title="remove this corner">×</button><span class="info"></span>`;
      const cap = row.querySelector(".cap");
      if (capturing?.index === i) {
        cap.classList.add("on");
        cap.textContent = `stop (${(capturing.frames.length / FRAME_RATE).toFixed(1)} s)`;
      }
      cap.disabled = !samuel;
      cap.addEventListener("click", () => toggleCapture(i));
      row.querySelector(".hear").disabled = !p.input;
      row.querySelector(".hear").addEventListener("click", () => hear(i));
      row.querySelector(".clear").disabled = !p.input;
      row.querySelector(".clear").addEventListener("click", () => {
        p.input = null;
        weightsNow = null;
        pointNow = null;
        trail = [];
        save();
        renderVertices();
        draw();
      });
      row.querySelector(".remove").disabled = config.points.length <= 2;
      row
        .querySelector(".remove")
        .addEventListener("click", () => removePoint(i));
      row.querySelector(".info").textContent = p.input
        ? describe(p.input)
        : "no articulation yet";
      return row;
    }),
  );
  $("addPoint").disabled = config.points.length >= 4;
  renderSliderCorner();
  $("countInfo").textContent =
    `${config.points.length} of 4 corners` +
    (config.points.length === 2 ? " (a line)" : "");
}
function reshape() {
  layout(config.points);
  weightsNow = null;
  pointNow = null;
  trail = [];
  save();
  renderVertices();
  draw();
}
function removePoint(i) {
  if (capturing) finishCapture();
  config.points.splice(i, 1);
  reshape();
}
$("addPoint").addEventListener("click", () => {
  if (config.points.length < 4) {
    config.points.push({ x: 0.5, y: 0.5, input: null });
    reshape();
  }
});

function renderParams() {
  const box = $("params");
  box.replaceChildren(
    ...PARAMS.map(([key, label]) => {
      const l = document.createElement("label"),
        c = document.createElement("input");
      c.type = "checkbox";
      c.checked = config.params[key];
      c.addEventListener("change", () => {
        config.params[key] = c.checked;
        save();
      });
      l.append(c, ` ${label}`);
      return l;
    }),
  );
}
const SLIDERS = {
  sharpness: ["sharpness", "vSharp", (v) => v.toFixed(1)],
  smoothing: ["smoothing", "vSmooth", (v) => v.toFixed(2)],
  gate: ["gate", "vGate", (v) => `${v} dB`],
  intMin: ["intMin", "vInt", (v) => v.toFixed(2)],
  btnThr: ["btnThr", "vThr", (v) => v.toFixed(2)],
};
function renderSettings() {
  // shows the current values
  for (const [key, [id, label, fmt]] of Object.entries(SLIDERS)) {
    $(id).value = settings()[key];
    $(label).textContent = fmt(+$(id).value);
  }
  for (const key of ["gateOn", "intOn", "playPT", "avatarOn"])
    $(key).checked = settings()[key];
  $("quiet").value = settings().quiet;
  setMeter(0, false);
}
(function wireSettings() {
  // listens for changes, once
  for (const [key, [id, label, fmt]] of Object.entries(SLIDERS)) {
    $(id).addEventListener("input", () => {
      settings()[key] = +$(id).value;
      $(label).textContent = fmt(+$(id).value);
      if (key === "gate") setMeter(0, false);
      save();
    });
  }
  for (const key of ["gateOn", "intOn", "playPT", "avatarOn"])
    $(key).addEventListener("change", () => {
      settings()[key] = $(key).checked;
      setMeter(0, false);
      save();
    });
  $("quiet").addEventListener("change", () => {
    settings().quiet = $("quiet").value;
    save();
  });
})();
function refreshButtons() {
  $("listen").disabled =
    !samuel ||
    !navigator.mediaDevices?.getUserMedia ||
    !window.AudioWorkletNode;
  $("listen").textContent = mic ? "stop listening" : "listen";
  $("listen").classList.toggle("on", Boolean(mic));
  document
    .querySelectorAll(".vertex .cap")
    .forEach((b) => (b.disabled = !samuel));
}

// ---------------------------------------------------------------- export / import
$("export").addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify(config, null, 2)], { type: "application/json" }),
  );
  a.download = "controller.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});
$("import").addEventListener("click", () => $("importFile").click());
$("importFile").addEventListener("change", async () => {
  const file = $("importFile").files[0];
  $("importFile").value = "";
  if (!file) return;
  try {
    config = normalize(JSON.parse(await file.text()));
    weightsNow = null;
    pointNow = null;
    trail = [];
    save();
    renderAll();
    setStatus(`loaded ${file.name}`);
  } catch (error) {
    setStatus("couldn't load that file: " + error.message, true);
  }
});
// ---------------------------------------------------------------- the games (see games.js)
const games = createGames({
  canvas: $("game"),
  getInput() {
    const n = config.points.length,
      idx = Math.min(settings().sliderCorner, n - 1),
      w = weightsNow;
    return {
      n,
      points: config.points,
      weights: w,
      point: pointNow,
      active: applied,
      s: w ? (w[idx] ?? 0) : 0,
      threshold: settings().btnThr,
      sliderIndex: idx,
    };
  },
  onStatus: (text) => {
    if ($("gameStatus").textContent !== text)
      $("gameStatus").textContent = text;
  },
});
$("gameSel").replaceChildren(...GAMES.map((g) => new Option(g.name, g.id)));
$("gameSel").addEventListener("change", () => {
  games.select($("gameSel").value);
  $("gameStart").textContent = "start";
});
$("gameStart").addEventListener("click", () => {
  if ($("gameSel").value === "monitor") return;
  if (games.running) {
    games.stop();
    $("gameStart").textContent = "start";
  } else {
    games.start();
    $("gameStart").textContent = "stop";
  }
});
function renderSliderCorner() {
  const n = config.points.length;
  $("sliderCorner").replaceChildren(
    ...config.points.map((_, i) => new Option(NAMES[i], i)),
  );
  $("sliderCorner").value = Math.min(settings().sliderCorner, n - 1);
}
$("sliderCorner").addEventListener("change", () => {
  settings().sliderCorner = +$("sliderCorner").value;
  save();
});
function renderAll() {
  renderSliderCorner();
  renderVertices();
  renderParams();
  renderSettings();
  draw();
  refreshButtons();
}
renderAll();
