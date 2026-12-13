// Map Samuel's articulation (tongue, front constriction, lip) onto a Ready Player Me avatar's morph targets.
// A map = one captured articulation frame + the morph target values to show for it. Test mode blends the nearest maps live.
import {
  DIMENSIONS,
  INPUT_KEYS,
  DEFAULT_SETTINGS,
  SETTING_RANGES,
  emptyConfig,
  normalizeConfig,
  newId,
  blend,
} from "./mapping.js";

// Samuel's files are shared with the /samuel page; change this if yours live somewhere else.
const SAMUEL_SRC = new URL("../../samuel/src/", import.meta.url);
// the avatar the old lip-sync page used; override with ?avatar=URL or the "Load avatar" button
const DEFAULT_AVATAR = new URL("../../lip-sync/avatar.glb", import.meta.url)
  .href;
// an optional reference configuration, used when this browser has none of its own
const REFERENCE_CONFIG = new URL("../morphtargets.json", import.meta.url).href;
const STORE = "samuel-morphtargets-config";
const FRAME_RATE = 44100 / 512,
  OPEN_LIP = 3;

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const setStatus = (text, isError = false) => {
  $("status").textContent = text;
  $("status").className = isError ? "err" : "mute";
};
/** Two clicks to confirm, instead of a confirm() dialog that some browsers suppress. */
function armed(button, label, action) {
  let timer = 0;
  button.addEventListener("click", () => {
    if (!timer) {
      button.textContent = "Sure?";
      timer = setTimeout(() => {
        timer = 0;
        button.textContent = label;
      }, 2500);
      return;
    }
    clearTimeout(timer);
    timer = 0;
    button.textContent = label;
    action();
  });
}
function download(name, json) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify(json, null, 2)], { type: "application/json" }),
  );
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---------------------------------------------------------------- Samuel (speech model only: no text-to-speech needed)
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

// ---------------------------------------------------------------- configuration
let config = emptyConfig();
let selectedId = null;
const selected = () => config.maps.find((m) => m.id === selectedId) ?? null;
const settings = () => config.settings;
let saveTimer = 0;
function changed() {
  // every edit lands here: remember it in this browser
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(STORE, JSON.stringify(config));
    } catch {}
  }, 250);
  refreshButtons();
}
window.addEventListener("pagehide", () => {
  try {
    localStorage.setItem(STORE, JSON.stringify(config));
  } catch {}
});

function setConfig(next, info) {
  stopTest();
  config = next;
  selectedId = config.maps[0]?.id ?? null;
  if (!config.targets.length && targetNames.length)
    config.targets = presetTargets(/mouth|jaw|viseme|tongue/i);
  $("cfgName").value = config.name;
  $("cfgInfo").textContent = info ?? "";
  renderAll();
  applyPose(selected()?.targets ?? {});
  changed();
}
async function initConfig() {
  // started at the end of the file, once everything it touches exists
  let loaded = null,
    info = "";
  try {
    loaded = normalizeConfig(JSON.parse(localStorage.getItem(STORE)));
    info =
      "Restored from this browser. Edits are saved here automatically; use Export to keep a copy.";
  } catch {}
  if (!loaded) {
    try {
      const response = await fetch(REFERENCE_CONFIG);
      if (response.ok) {
        loaded = normalizeConfig(await response.json());
        info =
          "Loaded the reference configuration (morphtargets.json). Your edits are saved in this browser, not in that file.";
      }
    } catch {}
  }
  if (!loaded) {
    loaded = emptyConfig();
    info =
      "No saved or reference configuration yet. Choose the morph targets to use, add a map for each mouth shape, set its sliders, then capture its input from your voice.";
  }
  setConfig(loaded, info);
}

$("cfgName").addEventListener("input", () => {
  config.name = $("cfgName").value;
  changed();
});
$("cfgExport").addEventListener("click", () =>
  download(
    (config.name || "morphtargets").replace(/[^\w.-]+/g, "-") + ".json",
    config,
  ),
);
$("cfgLoad").addEventListener("click", () => $("cfgFile").click());
$("cfgFile").addEventListener("change", async () => {
  const file = $("cfgFile").files[0];
  $("cfgFile").value = "";
  if (!file) return;
  try {
    setConfig(
      normalizeConfig(JSON.parse(await file.text())),
      `Loaded ${file.name}.`,
    );
  } catch (error) {
    setStatus("couldn't load that file: " + error.message, true);
  }
});
armed($("cfgNew"), "New", () =>
  setConfig(emptyConfig(), "Started a new configuration."),
);

// ---------------------------------------------------------------- avatar
const avatarEl = $("avatar");
let morphMeshes = []; // every mesh that has morph targets (head, teeth, ...): the same name is set on all of them
let targetNames = []; // union of their morph target names, in the avatar's own order
avatarEl.addEventListener("model-loaded", () => {
  morphMeshes = [];
  avatarEl.object3D.traverse((o) => {
    if (o.morphTargetDictionary && o.morphTargetInfluences) morphMeshes.push(o);
  });
  const names = [];
  morphMeshes.forEach((m) =>
    Object.keys(m.morphTargetDictionary).forEach(
      (n) => names.includes(n) || names.push(n),
    ),
  );
  targetNames = names;
  $("avatarInfo").textContent =
    `${names.length} morph targets on ${morphMeshes.length} mesh${morphMeshes.length === 1 ? "" : "es"}`;
  if (!config.targets.length && names.length)
    config.targets = presetTargets(/mouth|jaw|viseme|tongue/i);
  renderTargets();
  renderEditor();
  applyPose(selected()?.targets ?? {});
});
avatarEl.addEventListener("model-error", () => {
  $("avatarInfo").textContent = 'couldn\'t load the avatar (use "Load avatar")';
  $("avatarInfo").className = "err";
});
function loadAvatar(url) {
  $("avatarInfo").className = "mute";
  $("avatarInfo").textContent = "loading avatar…";
  avatarEl.setAttribute("gltf-model", url);
}
loadAvatar(
  new URLSearchParams(location.search).get("avatar") || DEFAULT_AVATAR,
);
$("avatarLoad").addEventListener("click", () => $("avatarFile").click());
$("avatarFile").addEventListener("change", () => {
  const f = $("avatarFile").files[0];
  $("avatarFile").value = "";
  if (f) loadAvatar(URL.createObjectURL(f));
});

// Preview: hold a target's eye button to see that morph target alone (1, with every other target at 0); letting go restores the pose.
// While it is held nothing else (sliders, test mode, webcam, follow) may change the avatar.
let previewName = null;
function previewStart(name, button) {
  if (previewName !== null) return;
  previewName = name;
  button?.classList.add("on");
  for (const n of targetNames)
    for (const mesh of morphMeshes) {
      const i = mesh.morphTargetDictionary[n];
      if (i !== undefined) mesh.morphTargetInfluences[i] = n === name ? 1 : 0;
    }
}
function previewEnd(button) {
  if (previewName === null) return;
  previewName = null;
  button?.classList.remove("on");
  for (const n of targetNames) setInfluence(n, 0);
  applyPose(selected()?.targets ?? {});
}
function previewButton(name) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "pv";
  b.textContent = "👁";
  b.title = `hold to preview ${name}: it goes to 1 and every other target to 0`;
  const end = () => previewEnd(b);
  b.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    b.setPointerCapture?.(e.pointerId);
    previewStart(name, b);
  });
  b.addEventListener("pointerup", end);
  b.addEventListener("pointercancel", end);
  b.addEventListener("lostpointercapture", end);
  b.addEventListener("keydown", (e) => {
    if ((e.key === " " || e.key === "Enter") && !e.repeat) {
      e.preventDefault();
      previewStart(name, b);
    }
  });
  b.addEventListener("keyup", (e) => {
    if (e.key === " " || e.key === "Enter") end();
  });
  b.addEventListener("blur", end);
  return b;
}
function setInfluence(name, value) {
  if (previewName !== null) return;
  for (const mesh of morphMeshes) {
    const i = mesh.morphTargetDictionary[name];
    if (i !== undefined) mesh.morphTargetInfluences[i] = value;
  }
}
/** Show these morph target values; every target in use that isn't mentioned goes to 0. */
function applyPose(values) {
  for (const name of config.targets) setInfluence(name, values[name] ?? 0);
}
const presetTargets = (pattern) => targetNames.filter((n) => pattern.test(n));

// ---------------------------------------------------------------- which morph targets to use
function renderTargets() {
  const list = $("tlist");
  list.replaceChildren();
  for (const name of targetNames) {
    const label = document.createElement("label"),
      box = document.createElement("input");
    box.type = "checkbox";
    box.checked = config.targets.includes(name);
    label.title = name;
    box.addEventListener("change", () => {
      if (box.checked)
        config.targets = targetNames.filter(
          (n) => n === name || config.targets.includes(n),
        );
      else {
        config.targets = config.targets.filter((n) => n !== name);
        setInfluence(name, 0);
      }
      renderEditor();
      changed();
      countTargets();
    });
    label.append(box, " " + name);
    const row = document.createElement("div");
    row.className = "trow";
    row.dataset.name = name.toLowerCase();
    row.append(label, previewButton(name));
    list.append(row);
  }
  filterTargets();
  countTargets();
}
function filterTargets() {
  const q = $("tFilter").value.trim().toLowerCase();
  for (const l of $("tlist").children)
    l.hidden = q && !l.dataset.name.includes(q);
}
const countTargets = () => (
  describeCam(),
  ($("tCount").textContent = targetNames.length
    ? `${config.targets.filter((n) => targetNames.includes(n)).length} of ${targetNames.length} in use`
    : "waiting for the avatar")
);
function useTargets(names) {
  for (const n of config.targets) if (!names.includes(n)) setInfluence(n, 0);
  config.targets = names;
  renderTargets();
  renderEditor();
  applyPose(selected()?.targets ?? {});
  changed();
}
$("tFilter").addEventListener("input", filterTargets);
$("tMouth").addEventListener("click", () =>
  useTargets(presetTargets(/mouth|jaw|viseme|tongue/i)),
);
$("tMediaPipe").addEventListener("click", () =>
  useTargets(targetNames.filter((n) => ARKIT.has(n))),
); // ARKIT: the names MediaPipe scores (defined with the webcam code)
$("tAll").addEventListener("click", () => useTargets([...targetNames]));
$("tNone").addEventListener("click", () => useTargets([]));

// ---------------------------------------------------------------- maps
const bars = new Map(); // map id -> its weight bar in the list (test mode)
function renderMaps() {
  const box = $("maps");
  box.replaceChildren();
  bars.clear();
  for (const map of config.maps) {
    const row = document.createElement("div"),
      dot = document.createElement("span"),
      name = document.createElement("span"),
      bar = document.createElement("div");
    row.className =
      "map" +
      (map.id === selectedId ? " sel" : "") +
      (map.muted ? " muted" : "");
    dot.className = "dot" + (map.input ? " ok" : "");
    name.className = "name";
    name.textContent = map.name;
    dot.title = map.input ? "has an input" : "no input captured yet";
    bar.className = "bar";
    bars.set(map.id, bar);
    const play = document.createElement("button"),
      del = document.createElement("button");
    play.textContent = "▶";
    play.title = "play its sound";
    del.textContent = "✕";
    del.title = "delete";
    play.addEventListener("click", (e) => {
      e.stopPropagation();
      playMapSound(map);
    });
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteMap(map);
    });
    const mute = document.createElement("label"),
      box2 = document.createElement("input");
    mute.className = "mute";
    mute.title = "mute: ignore this map when blending (test mode and follow)";
    box2.type = "checkbox";
    box2.checked = Boolean(map.muted);
    mute.addEventListener("click", (e) => e.stopPropagation());
    box2.addEventListener("change", () => setMuted(map, box2.checked));
    mute.append(box2, "mute");
    row.append(dot, name, mute, play, del, bar);
    row.addEventListener("click", () =>
      map.id === selectedId ? deselectMap() : selectMap(map.id, true),
    ); // clicking the selected map unselects it
    box.append(row);
  }
  if (!config.maps.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = "No maps yet.";
    box.append(p);
  }
}
function setMuted(map, muted) {
  if (muted) map.muted = true;
  else delete map.muted;
  renderMaps();
  renderEditor();
  changed();
}
function selectMap(id, hear) {
  selectedId = id;
  renderMaps();
  renderEditor();
  const map = selected();
  if (map && !testing) applyPose(map.targets);
  if (map && hear) playMapSound(map);
  refreshButtons();
}
/** No map selected: the editor closes, and whenever the avatar isn't being driven it shows the neutral face. */
function deselectMap() {
  selectedId = null;
  renderMaps();
  renderEditor();
  if (!testing) applyPose({});
  refreshButtons();
}
function addMap() {
  const map = {
    id: newId(),
    name: `map ${config.maps.length + 1}`,
    input: null,
    targets: {},
  };
  config.maps.push(map);
  selectMap(map.id, false);
  changed();
  $("mapName").focus();
  $("mapName").select();
}
function deleteMap(map) {
  config.maps = config.maps.filter((m) => m !== map);
  if (selectedId === map.id) selectedId = config.maps[0]?.id ?? null;
  renderMaps();
  renderEditor();
  applyPose(selected()?.targets ?? {});
  changed();
}
$("mapAdd").addEventListener("click", addMap);
$("mapUnselect").addEventListener("click", deselectMap);
window.addEventListener("keydown", (e) => {
  if (
    e.key === "Escape" &&
    selectedId &&
    !e.target.matches?.("select,textarea")
  ) {
    if (e.target.blur) e.target.blur();
    deselectMap();
  }
});
armed($("mapDel"), "Delete", () => {
  const m = selected();
  if (m) deleteMap(m);
});
$("mapDup").addEventListener("click", () => {
  const m = selected();
  if (!m) return;
  const copy = {
    id: newId(),
    name: m.name + " copy",
    input: m.input ? { ...m.input } : null,
    targets: { ...m.targets },
    ...(m.muted ? { muted: true } : {}),
  };
  config.maps.splice(config.maps.indexOf(m) + 1, 0, copy);
  selectMap(copy.id, false);
  changed();
});
$("mapName").addEventListener("input", () => {
  const m = selected();
  if (!m) return;
  m.name = $("mapName").value;
  renderMaps();
  changed();
});
$("mapPlay").addEventListener("click", () => {
  const m = selected();
  if (m) playMapSound(m);
});
$("mapMute").addEventListener("change", () => {
  const m = selected();
  if (m) setMuted(m, $("mapMute").checked);
});
$("slidersReset").addEventListener("click", () => {
  const m = selected();
  if (!m) return;
  m.targets = {};
  applyPose({});
  renderEditor();
  changed();
});

const f2 = (v) => (Number.isFinite(v) ? v.toFixed(2) : "–");
function renderEditor() {
  const map = selected();
  $("editor").hidden = !map;
  if (!map) return;
  if (document.activeElement !== $("mapName")) $("mapName").value = map.name;
  $("mapMute").checked = Boolean(map.muted);
  const i = map.input;
  $("inputInfo").textContent = i
    ? `input: tongue ${f2(i.tongueIndex)} / ${f2(i.tongueDiameter)} · tip ${f2(i.constrictionIndex)} / ${f2(i.constrictionDiameter)} · lip ${f2(i.lipDiameter)}`
    : "no input yet: record your voice below and pick a frame";
  const box = $("sliders");
  box.replaceChildren();
  for (const name of config.targets) {
    if (!targetNames.includes(name)) continue;
    const row = document.createElement("label"),
      text = document.createElement("span"),
      range = document.createElement("input"),
      number = document.createElement("input");
    row.className = "slider";
    text.textContent = name;
    text.title = name;
    range.type = "range";
    number.type = "number";
    for (const input of [range, number]) {
      input.min = -1;
      input.max = 1;
      input.step = 0.01;
      input.value = map.targets[name] ?? 0;
    }
    const set = (e) => {
      const v = clamp(Number(e.target.value) || 0, -1, 1);
      range.value = number.value = v;
      if (Math.abs(v) < 0.0005) delete map.targets[name];
      else map.targets[name] = v;
      reset.disabled = Math.abs(v) < 0.0005;
      setInfluence(name, v);
      changed();
    };
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "pv";
    reset.textContent = "↺";
    reset.title = `reset ${name} to 0`;
    reset.disabled = !map.targets[name];
    reset.addEventListener("click", () => set({ target: { value: 0 } }));
    range.addEventListener("input", set);
    number.addEventListener("input", set);
    row.append(text, range, number, previewButton(name), reset);
    box.append(row);
  }
  if (!config.targets.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = "Choose morph targets to use above.";
    box.append(p);
  }
}
function renderAll() {
  renderTargets();
  renderMaps();
  renderEditor();
  renderSettings();
}

// ---------------------------------------------------------------- Pink Trombone
const { send } = setupConnection("samuel-morphtargets", (message) =>
  onRemote(message),
);
const toPT = (message) =>
  send({ to: ["pink-trombone"], type: "message", ...message });
function frameMessage(p) {
  // the same mapping /samuel-live uses
  const voice = Math.max(p.voiceness ?? 0, 0);
  return {
    frequency: Number.isFinite(p.frequency) ? p.frequency : 120,
    tenseness: voice,
    loudness: voice ** 0.25,
    intensity: p.intensity ?? 0.7,
    "tongue.index": p.tongueIndex,
    "tongue.diameter": p.tongueDiameter,
    "frontConstriction.index": p.constrictionIndex,
    "frontConstriction.diameter": p.constrictionDiameter,
    "lipConstriction.index": 43,
    "lipConstriction.diameter": p.lipDiameter ?? OPEN_LIP,
    tractLength: 44,
  };
}
const resetPose = () =>
  toPT({
    lastKeyframe: true,
    "backConstriction.index": 10.5,
    "backConstriction.diameter": 5,
  }); // what every pose needs first: Pink Trombone drops what it was playing and takes the fixed back constriction
let soundTimer = 0,
  pressedAt = 0;
function holdPose(p, ms) {
  // sustain one articulation pose for a moment, then silence
  clearTimeout(soundTimer);
  toPT(frameMessage(p));
  soundTimer = setTimeout(() => toPT({ intensity: 0 }), ms);
}
function playMapSound(map) {
  if (!map?.input) return;
  resetPose();
  holdPose(
    { ...map.input, intensity: Math.max(map.input.intensity ?? 0, 0.7) },
    800,
  );
}

// ---------------------------------------------------------------- microphone -> Samuel.liveMimic (as in /samuel-live)
let mic = null,
  micBusy = false;
async function refreshMics() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const select = $("mic"),
    selectedDevice = select.value;
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === "audioinput",
  );
  select.replaceChildren(new Option("default microphone", ""));
  devices.forEach((d, i) =>
    select.append(new Option(d.label || `microphone ${i + 1}`, d.deviceId)),
  );
  select.value = devices.some((d) => d.deviceId === selectedDevice)
    ? selectedDevice
    : "";
}
navigator.mediaDevices?.addEventListener?.("devicechange", refreshMics);
refreshMics();
async function startMic(handler) {
  if (mic || micBusy) return false;
  micBusy = true;
  try {
    // Echo cancellation is the one option that spoils the signal (found with /mic-test), so it is turned off; the other processing is left at the browser's default.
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
    const live = samuel.liveMimic({ onFrame: (frame) => handler(frame) });
    node.port.onmessage = (e) => live.push(e.data);
    mic = { stream, context, source, node, live };
    return true;
  } catch (error) {
    console.error(error);
    setStatus("couldn't use the microphone: " + error.message, true);
    return false;
  } finally {
    micBusy = false;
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
}
window.addEventListener("pagehide", stopMic);

// ---------------------------------------------------------------- capture an input frame from a recording
const MAX_RECORD_FRAMES = Math.round(40 * FRAME_RATE);
let recording = false,
  frames = [],
  cursor = -1,
  recStarted = 0;
const cap = $("cap"),
  capCtx = cap.getContext("2d");
const LINES = [
  ["level", "#9b8fa8"],
  ["tongueIndex", "#f4a7c0"],
  ["tongueDiameter", "#e08aa8"],
  ["constrictionIndex", "#7fd1c7"],
  ["constrictionDiameter", "#5fb1a7"],
  ["lipDiameter", "#ff9f6b"],
];
const RANGE = {
  tongueIndex: [12, 29],
  tongueDiameter: [2.05, 3.5],
  constrictionIndex: [20, 44],
  constrictionDiameter: [0, 5],
  lipDiameter: [0, 5],
};
const levelLine = (rms) => Math.min(1, Math.sqrt(rms) * 2.5);
function drawCapture() {
  const W = cap.clientWidth,
    H = cap.clientHeight,
    dpr = window.devicePixelRatio || 1;
  if (!W) return;
  if (cap.width !== W * dpr) {
    cap.width = W * dpr;
    cap.height = H * dpr;
  }
  capCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  capCtx.clearRect(0, 0, W, H);
  if (!frames.length) return;
  const n = frames.length,
    x = (i) => (n > 1 ? (i / (n - 1)) * (W - 1) : 0);
  for (const [key, color] of LINES) {
    capCtx.beginPath();
    frames.forEach((f, i) => {
      const v =
        key === "level"
          ? levelLine(f.level)
          : (f[key] - RANGE[key][0]) / (RANGE[key][1] - RANGE[key][0]);
      const y = H - 4 - clamp(v, 0, 1) * (H - 8);
      i ? capCtx.lineTo(x(i), y) : capCtx.moveTo(x(i), y);
    });
    capCtx.strokeStyle = color;
    capCtx.lineWidth = key === "level" ? 1 : 1.4;
    capCtx.globalAlpha = key === "level" ? 0.6 : 1;
    capCtx.stroke();
  }
  capCtx.globalAlpha = 1;
  if (gateEnabled()) {
    const ty = H - 4 - levelLine(gateRms()) * (H - 8);
    capCtx.setLineDash([4, 4]);
    capCtx.strokeStyle = "#ffd27a";
    capCtx.lineWidth = 1;
    capCtx.beginPath();
    capCtx.moveTo(0, ty + 0.5);
    capCtx.lineTo(W, ty + 0.5);
    capCtx.stroke();
    capCtx.setLineDash([]);
  }
  if (cursor >= 0) {
    capCtx.strokeStyle = "#fff";
    capCtx.lineWidth = 1.5;
    capCtx.beginPath();
    capCtx.moveTo(x(cursor) + 0.5, 0);
    capCtx.lineTo(x(cursor) + 0.5, H);
    capCtx.stroke();
  }
}
new ResizeObserver(drawCapture).observe(cap);
function showFrame(i, sound) {
  if (!frames.length) return;
  cursor = clamp(i, 0, frames.length - 1);
  const f = frames[cursor];
  $("frameInfo").textContent =
    `frame ${cursor + 1}/${frames.length} · ${(cursor / FRAME_RATE).toFixed(2)} s · tongue ${f2(f.tongueIndex)} / ${f2(f.tongueDiameter)} · tip ${f2(f.constrictionIndex)} / ${f2(f.constrictionDiameter)} · lip ${f2(f.lipDiameter)} · ${f.frequency.toFixed(0)} Hz`;
  drawCapture();
  refreshButtons();
  if (sound && $("hear").checked) holdPose(f, 450);
}
const frameAt = (e) => {
  const r = cap.getBoundingClientRect();
  return Math.round(
    clamp((e.clientX - r.left) / r.width, 0, 1) * (frames.length - 1),
  );
};
let scrubbing = false;
cap.addEventListener("mousedown", (e) => {
  if (recording || !frames.length) return;
  scrubbing = true;
  pressedAt = performance.now();
  if ($("hear").checked) resetPose();
  showFrame(frameAt(e), true);
});
window.addEventListener("mousemove", (e) => {
  if (scrubbing) showFrame(frameAt(e), true);
});
window.addEventListener("mouseup", () => {
  // a quick click would otherwise be silenced before it is audible: keep the sound for at least 300 ms
  if (!scrubbing) return;
  scrubbing = false;
  clearTimeout(soundTimer);
  soundTimer = setTimeout(
    () => toPT({ intensity: 0 }),
    Math.max(0, 300 - (performance.now() - pressedAt)),
  );
});
window.addEventListener("keydown", (e) => {
  if (
    e.target.matches?.("input,select,textarea") ||
    recording ||
    !frames.length
  )
    return;
  if (e.key === "ArrowLeft") {
    e.preventDefault();
    if ($("hear").checked) resetPose();
    showFrame(cursor - (e.shiftKey ? 5 : 1), true);
  }
  if (e.key === "ArrowRight") {
    e.preventDefault();
    if ($("hear").checked) resetPose();
    showFrame(cursor + (e.shiftKey ? 5 : 1), true);
  }
});
async function toggleRecord() {
  if (recording) return finishRecording();
  if (testing || !samuel) return;
  frames = [];
  cursor = -1;
  $("frameInfo").textContent = "recording… make the sound, then stop";
  const ok = await startMic((frame) => {
    const p = frame.params;
    pushMeter(frame.level, frame.level >= gateRms());
    frames.push({
      ...Object.fromEntries(INPUT_KEYS.map((k) => [k, p[k]])),
      lipDiameter: p.lipDiameter ?? OPEN_LIP,
      level: frame.level,
    });
    if (frames.length >= MAX_RECORD_FRAMES) finishRecording();
    else if (frames.length % 4 === 0) drawCapture();
  });
  if (!ok) return;
  recording = true;
  recStarted = performance.now();
  $("rec").classList.add("on");
  const tick = setInterval(() => {
    if (!recording) return clearInterval(tick);
    $("rec").textContent =
      `stop (${((performance.now() - recStarted) / 1000).toFixed(0)} s)`;
  }, 250);
  refreshButtons();
}
function finishRecording() {
  if (!recording) return;
  recording = false;
  stopMic();
  $("rec").classList.remove("on");
  $("rec").textContent = "record";
  if (frames.length) {
    // start on the loudest frame, which is usually in the middle of the sound
    let best = 0;
    frames.forEach((f, i) => {
      if (f.level > frames[best].level) best = i;
    });
    showFrame(best, false);
    $("frameInfo").textContent +=
      " · click or drag the graph, or use ← →, to pick another frame";
  }
  drawCapture();
  refreshButtons();
}
$("rec").addEventListener("click", toggleRecord);
$("useFrame").addEventListener("click", () => {
  const map = selected(),
    f = frames[cursor];
  if (!map || !f) return;
  map.input = Object.fromEntries(
    INPUT_KEYS.map((k) => [k, Math.round(f[k] * 1000) / 1000]),
  );
  renderMaps();
  renderEditor();
  changed();
  setStatus(`captured frame ${cursor + 1} as the input of "${map.name}"`);
});

// ---------------------------------------------------------------- test mode: live voice -> blended morph targets
let ptSounding = false,
  testing = false,
  gateOpen = false,
  quietFrames = 0,
  lastBarUpdate = 0;
const smoothed = {}; // current value of every target in use
const HANGOVER_FRAMES = Math.round(0.2 * FRAME_RATE);
function updateGate(level) {
  // the same level gate as /samuel-live: opens at the threshold, closes 200 ms after it drops below 70% of it
  if (!gateEnabled()) return (gateOpen = true);
  const open = gateRms();
  if (level >= (gateOpen ? open * 0.7 : open)) {
    quietFrames = 0;
    gateOpen = true;
  } else if (gateOpen && ++quietFrames > HANGOVER_FRAMES) gateOpen = false;
  return gateOpen;
}
const intensityOk = (intensity) =>
  (settings().minIntensity ?? 0) <= 0 ||
  (intensity ?? 1) >= settings().minIntensity; // a missing intensity never silences
function dampGain(intensity) {
  // 0 at the intensity threshold, easing up to 1 at threshold + soft edge
  const thr = settings().minIntensity ?? 0,
    w = settings().softEdge ?? 0;
  if (thr <= 0 || intensity == null || w <= 0) return 1;
  const t = clamp((intensity - thr) / w, 0, 1);
  return t * t * (3 - 2 * t);
}
const voicenessOk = (voiceness) =>
  (settings().minVoiceness ?? 0) <= 0 ||
  (voiceness ?? 1) >= settings().minVoiceness;
function onTestFrame(frame) {
  const gated = updateGate(frame.level),
    speech =
      gated &&
      intensityOk(frame.params.intensity) &&
      voicenessOk(frame.params.voiceness);
  pushMeter(frame.level, gated);
  const p = {
    ...frame.params,
    lipDiameter: frame.params.lipDiameter ?? OPEN_LIP,
  };
  const result = speech ? blend(p, config.maps, settings()) : null,
    target = result?.values ?? {},
    k = 1 - settings().smoothing,
    damp = dampGain(p.intensity);
  for (const name of config.targets) {
    smoothed[name] =
      (smoothed[name] ?? 0) +
      ((target[name] ?? 0) * damp - (smoothed[name] ?? 0)) * k;
    setInfluence(name, smoothed[name]);
  }
  if ($("testSound").checked) {
    if (speech) {
      toPT(frameMessage(p));
      ptSounding = true;
    } else if (ptSounding) {
      toPT({ intensity: 0 });
      ptSounding = false;
    }
  }
  const now = performance.now();
  if (now - lastBarUpdate > 80) {
    lastBarUpdate = now;
    for (const [id, bar] of bars)
      bar.style.width = `${Math.round((result?.weights.get(id) ?? 0) * 100)}%`;
    $("testState").textContent = speech
      ? "speech"
      : gated
        ? "below threshold"
        : "quiet";
  }
}
async function toggleTest() {
  if (testing) return stopTest();
  if (recording || !samuel) return;
  if (!config.maps.some((m) => m.input))
    return setStatus("capture an input for at least one map first", true);
  config.targets.forEach((n) => (smoothed[n] = 0));
  gateOpen = false;
  quietFrames = 0;
  if (!(await startMic(onTestFrame))) return;
  testing = true;
  $("test").textContent = "stop test mode";
  $("test").classList.add("on");
  setStatus("test mode: speak");
  refreshButtons();
}
function stopTest() {
  if (!testing) return;
  testing = false;
  stopMic();
  if ($("testSound").checked) toPT({ intensity: 0 });
  $("test").textContent = "start test mode";
  $("test").classList.remove("on");
  $("testState").textContent = "";
  for (const bar of bars.values()) bar.style.width = "0";
  applyPose(selected()?.targets ?? {});
  setStatus("ready");
  refreshButtons();
}
$("test").addEventListener("click", toggleTest);

// settings sliders (stored in the configuration, so they export with it)
const SETTING_UI = {
  neighbours: ["sNeighbours", "vNeighbours", (v) => String(v)],
  power: ["sPower", "vPower", (v) => v.toFixed(2)],
  tongue: ["sTongue", "vTongue", (v) => v.toFixed(1)],
  front: ["sFront", "vFront", (v) => v.toFixed(1)],
  lip: ["sLip", "vLip", (v) => v.toFixed(1)],
  smoothing: ["sSmoothing", "vSmoothing", (v) => v.toFixed(2)],
  gate: ["sGate", "vGate", (v) => `${v} dB`],
  minIntensity: ["sMinInt", "vMinInt", (v) => (v > 0 ? v.toFixed(2) : "off")],
  minVoiceness: [
    "sMinVoice",
    "vMinVoice",
    (v) => (v > 0 ? v.toFixed(2) : "off"),
  ],
  softEdge: ["sSoft", "vSoft", (v) => (v > 0 ? `+${v.toFixed(2)}` : "hard")],
};
function renderSettings() {
  for (const [key, [input, label, fmt]] of Object.entries(SETTING_UI)) {
    $(input).value = settings()[key];
    $(label).textContent = fmt(+settings()[key]);
  }
}
for (const [key, [input, label, fmt]] of Object.entries(SETTING_UI)) {
  $(input).addEventListener("input", () => {
    const [lo, hi] = SETTING_RANGES[key];
    settings()[key] = clamp(Number($(input).value), lo, hi);
    $(label).textContent = fmt(settings()[key]);
    changed();
  });
}

// ---------------------------------------------------------------- loudness threshold + level meter (as in /samuel-live)
const meter = $("meter"),
  meterCtx = meter.getContext("2d"),
  MN = 300,
  mLevel = new Float32Array(MN),
  mOpen = new Uint8Array(MN);
let mHead = 0,
  mCount = 0,
  mDirty = true;
const gateRms = () => 10 ** (settings().gate / 20); // the slider is in dB relative to full scale
const gateEnabled = () => $("gateOn").checked;
try {
  $("gateOn").checked = localStorage.getItem("samuel-gate-on") !== "0";
} catch {}
$("gateOn").addEventListener("change", () => {
  try {
    localStorage.setItem("samuel-gate-on", $("gateOn").checked ? "1" : "0");
  } catch {}
  mDirty = true;
  drawCapture();
});
function pushMeter(level, open) {
  mLevel[mHead] = level;
  mOpen[mHead] = open ? 1 : 0;
  mHead = (mHead + 1) % MN;
  mCount = Math.min(MN, mCount + 1);
  mDirty = true;
}
function drawMeter() {
  requestAnimationFrame(drawMeter);
  if (!mDirty) return;
  mDirty = false;
  const W = meter.clientWidth,
    H = meter.clientHeight,
    dpr = window.devicePixelRatio || 1;
  if (!W) return;
  if (meter.width !== W * dpr) {
    meter.width = W * dpr;
    meter.height = H * dpr;
  }
  meterCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  meterCtx.clearRect(0, 0, W, H);
  const at = (k) => (mHead - mCount + k + MN) % MN,
    x = (k) => ((MN - mCount + k) / (MN - 1)) * (W - 1),
    y = (rms) => H - 3 - Math.min(1, Math.sqrt(rms) * 2.5) * (H - 6);
  meterCtx.fillStyle = "rgba(143,227,160,.18)";
  for (let k = 0; k < mCount; k++)
    if (mOpen[at(k)]) meterCtx.fillRect(x(k), 0, Math.max(1, W / MN), H); // shaded where speech is detected
  meterCtx.beginPath();
  for (let k = 0; k < mCount; k++)
    k
      ? meterCtx.lineTo(x(k), y(mLevel[at(k)]))
      : meterCtx.moveTo(x(k), y(mLevel[at(k)]));
  meterCtx.strokeStyle = "#9b8fa8";
  meterCtx.lineWidth = 1.4;
  meterCtx.stroke();
  if (gateEnabled()) {
    // the dashed line is the threshold
    meterCtx.setLineDash([5, 4]);
    meterCtx.strokeStyle = "#ffd27a";
    meterCtx.lineWidth = 1;
    meterCtx.beginPath();
    meterCtx.moveTo(0, y(gateRms()) + 0.5);
    meterCtx.lineTo(W, y(gateRms()) + 0.5);
    meterCtx.stroke();
    meterCtx.setLineDash([]);
  }
}
new ResizeObserver(() => {
  mDirty = true;
}).observe(meter);
$("sGate").addEventListener("input", () => {
  mDirty = true;
  drawCapture();
});
drawMeter();

// ---------------------------------------------------------------- webcam (MediaPipe face tracking) -> the avatar's morph targets
// MediaPipe's face landmarker scores the 52 ARKit blendshapes, which are the names Ready Player Me avatars use for their
// morph targets, so a target with one of those names simply follows the matching score. It is loaded from a CDN when you
// start the webcam (change these three constants to self-host it); `globalThis.__mediapipeLoader` can replace the import.
const MP_VERSION = "0.10.14";
const MP_MODULE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/vision_bundle.mjs`;
const MP_WASM = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/wasm`;
const MP_MODEL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const ARKIT = new Set(
  (
    "browDownLeft browDownRight browInnerUp browOuterUpLeft browOuterUpRight cheekPuff cheekSquintLeft cheekSquintRight eyeBlinkLeft eyeBlinkRight " +
    "eyeLookDownLeft eyeLookDownRight eyeLookInLeft eyeLookInRight eyeLookOutLeft eyeLookOutRight eyeLookUpLeft eyeLookUpRight eyeSquintLeft eyeSquintRight eyeWideLeft eyeWideRight " +
    "jawForward jawLeft jawOpen jawRight mouthClose mouthDimpleLeft mouthDimpleRight mouthFrownLeft mouthFrownRight mouthFunnel mouthLeft mouthLowerDownLeft mouthLowerDownRight " +
    "mouthPressLeft mouthPressRight mouthPucker mouthRight mouthRollLower mouthRollUpper mouthShrugLower mouthShrugUpper mouthSmileLeft mouthSmileRight mouthStretchLeft mouthStretchRight " +
    "mouthUpperUpLeft mouthUpperUpRight noseSneerLeft noseSneerRight tongueOut"
  ).split(" "),
);
const cam = {
  on: false,
  busy: false,
  stream: null,
  landmarker: null,
  raf: 0,
  lastTime: -1,
  values: {},
  countdown: 0,
};
const camPrefs = {
  mirror: true,
  smooth: 0.3,
  gain: 1,
  head: false,
  headGain: 1,
  ...(() => {
    try {
      return (
        JSON.parse(localStorage.getItem("samuel-morphtargets-webcam")) || {}
      );
    } catch {
      return {};
    }
  })(),
};
const saveCamPrefs = () => {
  try {
    localStorage.setItem(
      "samuel-morphtargets-webcam",
      JSON.stringify(camPrefs),
    );
  } catch {}
};
const swapSide = (name) =>
  name
    .replace(/Left$/, "\u0001")
    .replace(/Right$/, "Left")
    .replace(/\u0001$/, "Right"); // your left is the avatar's right in a mirror
$("camMirror").checked = camPrefs.mirror;
$("camSmooth").value = camPrefs.smooth;
$("camGain").value = camPrefs.gain;
$("camHead").checked = camPrefs.head;
$("camHeadGain").value = camPrefs.headGain;
function showCamPrefs() {
  $("vCamSmooth").textContent = Number(camPrefs.smooth).toFixed(2);
  $("vCamGain").textContent = Number(camPrefs.gain).toFixed(1) + "×";
  $("camVideo").style.transform = camPrefs.mirror ? "scaleX(-1)" : "";
  $("vCamHeadGain").textContent = Number(camPrefs.headGain).toFixed(1) + "×";
}
showCamPrefs();
$("camMirror").addEventListener("change", () => {
  camPrefs.mirror = $("camMirror").checked;
  saveCamPrefs();
  showCamPrefs();
  describeCam();
});
$("camSmooth").addEventListener("input", () => {
  camPrefs.smooth = Number($("camSmooth").value);
  saveCamPrefs();
  showCamPrefs();
});
$("camGain").addEventListener("input", () => {
  camPrefs.gain = Number($("camGain").value);
  saveCamPrefs();
  showCamPrefs();
});

// Head rotation: MediaPipe also returns the pose of the face as a 4x4 matrix. Its rotation becomes yaw, pitch and roll, which
// turn the avatar's Head bone (60%) and Neck bone (40%) away from their rest pose. When there is no neck bone, the head takes all.
let headBones = []; // [{ bone, rest: quaternion, share }]
avatarEl.addEventListener("model-loaded", () => {
  headBones = [];
  const found = {};
  avatarEl.object3D.traverse((o) => {
    if (o.isBone) {
      const n = o.name.toLowerCase();
      if ((n === "head" || n === "neck") && !found[n]) found[n] = o;
    }
  });
  if (found.head)
    headBones.push({
      bone: found.head,
      rest: found.head.quaternion.clone(),
      share: found.neck ? 0.6 : 1,
    });
  if (found.neck)
    headBones.push({
      bone: found.neck,
      rest: found.neck.quaternion.clone(),
      share: found.head ? 0.4 : 1,
    });
});
const head = {
  yaw: 0,
  pitch: 0,
  roll: 0,
  zero: { yaw: 0, pitch: 0, roll: 0 },
  seen: false,
};
function matrixAngles(m) {
  // column-major 4x4 -> yaw (about y), pitch (about x), roll (about z), applied in that order
  const col = (c) => {
    const x = m[c * 4],
      y = m[c * 4 + 1],
      z = m[c * 4 + 2],
      n = Math.hypot(x, y, z) || 1;
    return [x / n, y / n, z / n];
  }; // the matrix includes a scale
  const c0 = col(0),
    c1 = col(1),
    c2 = col(2),
    R = (row, c) => [c0, c1, c2][c][row];
  return {
    yaw: Math.atan2(R(0, 2), R(2, 2)),
    pitch: Math.asin(-clamp(R(1, 2), -1, 1)),
    roll: Math.atan2(R(1, 0), R(1, 1)),
  };
}
function updateHead(matrix) {
  if (!matrix || matrix.length < 16) return;
  const raw = matrixAngles(matrix),
    k = 1 - clamp(camPrefs.smooth, 0, 0.95),
    s = camPrefs.mirror ? -1 : 1; // a mirror turns the same way you do on screen, so yaw and roll flip
  const target = { yaw: s * raw.yaw, pitch: raw.pitch, roll: s * raw.roll };
  for (const key of ["yaw", "pitch", "roll"])
    head[key] = head.seen
      ? head[key] + (target[key] - head[key]) * k
      : target[key];
  head.seen = true;
  if (camPrefs.head && !testing) applyHead();
  $("camHeadInfo").textContent = camPrefs.head
    ? `yaw ${((head.yaw - head.zero.yaw) * 57.3).toFixed(0)}° · pitch ${((head.pitch - head.zero.pitch) * 57.3).toFixed(0)}° · roll ${((head.roll - head.zero.roll) * 57.3).toFixed(0)}°`
    : "";
}
function applyHead() {
  const THREE = globalThis.AFRAME?.THREE;
  if (!THREE || !headBones.length) return;
  const g = camPrefs.headGain,
    limit = 1.2; // about 70 degrees
  const euler = new THREE.Euler(
    clamp((head.pitch - head.zero.pitch) * g, -limit, limit),
    clamp((head.yaw - head.zero.yaw) * g, -limit, limit),
    clamp((head.roll - head.zero.roll) * g, -limit, limit),
    "YXZ",
  );
  for (const { bone, rest, share } of headBones) {
    const part = new THREE.Euler(
      euler.x * share,
      euler.y * share,
      euler.z * share,
      "YXZ",
    );
    bone.quaternion
      .copy(rest)
      .premultiply(new THREE.Quaternion().setFromEuler(part));
  }
}
function resetHead() {
  for (const { bone, rest } of headBones) bone.quaternion.copy(rest);
}
$("camHead").addEventListener("change", () => {
  camPrefs.head = $("camHead").checked;
  saveCamPrefs();
  if (camPrefs.head) {
    if (head.seen) applyHead();
  } else {
    resetHead();
    $("camHeadInfo").textContent = "";
  }
});
$("camHeadGain").addEventListener("input", () => {
  camPrefs.headGain = Number($("camHeadGain").value);
  saveCamPrefs();
  showCamPrefs();
  if (cam.on && camPrefs.head) applyHead();
});
$("camRecenter").addEventListener("click", () => {
  head.zero = { yaw: head.yaw, pitch: head.pitch, roll: head.roll };
  if (camPrefs.head) applyHead();
});
$("camMirror").addEventListener("change", () => {
  head.seen = false;
  head.zero = { yaw: 0, pitch: 0, roll: 0 };
}); // the angles flip sign: start again

function describeCam() {
  // which of the chosen morph targets the webcam can drive
  const used = config.targets.filter((n) => targetNames.includes(n)),
    driven = used.filter((n) => ARKIT.has(n)),
    rest = used.filter((n) => !ARKIT.has(n));
  $("camInfo").textContent = !used.length
    ? ""
    : `${driven.length} of the ${used.length} chosen morph targets follow the webcam.` +
      (rest.length ? ` No webcam equivalent for: ${rest.join(", ")}.` : "");
}
async function refreshCams() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const select = $("cam"),
    current = select.value;
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
    (d) => d.kind === "videoinput",
  );
  select.replaceChildren(new Option("default camera", ""));
  devices.forEach((d, i) =>
    select.append(new Option(d.label || `camera ${i + 1}`, d.deviceId)),
  );
  select.value = devices.some((d) => d.deviceId === current) ? current : "";
}
navigator.mediaDevices?.addEventListener?.("devicechange", refreshCams);
refreshCams();

async function startCam() {
  if (cam.on || cam.busy || testing) return;
  cam.busy = true;
  refreshButtons();
  setStatus("loading face tracking…");
  try {
    const mp = await (globalThis.__mediapipeLoader
      ? globalThis.__mediapipeLoader()
      : import(MP_MODULE));
    const fileset = await mp.FilesetResolver.forVisionTasks(MP_WASM);
    const make = (delegate) =>
      mp.FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MP_MODEL, delegate },
        runningMode: "VIDEO",
        numFaces: 1,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true,
      });
    try {
      cam.landmarker = await make("GPU");
    } catch {
      cam.landmarker = await make("CPU");
    }
    const video = { width: { ideal: 640 }, height: { ideal: 480 } };
    if ($("cam").value) video.deviceId = { exact: $("cam").value };
    cam.stream = await navigator.mediaDevices.getUserMedia({
      video,
      audio: false,
    });
    const el = $("camVideo");
    el.srcObject = cam.stream;
    el.style.display = "block";
    await el.play();
    refreshCams();
    cam.on = true;
    cam.lastTime = -1;
    cam.values = {};
    $("camStart").textContent = "stop webcam";
    setStatus("webcam on: make a face");
    describeCam();
    camLoop();
  } catch (error) {
    console.error(error);
    setStatus("couldn't start the webcam: " + error.message, true);
    stopCam();
  } finally {
    cam.busy = false;
    refreshButtons();
  }
}
function stopCam() {
  cam.on = false;
  cancelAnimationFrame(cam.raf);
  clearInterval(cam.countdown);
  cam.countdown = 0;
  cam.stream?.getTracks().forEach((t) => t.stop());
  cam.stream = null;
  try {
    cam.landmarker?.close();
  } catch {}
  cam.landmarker = null;
  resetHead();
  head.seen = false;
  $("camHeadInfo").textContent = "";
  const el = $("camVideo");
  el.srcObject = null;
  el.style.display = "none";
  $("camStart").textContent = "start webcam";
  $("camState").textContent = "";
  if (!testing) applyPose(selected()?.targets ?? {}); // back to the selected map's pose
  setStatus("ready");
  refreshButtons();
}
function camLoop() {
  if (!cam.on) return;
  cam.raf = requestAnimationFrame(camLoop);
  const el = $("camVideo");
  if (el.readyState < 2 || el.currentTime === cam.lastTime) return;
  cam.lastTime = el.currentTime;
  let result;
  try {
    result = cam.landmarker.detectForVideo(el, performance.now());
  } catch (error) {
    console.error(error);
    return;
  }
  const categories = result?.faceBlendshapes?.[0]?.categories;
  if (!categories) {
    if (!cam.countdown) $("camState").textContent = "no face found";
    return;
  }
  if (!cam.countdown && $("camState").textContent === "no face found")
    $("camState").textContent = "";
  updateHead(result.facialTransformationMatrixes?.[0]?.data);
  const raw = {};
  for (const c of categories)
    if (ARKIT.has(c.categoryName))
      raw[camPrefs.mirror ? swapSide(c.categoryName) : c.categoryName] =
        c.score;
  const k = 1 - clamp(camPrefs.smooth, 0, 0.95);
  for (const name of config.targets) {
    if (!(name in raw) || !targetNames.includes(name)) continue;
    const target = clamp(raw[name] * camPrefs.gain, 0, 1);
    cam.values[name] =
      (cam.values[name] ?? target) +
      (target - (cam.values[name] ?? target)) * k;
    if (!testing) setInfluence(name, cam.values[name]);
  }
}
function captureCam() {
  // the pose the avatar shows now becomes the selected map's sliders
  const map = selected();
  if (!map || !cam.on) return;
  let count = 0;
  for (const name of config.targets) {
    if (!(name in cam.values)) continue;
    const v = Math.round(cam.values[name] * 1000) / 1000;
    if (v < 0.0005) delete map.targets[name];
    else map.targets[name] = v;
    count++;
  }
  renderEditor();
  changed();
  setStatus(
    count
      ? `captured ${count} morph target${count === 1 ? "" : "s"} into "${map.name}"`
      : "nothing to capture yet: no face has been tracked",
    !count,
  );
}
function captureCamIn(seconds) {
  // time to look at the camera instead of the screen
  if (cam.countdown) {
    clearInterval(cam.countdown);
    cam.countdown = 0;
    $("camState").textContent = "";
    $("camCaptureIn").textContent = "…in 3 seconds";
    return;
  }
  let left = seconds;
  $("camCaptureIn").textContent = "cancel";
  const tick = () => {
    if (left > 0) {
      $("camState").textContent = `capturing in ${left}…`;
      left--;
      return;
    }
    clearInterval(cam.countdown);
    cam.countdown = 0;
    $("camState").textContent = "";
    $("camCaptureIn").textContent = "…in 3 seconds";
    captureCam();
  };
  tick();
  cam.countdown = setInterval(tick, 1000);
}
$("camStart").addEventListener("click", () =>
  cam.on ? stopCam() : startCam(),
);
$("camCapture").addEventListener("click", captureCam);
$("camCaptureIn").addEventListener("click", () => captureCamIn(3));
window.addEventListener("pagehide", () => {
  if (cam.on) stopCam();
});

function refreshButtons() {
  const ready =
    Boolean(samuel) &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    Boolean(window.AudioWorkletNode);
  $("rec").disabled = !ready || testing;
  $("mic").disabled = Boolean(mic);
  $("useFrame").disabled = !selected() || cursor < 0 || recording;
  $("srcUse").disabled = !selected() || !srcAny; // a var: refreshButtons first runs before `incoming` is declared
  $("camStart").disabled =
    cam.busy || (testing && !cam.on) || !navigator.mediaDevices?.getUserMedia;
  $("cam").disabled = cam.on || cam.busy;
  $("camCapture").disabled = !cam.on || !selected();
  $("camRecenter").disabled = !cam.on;
  $("camCaptureIn").disabled = !cam.on || !selected();
  $("test").disabled = !ready || recording || cam.on; // the webcam and test mode both drive the avatar
}
refreshButtons();

// ---------------------------------------------------------------- follow /timeline, /tts-timeline and /samuel
// They send the same messages they send to Pink Trombone (a pose, or an utterance of keyframes) with this page added to the
// recipients. Only the tongue, front constriction, lip and intensity matter here; indices are always on the 44-long tract
// scale (Pink Trombone rescales them by its tract length), which is the scale the maps were captured on.
const REMOTE_KEYS = {
  "tongue.index": "tongueIndex",
  "tongue.diameter": "tongueDiameter",
  "frontConstriction.index": "constrictionIndex",
  "frontConstriction.diameter": "constrictionDiameter",
  "lipConstriction.diameter": "lipDiameter",
  intensity: "intensity",
};
const follow = {
  mt: false,
  mtNames: new Set(),
  cur: {
    tongueIndex: 12.9,
    tongueDiameter: 2.43,
    constrictionIndex: 43,
    constrictionDiameter: 5,
    lipDiameter: 5,
    intensity: 0,
    voiceness: 1,
  },
  playback: null,
  raf: 0,
  lastMessage: 0,
};
try {
  const saved = localStorage.getItem("samuel-morphtargets-follow");
  if (saved !== null) $("follow").checked = saved === "1";
} catch {}
$("follow").addEventListener("change", () => {
  try {
    localStorage.setItem(
      "samuel-morphtargets-follow",
      $("follow").checked ? "1" : "0",
    );
  } catch {}
});

const pick = (source) => {
  // the numbers this page uses from a pose or a keyframe
  const out = {};
  for (const [key, name] of Object.entries(REMOTE_KEYS)) {
    const v = Number(source[key]);
    if (source[key] != null && Number.isFinite(v)) out[name] = v;
  }
  // voiceness: sent as is, or recovered from tenseness the way /timeline derives it (tenseness = 1 - cos(voiceness * PI/2))
  if (source.voiceness != null && Number.isFinite(Number(source.voiceness)))
    out.voiceness = clamp(Number(source.voiceness), 0, 1);
  else if (
    source.tenseness != null &&
    Number.isFinite(Number(source.tenseness))
  )
    out.voiceness =
      Math.acos(1 - clamp(Number(source.tenseness), 0, 1)) / (Math.PI / 2);
  // "mt.<morph target>": morph target values the sender worked out itself (/samuel with "avatar mouth: phoneme table")
  for (const key in source)
    if (key.startsWith("mt.") && Number.isFinite(Number(source[key])))
      out[key] = Number(source[key]);
  return out;
};
// ---------------------------------------------------------------- set a map's input from other pages
// Pink Trombone reports its constrictions (when asked, and while you move them with the mouse), and /samuel, /timeline and
// /tts-timeline send the poses and utterances they play (with "also drive avatar" ticked). The latest pose is kept here, and can
// become the selected map's input. Indices arrive on the sender's tract length and are converted to the 44-long scale the maps use.
var srcAny = false;
const incoming = {
  cur: {
    tongueIndex: 12.9,
    tongueDiameter: 2.43,
    constrictionIndex: 43,
    constrictionDiameter: 5,
    lipDiameter: 5,
    intensity: 0,
    voiceness: 0.8,
    frequency: 120,
  },
  playback: null,
  raf: 0,
  received: 0,
  any: false,
  lastWrite: 0,
};
const srcSounding = () => incoming.cur.intensity >= 0.05;
function receive(message) {
  if (!message || typeof message !== "object") return;
  const c = message.constrictions;
  if (c && typeof c === "object") {
    // Pink Trombone's report
    const scale =
        44 /
        (Number(message.tractLength) > 0 ? Number(message.tractLength) : 44),
      put = (key, value, k = 1) => {
        const v = Number(value) * k;
        if (value != null && Number.isFinite(v)) incoming.cur[key] = v;
      };
    put("tongueIndex", c.tongue?.index, scale);
    put("tongueDiameter", c.tongue?.diameter);
    put("constrictionIndex", c.frontConstriction?.index, scale);
    put("constrictionDiameter", c.frontConstriction?.diameter);
    put("lipDiameter", c.lipConstriction?.diameter);
    if (Number.isFinite(Number(message.voiceness)) && message.voiceness != null)
      incoming.cur.voiceness = clamp(Number(message.voiceness), 0, 1);
    if (!srcSounding()) incoming.cur.intensity = 0.7; // a report says where the articulators are, not that it is sounding
    incoming.playback = null;
  } else {
    const { utterance, lastKeyframe } = message;
    const frames =
      utterance &&
      typeof utterance === "object" &&
      Array.isArray(utterance.keyframes)
        ? utterance.keyframes
            .filter((k) => k && Number.isFinite(Number(k.time)))
            .map((k) => ({ time: Number(k.time), ...pick(k) }))
            .sort((a, b) => a.time - b.time)
        : [];
    if (frames.length) {
      if (lastKeyframe) {
        Object.assign(
          incoming.cur,
          ...frames.slice(-1).map(({ time, ...rest }) => rest),
        );
        incoming.playback = null;
      } else
        incoming.playback = {
          frames,
          start: performance.now(),
          from: { ...incoming.cur },
        };
    } else {
      const pose = pick(message);
      if (!Object.keys(pose).length && !lastKeyframe) return; // not a pose at all
      if (lastKeyframe) incoming.playback = null;
      Object.assign(incoming.cur, pose);
      if (Number.isFinite(Number(message.frequency)))
        incoming.cur.frequency = Number(message.frequency);
    }
  }
  incoming.received = performance.now();
  incoming.any = srcAny = true;
  if (!incoming.raf) incoming.raf = requestAnimationFrame(srcFrame);
  showIncoming();
}
const srcRound = (v) => Math.round(v * 1000) / 1000;
function inputFromIncoming() {
  const cur = incoming.cur,
    out = {};
  for (const key of INPUT_KEYS)
    out[key] = srcRound(
      key === "intensity" ? Math.max(cur.intensity ?? 0, 0.7) : cur[key],
    ); // intensity only matters for hearing the map
  return out;
}
function showIncoming() {
  const c = incoming.cur,
    ago = (performance.now() - incoming.received) / 1000;
  $("srcInfo").textContent = incoming.any
    ? `tongue ${f2(c.tongueIndex)} / ${f2(c.tongueDiameter)} · tip ${f2(c.constrictionIndex)} / ${f2(c.constrictionDiameter)} · lip ${f2(c.lipDiameter)} · ${srcSounding() ? "sounding" : "silent"} · ${ago < 1.5 ? "arriving" : `${ago.toFixed(0)} s ago`}`
    : "Nothing received yet.";
  $("srcUse").disabled = !selected() || !incoming.any;
}
function srcFrame(now) {
  incoming.raf = 0;
  const p = incoming.playback;
  if (p) {
    const t = (now - p.start) / 1000;
    for (const name of Object.values(REMOTE_KEYS))
      incoming.cur[name] = sampleKeyframes(p, name, t);
    if (t > p.frames[p.frames.length - 1].time) incoming.playback = null;
  }
  const map = selected();
  if (
    $("srcLive").checked &&
    map &&
    srcSounding() &&
    now - incoming.lastWrite > 100
  ) {
    // live: the selected map's input follows what arrives
    incoming.lastWrite = now;
    map.input = inputFromIncoming();
    renderMaps();
    renderEditor();
    changed();
  }
  showIncoming();
  if (p || now - incoming.received < 1500)
    incoming.raf = requestAnimationFrame(srcFrame);
}
$("srcUse").addEventListener("click", () => {
  const map = selected();
  if (!map || !incoming.any) return;
  map.input = inputFromIncoming();
  renderMaps();
  renderEditor();
  changed();
  setStatus(`used the pose from the other page as the input of "${map.name}"`);
});
$("srcAsk").addEventListener("click", () => {
  toPT({ command: "getConstrictions" });
  setStatus(
    "asked Pink Trombone for its pose (it must be open in another tab)",
  );
});
$("srcLive").addEventListener("change", () => {
  if ($("srcLive").checked && !selected())
    setStatus("select a map first: the live pose will become its input", true);
});

function onRemote(message) {
  receive(message); // keep the latest pose for "Set the input from another page", whatever the follow checkbox says
  if (!message || !$("follow").checked || testing || recording) return;
  const { utterance, lastKeyframe } = message;
  const frames =
    utterance &&
    typeof utterance === "object" &&
    Array.isArray(utterance.keyframes)
      ? utterance.keyframes
          .filter((k) => k && Number.isFinite(Number(k.time)))
          .map((k) => ({ time: Number(k.time), ...pick(k) }))
          .sort((a, b) => a.time - b.time)
      : [];
  const noteMt = (keys) => {
    // the morph targets a sender sent directly: remember their names, start unknown ones at 0
    for (const key of keys)
      if (key.startsWith("mt.")) {
        follow.mtNames.add(key.slice(3));
        if (follow.cur[key] === undefined) follow.cur[key] = 0;
      }
  };
  if (frames.length) {
    const mtKeys = new Set(
      frames.flatMap((f) =>
        Object.keys(f).filter((key) => key.startsWith("mt.")),
      ),
    );
    noteMt(mtKeys);
    follow.mt = mtKeys.size > 0; // an utterance with them drives the face directly; one without goes through the maps
    if (lastKeyframe) {
      Object.assign(
        follow.cur,
        ...frames.slice(-1).map(({ time, ...rest }) => rest),
      );
      follow.playback = null;
    } // "just the final pose"
    else
      follow.playback = {
        frames,
        start: performance.now(),
        from: { ...follow.cur },
      };
  } else {
    if (lastKeyframe) follow.playback = null; // Pink Trombone stops what it was playing
    const pose = pick(message),
      poseKeys = Object.keys(pose);
    noteMt(poseKeys);
    if (poseKeys.some((key) => key.startsWith("mt."))) follow.mt = true;
    else if (poseKeys.some((key) => key !== "intensity" && key !== "voiceness"))
      follow.mt = false; // a pose with only articulation: the maps again
    Object.assign(follow.cur, pose); // a pose: scrubbing, holding a pitch, silence
  }
  wakeFollower();
}
/** The value of one parameter t seconds into an utterance: a straight line from keyframe to keyframe, as Pink Trombone ramps it. */
function sampleKeyframes(p, name, t) {
  let prev = { time: 0, v: p.from[name] };
  for (const f of p.frames) {
    if (f[name] === undefined) continue;
    if (t <= f.time)
      return f.time > prev.time
        ? prev.v + (f[name] - prev.v) * ((t - prev.time) / (f.time - prev.time))
        : f[name];
    prev = { time: f.time, v: f[name] };
  }
  return prev.v; // after the last keyframe the value is held
}
const influenceOf = (name) => {
  for (const m of morphMeshes) {
    const i = m.morphTargetDictionary[name];
    if (i !== undefined) return m.morphTargetInfluences[i];
  }
  return 0;
};
function wakeFollower() {
  follow.lastMessage = performance.now();
  if (follow.raf) return;
  for (const n of config.targets) smoothed[n] = influenceOf(n); // start from whatever the face shows now
  follow.raf = requestAnimationFrame(followFrame);
}
function followFrame(now) {
  follow.raf = 0;
  if (testing || recording || !$("follow").checked) return;
  const p = follow.playback;
  if (p) {
    const t = (now - p.start) / 1000;
    for (const name of [
      ...Object.values(REMOTE_KEYS),
      "voiceness",
      ...[...follow.mtNames].map((n) => "mt." + n),
    ])
      follow.cur[name] = sampleKeyframes(p, name, t);
    if (t > p.frames[p.frames.length - 1].time) follow.playback = null; // finished: the last values stay in follow.cur
  }
  const sounding =
    follow.cur.intensity >= Math.max(0.05, settings().minIntensity ?? 0) &&
    voicenessOk(follow.cur.voiceness); // while Pink Trombone is silent the face relaxes to neutral
  // with morph targets sent along (phoneme table) they are used as they are; otherwise the maps blend the articulation
  const direct = follow.mt && sounding;
  const result =
    sounding && !follow.mt ? blend(follow.cur, config.maps, settings()) : null;
  const target = direct
    ? Object.fromEntries(
        [...follow.mtNames].map((n) => [n, follow.cur["mt." + n] ?? 0]),
      )
    : (result?.values ?? {});
  const k = 1 - settings().smoothing,
    damp = dampGain(follow.cur.intensity);
  for (const name of follow.mtNames.size
    ? new Set([...config.targets, ...follow.mtNames])
    : config.targets) {
    smoothed[name] =
      (smoothed[name] ?? 0) +
      ((target[name] ?? 0) * damp - (smoothed[name] ?? 0)) * k;
    setInfluence(name, smoothed[name]);
  }
  for (const [id, bar] of bars)
    bar.style.width = `${Math.round((result?.weights.get(id) ?? 0) * 100)}%`;
  $("followState").textContent = sounding
    ? follow.mt
      ? "following (phoneme table)"
      : "following"
    : "quiet";
  if (follow.playback || now - follow.lastMessage < 1500)
    follow.raf = requestAnimationFrame(followFrame);
  else {
    // nothing for a while: show the selected map again, as in the editor
    for (const bar of bars.values()) bar.style.width = "0";
    $("followState").textContent = "";
    applyPose(selected()?.targets ?? {});
  }
}

initConfig();
