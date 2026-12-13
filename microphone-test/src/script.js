// Try the getUserMedia audio options (echoCancellation, noiseSuppression, autoGainControl, voiceIsolation, ...) and hear and
// measure what each does, to decide which flags to set.
const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const FLAGS = [
  [
    "echoCancellation",
    "EC",
    "echo cancellation",
    "removes what your speakers play from the microphone",
  ],
  [
    "noiseSuppression",
    "NS",
    "noise suppression",
    "reduces steady background noise (fans, hiss)",
  ],
  [
    "autoGainControl",
    "AGC",
    "auto gain",
    "raises quiet input and lowers loud input",
  ],
  [
    "voiceIsolation",
    "VI",
    "voice isolation",
    "keeps your voice and drops other sounds (newer browsers only)",
  ],
];
const NUMBERS = ["channelCount", "sampleRate", "latency"];
const STORE = "mic-test";
const state = {
  device: "",
  exact: false,
  channelCount: "",
  sampleRate: "",
  latency: "",
  flags: Object.fromEntries(FLAGS.map(([k]) => [k, ""])),
};
try {
  const saved = JSON.parse(localStorage.getItem(STORE));
  if (saved) {
    Object.assign(state, {
      ...saved,
      flags: { ...state.flags, ...saved.flags },
    });
  }
} catch {}
const save = () => {
  try {
    localStorage.setItem(STORE, JSON.stringify(state));
  } catch {}
};
const setStatus = (text, bad = false) => {
  $("status").textContent = text;
  $("status").className = bad ? "err" : "mute";
};
const supported = navigator.mediaDevices?.getSupportedConstraints?.() ?? {};

// ---------------------------------------------------------------- the option controls
for (const [key, , title, hint] of FLAGS) {
  const label = document.createElement("label"),
    small = document.createElement("small"),
    select = document.createElement("select");
  label.htmlFor = "flag-" + key;
  label.append(title);
  small.textContent = hint;
  label.append(small);
  select.id = "flag-" + key;
  select.append(
    new Option("default (browser's choice)", ""),
    new Option("on", "true"),
    new Option("off", "false"),
  );
  select.addEventListener("change", () => {
    state.flags[key] = select.value;
    changed();
  });
  if (supported[key] === false)
    label.title =
      "this browser doesn't list this option as supported, so it will probably be ignored";
  $("flags").append(label, select);
}
function showState() {
  for (const [key] of FLAGS) $("flag-" + key).value = state.flags[key];
  for (const key of NUMBERS) $(key).value = state[key];
  $("exact").checked = state.exact;
}
for (const key of NUMBERS)
  $(key).addEventListener("change", () => {
    state[key] = $(key).value;
    changed();
  });
$("exact").addEventListener("change", () => {
  state.exact = $("exact").checked;
  changed();
});
$("device").addEventListener("change", () => {
  state.device = $("device").value;
  changed();
});
function presetFlags(name) {
  const f = {};
  for (const [key, short] of FLAGS)
    f[key] =
      name === "default"
        ? ""
        : name === "on"
          ? "true"
          : name === "off"
            ? "false"
            : name.toLowerCase() === short.toLowerCase() ||
                (name === "ec" && short === "EC")
              ? "true"
              : "false";
  return f;
}
const PRESET_NAMES = {
  default: "browser default",
  off: "all off",
  on: "all on",
  ec: "echo only",
  ns: "noise suppression only",
  agc: "auto gain only",
  vi: "voice isolation only",
};
function applyPreset(name) {
  state.flags = presetFlags(name);
  showState();
  return changed();
}
for (const b of document.querySelectorAll("[data-preset]"))
  b.addEventListener("click", () => applyPreset(b.dataset.preset));

/** The getUserMedia constraints for the current options (forCode: without the device id, for the snippet). */
function constraints(forCode = false) {
  const audio = {};
  if (!forCode && state.device) audio.deviceId = { exact: state.device };
  for (const [key] of FLAGS)
    if (state.flags[key] !== "")
      audio[key] = state.exact
        ? { exact: state.flags[key] === "true" }
        : state.flags[key] === "true";
  for (const key of NUMBERS)
    if (state[key] !== "")
      audio[key] = state.exact
        ? { exact: Number(state[key]) }
        : Number(state[key]);
  return { audio: Object.keys(audio).length ? audio : true };
}
function showCode() {
  const text = JSON.stringify(constraints(true), null, 2).replace(
    /"(\w+)":/g,
    "$1:",
  );
  $("code").textContent =
    `const stream = await navigator.mediaDevices.getUserMedia(${text});`;
}
let restartTimer = 0,
  waiting = [];
function changed() {
  save();
  showCode();
  renderReport();
  clearTimeout(restartTimer);
  return new Promise((resolve) => {
    // restart with the new options once the changes stop; every change made meanwhile resolves together
    waiting.push(resolve);
    restartTimer = setTimeout(async () => {
      if (live) await startStream();
      waiting.splice(0).forEach((r) => r());
    }, 150);
  });
}
$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("code").textContent);
    $("copy").textContent = "copied";
  } catch {}
  setTimeout(() => ($("copy").textContent = "copy"), 1200);
});

// ---------------------------------------------------------------- the microphone
let live = null; // { stream, track, source, analyser, monitor }
let audioContext = null;
async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === "audioinput",
  );
  $("device").replaceChildren(new Option("default microphone", ""));
  devices.forEach((d, i) =>
    $("device").append(
      new Option(d.label || `microphone ${i + 1}`, d.deviceId),
    ),
  );
  $("device").value = devices.some((d) => d.deviceId === state.device)
    ? state.device
    : "";
}
navigator.mediaDevices?.addEventListener?.("devicechange", refreshDevices);
refreshDevices();

async function startStream() {
  stopStream();
  try {
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error(
        "this browser has no getUserMedia (use https or localhost)",
      );
    const stream = await navigator.mediaDevices.getUserMedia(constraints());
    audioContext ||= new AudioContext({ latencyHint: "interactive" });
    await audioContext.resume();
    const [track] = stream.getAudioTracks(),
      source = audioContext.createMediaStreamSource(stream),
      analyser = audioContext.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.6;
    const monitor = audioContext.createGain();
    source.connect(analyser);
    source.connect(monitor);
    monitor.connect(audioContext.destination);
    live = {
      stream,
      track,
      source,
      analyser,
      monitor,
      buffer: new Float32Array(analyser.fftSize),
      freq: new Float32Array(analyser.frequencyBinCount),
    };
    setMonitor();
    track.addEventListener("ended", () => {
      if (live?.track === track) {
        stopStream();
        setStatus("the microphone was disconnected", true);
      }
    });
    $("start").textContent = "stop";
    $("start").classList.add("on");
    setStatus("listening");
    histLen = 0;
    histHead = 0;
    refreshDevices();
  } catch (error) {
    console.error(error);
    live = null;
    setStatus(
      `${error.name || "error"}: ${error.constraint ? `can't satisfy "${error.constraint}"` : error.message}${state.exact && error.name === "OverconstrainedError" ? ' (untick "exact" to let the browser ignore it)' : ""}`,
      true,
    );
    $("start").textContent = "start";
    $("start").classList.remove("on");
  }
  renderReport();
  refreshButtons();
}
function stopStream() {
  if (!live) return;
  const { stream, source, analyser, monitor } = live;
  live = null;
  stream.getTracks().forEach((t) => t.stop());
  source.disconnect();
  analyser.disconnect();
  monitor.disconnect();
  $("start").textContent = "start";
  $("start").classList.remove("on");
  setStatus("");
  renderReport();
  refreshButtons();
}
$("start").addEventListener("click", () =>
  live ? stopStream() : startStream(),
);
function setMonitor() {
  if (live)
    live.monitor.gain.value = $("monitor").checked
      ? Number($("monitorGain").value)
      : 0;
}
$("monitor").addEventListener("change", setMonitor);
$("monitorGain").addEventListener("input", setMonitor);
window.addEventListener("pagehide", stopStream);

// ---------------------------------------------------------------- what the browser says
const fmt = (v) =>
  v === undefined
    ? "–"
    : typeof v === "boolean"
      ? v
        ? "on"
        : "off"
      : String(typeof v === "number" ? +v.toFixed(4) : v);
function possible(capabilities, key) {
  const c = capabilities?.[key];
  if (c === undefined) return "–";
  if (Array.isArray(c)) return c.map(fmt).join(" / ");
  if (typeof c === "object") return `${fmt(c.min)} to ${fmt(c.max)}`;
  return fmt(c);
}
function renderReport() {
  const body = $("report").tBodies[0];
  body.replaceChildren();
  const settings = live?.track.getSettings?.() ?? {},
    capabilities = live?.track.getCapabilities?.() ?? {};
  const rows = [
    ...FLAGS.map(([key]) => [key, state.flags[key]]),
    ...NUMBERS.map((key) => [key, state[key]]),
  ];
  for (const [key, asked] of rows) {
    const tr = body.insertRow(),
      actual = settings[key];
    tr.insertCell().textContent = key;
    const sup = tr.insertCell();
    sup.textContent = supported[key] ? "yes" : "no";
    sup.className = supported[key] ? "yes" : "no";
    tr.insertCell().textContent =
      asked === ""
        ? "default"
        : asked === "true"
          ? "on"
          : asked === "false"
            ? "off"
            : asked;
    const act = tr.insertCell();
    act.textContent = live ? fmt(actual) : "";
    if (live && asked !== "") {
      const want =
        asked === "true" ? true : asked === "false" ? false : Number(asked);
      const ok = actual === want;
      act.textContent += ok
        ? " ✓"
        : actual === undefined
          ? " (not reported)"
          : " ✗ ignored";
      act.className = ok ? "yes" : "no";
    }
    tr.insertCell().textContent = live ? possible(capabilities, key) : "";
    tr.lastChild.className = "dim";
  }
  $("trackInfo").textContent = live
    ? `${live.track.label || "microphone"} · ${fmt(settings.sampleRate)} Hz · ${fmt(settings.channelCount)} ch · latency ${fmt(settings.latency)} s · audio context ${audioContext.sampleRate} Hz`
    : "Start the microphone to see what it reports.";
}

// ---------------------------------------------------------------- level meter and spectrum
const HIST = 300; // about 5 seconds of frames
const history = new Float32Array(HIST);
let histLen = 0,
  histHead = 0,
  peakHold = [],
  lastText = 0,
  recorder = null;
const level = $("level"),
  levelCtx = level.getContext("2d"),
  spectrum = $("spectrum"),
  spectrumCtx = spectrum.getContext("2d");
const toDb = (x) => 20 * Math.log10(Math.max(x, 1e-6));
const percentile = (values, p) => {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[clamp(Math.round((s.length - 1) * p), 0, s.length - 1)];
};
const db1 = (v) => (Number.isFinite(v) ? v.toFixed(0) : "–");
function size(canvas, ctx) {
  const W = canvas.clientWidth,
    H = canvas.clientHeight,
    dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(W * dpr)) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  return [W, H];
}
function frame() {
  requestAnimationFrame(frame);
  const [W, H] = size(level, levelCtx),
    DB_MIN = -90,
    y = (db) => H - 4 - clamp((db - DB_MIN) / -DB_MIN, 0, 1) * (H - 8);
  levelCtx.font = "10px system-ui";
  levelCtx.fillStyle = "#9b8fa8";
  levelCtx.strokeStyle = "#2b2335";
  levelCtx.lineWidth = 1;
  levelCtx.setLineDash([]);
  for (const db of [-60, -40, -20, 0]) {
    levelCtx.beginPath();
    levelCtx.moveTo(0, y(db) + 0.5);
    levelCtx.lineTo(W, y(db) + 0.5);
    levelCtx.stroke();
    levelCtx.fillText(`${db} dB`, 3, y(db) - 2);
  }
  if (live) {
    live.analyser.getFloatTimeDomainData(live.buffer);
    let sum = 0,
      peak = 0;
    for (const v of live.buffer) {
      sum += v * v;
      if (Math.abs(v) > peak) peak = Math.abs(v);
    }
    const rms = toDb(Math.sqrt(sum / live.buffer.length)),
      peakDb = toDb(peak);
    history[histHead] = rms;
    histHead = (histHead + 1) % HIST;
    histLen = Math.min(HIST, histLen + 1);
    peakHold.push(peakDb);
    if (peakHold.length > 60) peakHold.shift();
    if (recorder) {
      recorder.stats.push(rms);
      recorder.peak = Math.max(recorder.peak, peakDb);
    }
    const values = [];
    for (let k = 0; k < histLen; k++)
      values.push(history[(histHead - histLen + k + HIST) % HIST]);
    const floor = percentile(values, 0.1),
      loud = percentile(values, 0.9);
    levelCtx.beginPath();
    values.forEach((v, k) => {
      const x = ((HIST - histLen + k) / (HIST - 1)) * (W - 1);
      k ? levelCtx.lineTo(x, y(v)) : levelCtx.moveTo(x, y(v));
    });
    levelCtx.strokeStyle = recorder ? "#ff6b9a" : "#c9bfd6";
    levelCtx.lineWidth = 1.6;
    levelCtx.stroke();
    if (histLen > 30)
      for (const [v, color] of [
        [floor, "#7fd1c7"],
        [loud, "#ffd27a"],
      ]) {
        levelCtx.setLineDash([5, 4]);
        levelCtx.strokeStyle = color;
        levelCtx.lineWidth = 1;
        levelCtx.beginPath();
        levelCtx.moveTo(0, y(v) + 0.5);
        levelCtx.lineTo(W, y(v) + 0.5);
        levelCtx.stroke();
      }
    levelCtx.setLineDash([]);
    const now = performance.now();
    if (now - lastText > 120) {
      lastText = now;
      $("rms").textContent = db1(rms);
      $("peak").textContent = db1(Math.max(...peakHold));
      $("floor").textContent = db1(floor);
      $("speech").textContent = db1(loud);
      $("snr").textContent = db1(loud - floor);
    }
    // spectrum, up to 12 kHz
    const [SW, SH] = size(spectrum, spectrumCtx);
    live.analyser.getFloatFrequencyData(live.freq);
    const binHz = audioContext.sampleRate / live.analyser.fftSize,
      bins = Math.min(live.freq.length, Math.floor(12000 / binHz)),
      bw = SW / bins;
    spectrumCtx.fillStyle = "#f4a7c0";
    for (let i = 1; i < bins; i++) {
      const h = clamp((live.freq[i] + 110) / 110, 0, 1) * (SH - 4);
      spectrumCtx.fillRect(i * bw, SH - h, Math.max(1, bw - 0.5), h);
    }
    spectrumCtx.fillStyle = "#9b8fa8";
    spectrumCtx.font = "10px system-ui";
    for (const khz of [2, 4, 6, 8, 10])
      spectrumCtx.fillText(`${khz} kHz`, ((khz * 1000) / binHz) * bw - 14, 11);
  } else if (!live) {
    size(spectrum, spectrumCtx);
    for (const id of ["rms", "peak", "floor", "speech", "snr"])
      $(id).textContent = "–";
  }
}
frame();

// ---------------------------------------------------------------- record clips and compare presets
const mimeType =
  ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"].find((t) =>
    window.MediaRecorder?.isTypeSupported?.(t),
  ) ?? "";
const settingsLabel = (settings) =>
  FLAGS.map(([key, short]) => `${short} ${fmt(settings[key])}`).join(" · ");
function recordClip(seconds, tag, onTick) {
  return new Promise((resolve, reject) => {
    if (!live || !window.MediaRecorder)
      return reject(new Error("no microphone running, or no MediaRecorder"));
    const settings = live.track.getSettings?.() ?? {},
      chunks = [],
      rec = new MediaRecorder(live.stream, mimeType ? { mimeType } : undefined);
    const started = performance.now();
    recorder = { stats: [], peak: -Infinity };
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      clearInterval(timer);
      const { stats, peak } = recorder;
      recorder = null;
      const blob = new Blob(chunks, {
        type: rec.mimeType || mimeType || "audio/webm",
      });
      addClip({
        label: settingsLabel(settings),
        tag,
        blob,
        seconds: (performance.now() - started) / 1000,
        stats,
        peak,
      });
      resolve();
    };
    rec.start();
    const timer = setInterval(() => {
      const left = seconds - (performance.now() - started) / 1000;
      onTick?.(Math.max(0, left));
      if (left <= 0) rec.stop();
    }, 100);
    onTick?.(seconds);
    $("record").disabled = true;
    if (!comparing) $("compare").disabled = true;
  }).finally(refreshButtons);
}
function addClip({ label, tag, blob, seconds, stats, peak }) {
  const avg =
      10 *
      Math.log10(
        stats.reduce((a, v) => a + 10 ** (v / 10), 0) /
          Math.max(stats.length, 1),
      ),
    floor = percentile(stats, 0.1),
    loud = percentile(stats, 0.9);
  const el = document.createElement("div"),
    top = document.createElement("div"),
    title = document.createElement("b"),
    note = document.createElement("input"),
    del = document.createElement("button"),
    audio = document.createElement("audio"),
    info = document.createElement("div"),
    save = document.createElement("a");
  el.className = "clip";
  top.className = "top";
  title.textContent = (tag ? `${tag}: ` : "") + label;
  note.className = "note";
  note.placeholder = "note";
  del.textContent = "✕";
  del.title = "delete this clip";
  audio.controls = true;
  audio.src = URL.createObjectURL(blob);
  info.className = "stats";
  info.textContent = `${seconds.toFixed(1)} s · average ${db1(avg)} dB · peak ${db1(peak)} dB · quiet floor ${db1(floor)} dB · loud parts ${db1(loud)} dB · difference ${db1(loud - floor)} dB `;
  save.textContent = "save";
  save.href = audio.src;
  save.download = `mic-${(tag || "clip").replace(/\W+/g, "-")}.${blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm"}`;
  info.append(save);
  del.addEventListener("click", () => {
    URL.revokeObjectURL(audio.src);
    el.remove();
    refreshButtons();
  });
  top.append(title, note, del);
  el.append(top, audio, info);
  $("clips").prepend(el);
  refreshButtons();
}
$("record").addEventListener("click", async () => {
  try {
    await recordClip(
      Number($("seconds").value),
      "",
      (left) => ($("recState").textContent = `recording… ${left.toFixed(1)} s`),
    );
    $("recState").textContent = "saved";
  } catch (error) {
    $("recState").textContent = error.message;
  }
});
let comparing = false;
$("compare").addEventListener("click", async () => {
  if (comparing) {
    comparing = false;
    $("compare").textContent = "compare all presets";
    return;
  }
  comparing = true;
  $("compare").textContent = "stop comparing";
  $("compare").disabled = false;
  const names = [
      "default",
      "off",
      "on",
      "ec",
      "ns",
      "agc",
      ...(supported.voiceIsolation ? ["vi"] : []),
    ],
    seconds = Number($("seconds").value);
  try {
    for (const [n, name] of names.entries()) {
      if (!comparing) break;
      await applyPreset(name);
      await new Promise((r) => setTimeout(r, 600)); // let the new microphone settle
      if (!comparing || !live) break;
      await recordClip(
        seconds,
        PRESET_NAMES[name],
        (left) =>
          ($("recState").textContent =
            `${n + 1}/${names.length} ${PRESET_NAMES[name]}: speak now… ${left.toFixed(1)} s`),
      );
      $("compare").disabled = false;
    }
    $("recState").textContent = comparing
      ? `done: ${names.length} clips`
      : "stopped";
  } catch (error) {
    $("recState").textContent = error.message;
  }
  comparing = false;
  $("compare").textContent = "compare all presets";
  refreshButtons();
});
$("clearClips").addEventListener("click", () => {
  for (const a of $("clips").querySelectorAll("audio"))
    URL.revokeObjectURL(a.src);
  $("clips").replaceChildren();
  refreshButtons();
});
function refreshButtons() {
  const can = Boolean(live) && Boolean(window.MediaRecorder) && !recorder;
  $("record").disabled = !can;
  $("compare").disabled = comparing ? false : !can;
  $("clearClips").disabled = !$("clips").children.length;
}

showState();
showCode();
renderReport();
refreshButtons();
