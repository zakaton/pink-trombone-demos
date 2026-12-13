// Phonetic typography: each word's letters are spread along the timeline according to a grapheme-phoneme alignment
// (align.js). A letter (or letter group like "sh") takes the time its phonemes take, so it is stretched horizontally
// to fill that time, and vertically by the phonemes' intensity. It reads the same phoneme inputs timeline.js does,
// so every edit made there (or in the word rows) shows up here.
(() => {
  const $ = (id) => document.getElementById(id);
  const card = $("typoCard"),
    scroller = $("typoScroller"),
    box = $("typoStage"),
    zoom = $("zoom"),
    mainScroller = $("scroller");
  const FONT =
      '800 100px ui-sans-serif, system-ui, "Helvetica Neue", Arial, sans-serif',
    CAP = 72; // a capital is about 72% of the font size
  const NS = "http://www.w3.org/2000/svg",
    measure = document.createElement("canvas").getContext("2d");
  measure.font = FONT;
  const widths = new Map();
  const natural = (ch) => {
    if (!widths.has(ch))
      widths.set(ch, Math.max(measure.measureText(ch).width, 8));
    return widths.get(ch);
  };
  const prefs = {
    on: true,
    height: "intensity",
    ipa: true,
    upper: false,
    size: 170,
    ...(() => {
      try {
        return JSON.parse(localStorage.getItem("tts-typography")) || {};
      } catch {
        return {};
      }
    })(),
  };
  const save = () => {
    try {
      localStorage.setItem("tts-typography", JSON.stringify(prefs));
    } catch {}
  };
  const VOWELS = new Set(Array.from("aeiouæɑɒɔəɛɜɝɚɪʊʌ"));
  const isVowel = (p) =>
    typeof phonemes === "object" && phonemes[p]
      ? phonemes[p].type === "vowel"
      : VOWELS.has(p);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  let raf = 0,
    lastSig = "";

  // the visible words with the phonemes (and timing) the timeline has laid out
  function words() {
    const out = [];
    let t = 0,
      pitch = 0; // pitch: semitones above the base frequency (the per-phoneme steps add up)
    resultsContainer.querySelectorAll(".result").forEach((r) => {
      if (r.style.display === "none") return;
      const phs = [];
      r.querySelectorAll(".phoneme").forEach((el) => {
        const dur = el.phonemeDuration ? el.phonemeDuration() / speed : 0;
        pitch += +(el.querySelector(".semitones")?.value || 0);
        phs.push({
          el,
          ph: el.phoneme,
          start: t,
          dur,
          pitch,
          intensity: clamp(+(el.querySelector(".intensity")?.value ?? 1), 0, 1),
        });
        t += dur;
      });
      out.push({ text: r.querySelector(".word")?.innerText || "", phs, r });
    });
    return { out, total: t };
  }
  const el = (name, attrs, text) => {
    const e = document.createElementNS(NS, name);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  };

  // Squash and stretch, like the blocks in the timeline: dragging a letter sideways changes the hold of its last phoneme
  // (how long it lasts), dragging up or down changes the intensity of its phonemes (how tall it is). The thin bar at the
  // right edge of a letter only stretches it.
  const setField = (e, cls, v, lo, hi) => {
    const input = e.querySelector("." + cls);
    if (!input) return;
    input.value = +clamp(v, lo, hi).toFixed(3);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  function startDrag(ev, members, p, maxH, mode, onClick, pxPerSt) {
    const last = members[members.length - 1];
    if (!last) return;
    ev.preventDefault();
    const pitch0 = members.map((m) => m.pitch),
      x0 = ev.clientX,
      y0 = ev.clientY,
      h0 = +last.el.querySelector(".hold")?.value || 0,
      i0 = members.map((m) => m.intensity),
      sp = speed;
    let moved = false;
    const round = (v) => Math.round(v * 100) / 100;
    // hear the letter while it is pressed: its phonemes in turn (for their durations), then the last one is held
    const hearing = Boolean(window.ttsHear?.on());
    const timers = [];
    if (hearing) {
      let at = 0;
      members.forEach((m) => {
        if (at === 0) window.ttsHear.el(m.el, m.pitch);
        else
          timers.push(
            setTimeout(() => window.ttsHear.el(m.el, m.pitch), at * 1000),
          );
        at += m.dur;
      });
    }
    const move = (e) => {
      const dx = e.clientX - x0,
        dy = e.clientY - y0;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      if (hearing) timers.splice(0).forEach(clearTimeout); // dragging: stop the sequence and hold the last phoneme as edited
      setField(last.el, "hold", round(h0 + (dx / p) * sp), 0, 2);
      const vertical = mode === "body" && !e.shiftKey; // holding Shift changes only the duration, whatever the vertical movement
      if (vertical && prefs.height === "pitch") {
        // like dragging a dot in the pitch lane: pins these phonemes to a manual pitch
        members.forEach((m, k) => {
          m.el.pitchManual = clamp(
            Math.round((pitch0[k] - dy / pxPerSt) * 2) / 2,
            -12,
            12,
          );
        });
        document.dispatchEvent(new Event("input"));
      } else if (vertical)
        members.forEach((m, k) =>
          setField(
            m.el,
            "intensity",
            Math.round((i0[k] - dy / maxH) * 20) / 20,
            0,
            1,
          ),
        );
      if (hearing) window.ttsHear.el(last.el); // after the edit, so the sound follows it (pitch and intensity)
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      timers.splice(0).forEach(clearTimeout);
      if (hearing) window.ttsHear.stop();
      else if (!moved) onClick(); // with hearing on, a click sounds the letter instead of playing the whole word
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  // "hear on hover": sound a letter's phonemes in turn (then hold the last) while the mouse is over it
  let hoverTimers = [],
    hoverSounding = false;
  function hoverStart(members) {
    hoverTimers.splice(0).forEach(clearTimeout);
    window.ttsHear.heard();
    hoverSounding = true;
    let at = 0;
    members.forEach((m) => {
      if (at === 0) window.ttsHear.el(m.el, m.pitch);
      else
        hoverTimers.push(
          setTimeout(() => window.ttsHear.el(m.el, m.pitch), at * 1000),
        );
      at += m.dur;
    });
  }
  function hoverStop() {
    hoverTimers.splice(0).forEach(clearTimeout);
    if (hoverSounding) {
      hoverSounding = false;
      window.ttsHear?.quiet();
    }
  }
  box.addEventListener("pointerleave", hoverStop);

  function render() {
    raf = 0;
    card.classList.toggle("off", !prefs.on);
    if (!prefs.on) return; // when off only the title and the "show" box remain, so it can be switched back on
    const { out, total } = words(),
      p = +zoom.value,
      H = prefs.size,
      ipaRow = prefs.ipa ? 20 : 4;
    // capital height budget: leave room above for ascenders (about 6%) and below the baseline for descenders (about 30%)
    // (capitals have neither, so they can be taller, and every letter has the same height at the same value)
    const up = prefs.upper,
      maxH = (H - ipaRow - 20) / (up ? 1.04 : 1.38),
      base = 16 + maxH * (up ? 1 : 1.06); // the top 16px hold the manual-pitch markers
    // height spans the pitch lane's full range (-12..+12 st, what its dots can be dragged to), with a floor so the lowest pitch stays visible
    const PITCH_MIN = -12,
      PITCH_MAX = 12,
      pitchFrac = (st) =>
        0.15 + 0.85 * clamp((st - PITCH_MIN) / (PITCH_MAX - PITCH_MIN), 0, 1);
    const pxPerSt = (maxH * 0.85) / (PITCH_MAX - PITCH_MIN); // dragging a letter by its full height moves the pitch across the whole range
    $("typoNote").textContent =
      prefs.height === "pitch"
        ? "height = pitch, from −12 st (shortest) to +12 st (tallest); drag up/down to pin a pitch"
        : "letters take the time of their phonemes (width) and " +
          (prefs.height === "intensity"
            ? "their intensity (height)"
            : "a fixed height");
    const W = Math.max((total + releaseTime / speed) * p + 40, 300);
    box.style.width = W + "px";
    const svg = el("svg", { width: W, height: H, xmlns: NS, id: "typoSvg" });
    svg.style.touchAction = "none";
    svg.append(
      el(
        "style",
        {},
        ".hit{cursor:move}.hit:hover{fill:rgba(255,255,255,.07)}.edge{cursor:ew-resize}.edge:hover{fill:rgba(255,255,255,.4)}.pin{cursor:pointer}.pin circle{fill:#ffd27a;stroke:#17131c;stroke-width:2}.pin:hover circle{fill:#fff}.pin text{display:none;fill:#17131c;font:700 10px ui-sans-serif,system-ui,sans-serif;pointer-events:none}.pin:hover text{display:block}",
      ),
    );
    svg.append(el("rect", { width: W, height: H, fill: "#1a1522", rx: 6 }));
    out.forEach((w, wi) => {
      if (!w.phs.length) return;
      const ph = w.phs.map((x) => x.ph),
        groups = alignGraphemes(w.text, ph, isVowel);
      const wordStart = w.phs[0].start * p;
      if (wi)
        svg.append(
          el("line", {
            x1: wordStart - 1,
            x2: wordStart - 1,
            y1: 6,
            y2: H - 6,
            stroke: "#352c41",
            "stroke-dasharray": "3 4",
          }),
        );
      for (const g of groups) {
        const members = g.phonemes.map((i) => w.phs[i]).filter(Boolean);
        const first = members[0] ?? w.phs[0],
          last = members[members.length - 1] ?? first;
        const x0 = first.start * p,
          slot = Math.max((last.start + last.dur - first.start) * p - 2, 6);
        let dur = 0,
          inten = 0,
          pit = 0;
        members.forEach((m) => {
          dur += m.dur;
          inten += m.intensity * m.dur;
          pit += m.pitch * m.dur;
        });
        pit = dur > 0 ? pit / dur : members.length ? members[0].pitch : 0;
        inten =
          dur > 0 ? inten / dur : members.length ? members[0].intensity : 0.5;
        const vowel = members.some((m) => isVowel(m.ph)),
          color = vowel ? "#f4a7c0" : "#7fd1c7";
        const voiced =
          !members.length ||
          members.every((m) => phonemes?.[m.ph]?.voiced !== false);
        // lead letters (silent, at the very start), the sounding letters, then trailing silent letters, share the slot
        const items = [
          ...Array.from(up ? (g.lead || "").toUpperCase() : g.lead || "").map(
            (c) => ({ c, weight: 0.4, silent: true }),
          ),
          ...Array.from(up ? g.letters.toUpperCase() : g.letters).map((c) => ({
            c,
            weight: 1,
            silent: false,
          })),
          ...Array.from(up ? g.silent.toUpperCase() : g.silent).map((c) => ({
            c,
            weight: 0.4,
            silent: true,
          })),
        ];
        const totalWeight = items.reduce((s, i) => s + i.weight, 0) || 1;
        let x = x0;
        const full =
          prefs.height === "intensity"
            ? 0.22 + 0.78 * inten
            : prefs.height === "pitch"
              ? pitchFrac(pit)
              : 1;
        for (const it of items) {
          const w1 = (slot * it.weight) / totalWeight,
            sx = clamp((w1 - 1) / natural(it.c), 0.06, 8);
          const h = maxH * full * (it.silent ? 0.55 : 1),
            sy = Math.max(h / CAP, 0.05);
          const t = el(
            "text",
            {
              transform: `translate(${x.toFixed(1)} ${base}) scale(${sx.toFixed(3)} ${sy.toFixed(3)})`,
              fill: color,
              "font-size": 100,
              opacity: it.silent ? 0.35 : voiced ? 1 : 0.7,
            },
            it.c,
          );
          t.style.font = FONT;
          svg.append(t);
          x += w1;
        }
        if (prefs.ipa && members.length)
          svg.append(
            el(
              "text",
              {
                x: x0 + 1,
                y: H - 5,
                fill: "#9b8fa8",
                "font-size": 12,
                style: "font-family:ui-sans-serif,system-ui,sans-serif",
              },
              members.map((m) => m.ph).join(""),
            ),
          );
        const play = () => w.r.querySelector(".play")?.click(); // a plain click plays the word
        const hit = el("rect", {
            class: "hit",
            x: x0,
            y: 0,
            width: slot + 2,
            height: H,
            fill: "transparent",
          }),
          edge = el("rect", {
            class: "edge",
            x: x0 + slot - 4,
            y: 6,
            width: 8,
            height: H - 12,
            rx: 3,
            fill: "transparent",
          });
        hit.addEventListener("pointerdown", (e) =>
          startDrag(e, members, p, maxH, "body", play, pxPerSt),
        );
        edge.addEventListener("pointerdown", (e) => {
          e.stopPropagation();
          startDrag(e, members, p, maxH, "edge", play, pxPerSt);
        });
        // hover: the thin edge bar counts as part of the letter, so crossing onto it doesn't cut the sound
        hit.addEventListener("pointerenter", (e) => {
          if (!e.buttons && members.length && window.ttsHear?.hover())
            hoverStart(members);
        });
        hit.addEventListener("pointerleave", (e) => {
          if (e.relatedTarget !== edge) hoverStop();
        });
        edge.addEventListener("pointerleave", (e) => {
          if (e.relatedTarget !== hit) hoverStop();
        });
        hit.addEventListener("pointerdown", hoverStop); // pressing hands over to the drag sound
        svg.append(hit, edge);
        // a yellow dot marks a manual pitch (as in the pitch lane); clicking it deletes the manual pitch, making those phonemes automatic again
        const manual = members.filter((m) => m.el.pitchManual != null);
        if (manual.length) {
          const r = clamp(slot / 2, 3, 7),
            cx = x0 + clamp(slot / 2, r, 12),
            pin = el("g", {
              class: "pin",
              transform: `translate(${cx.toFixed(1)} 8)`,
            });
          const pitch =
            manual.reduce((a, m) => a + m.el.pitchManual, 0) / manual.length;
          pin.append(
            el(
              "title",
              {},
              `manual pitch ${pitch > 0 ? "+" : ""}${+pitch.toFixed(1)} st: click to delete it (the pitch becomes automatic again)`,
            ),
            el("circle", { r }),
            el("text", { x: 0, y: 3.5, "text-anchor": "middle" }, "×"),
          );
          pin.addEventListener("pointerdown", (e) => {
            e.stopPropagation();
            e.preventDefault();
          });
          pin.addEventListener("click", (e) => {
            e.stopPropagation();
            manual.forEach((m) => delete m.el.pitchManual);
            document.dispatchEvent(new Event("input"));
          });
          svg.append(pin);
        }
      }
    });
    box.textContent = "";
    box.append(svg);
  }
  const schedule = () => {
    raf ||= requestAnimationFrame(render);
  };

  // controls
  $("typoOn").checked = prefs.on;
  $("typoHeight").value = prefs.height;
  $("typoIpa").checked = prefs.ipa;
  $("typoUpper").checked = prefs.upper;
  $("typoSize").value = prefs.size;
  $("typoOn").onchange = () => {
    prefs.on = $("typoOn").checked;
    save();
    schedule();
  };
  $("typoHeight").onchange = () => {
    prefs.height = $("typoHeight").value;
    save();
    schedule();
  };
  $("typoUpper").onchange = () => {
    prefs.upper = $("typoUpper").checked;
    save();
    schedule();
  };
  $("typoIpa").onchange = () => {
    prefs.ipa = $("typoIpa").checked;
    save();
    schedule();
  };
  $("typoSize").oninput = () => {
    prefs.size = +$("typoSize").value;
    save();
    schedule();
  };
  $("typoDownload").onclick = () => {
    const svg = $("typoSvg");
    if (!svg) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob([new XMLSerializer().serializeToString(svg)], {
        type: "image/svg+xml",
      }),
    );
    a.download = "phonetic-typography.svg";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  // scroll together with the timeline, and follow its playhead
  let syncing = false;
  const link = (a, b) =>
    a.addEventListener("scroll", () => {
      if (syncing) return;
      syncing = true;
      b.scrollLeft = a.scrollLeft;
      syncing = false;
    });
  link(mainScroller, scroller);
  link(scroller, mainScroller);
  const head = $("playhead"),
    mine = document.createElement("div");
  mine.style.cssText =
    "position:absolute;top:0;bottom:0;left:0;width:2px;background:var(--hot);display:none;pointer-events:none;z-index:3";
  box.parentElement.append(mine);
  box.parentElement.style.position = "relative";
  (function follow() {
    requestAnimationFrame(follow);
    const on = head.style.display === "block";
    mine.style.display = on && prefs.on ? "block" : "none";
    if (on) mine.style.transform = head.style.transform;
  })();
  document.addEventListener("input", schedule, true);
  document.addEventListener("change", schedule, true);
  zoom.addEventListener("input", schedule);
  new MutationObserver(schedule).observe(resultsContainer, {
    childList: true,
    subtree: true,
  });
  schedule();
})();
