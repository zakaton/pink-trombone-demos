// Mini games to try the controller. Each game gets the controller's state every frame:
//   n, points        the corners (unit coordinates)
//   weights, point   each corner's share and the point (null until the voice has been applied once)
//   active           true while the voice is being applied (false when it is quiet or below the thresholds)
//   s                the "slider": the share of the chosen corner (0 to 1). With two corners that is just a slider along the line.
//   threshold        where the slider becomes a "button": pressed above it, released below 70% of it
// and draws itself on a canvas.

const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const COLORS = ["#ff6b9a", "#8fe3a0", "#7fd1c7", "#ffd27a"],
  NAMES = ["A", "B", "C", "D"];
const INK = "#e9e1ee",
  MUTE = "#9b8fa8",
  HOT = "#ff6b9a",
  GOOD = "#8fe3a0",
  BAD = "#ff8a8a",
  PANEL = "#2b2335";

/** A button made from the slider, with a little hysteresis; it reads as released while the voice is not being applied. */
function makeButton() {
  let down = false;
  return (inp) => {
    const level = inp.active ? inp.s : 0;
    if (down ? level < inp.threshold * 0.7 : level >= inp.threshold)
      down = !down;
    return down;
  };
}
function text(
  ctx,
  str,
  x,
  y,
  { size = 14, color = INK, align = "center", weight = "400" } = {},
) {
  ctx.font = `${weight} ${size}px system-ui`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.fillText(str, x, y);
}
function bar(ctx, x, y, w, h, value, color, threshold) {
  ctx.fillStyle = PANEL;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, h / 2);
  ctx.fill();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(x, y, Math.max(h, w * clamp(value, 0, 1)), h, h / 2);
  ctx.fill();
  if (threshold !== undefined) {
    ctx.fillStyle = "#ffd27a";
    ctx.fillRect(x + w * threshold - 1, y - 3, 2, h + 6);
  }
}
/** The shape in a centred square of the canvas: unit coordinates to pixels. */
const shapeBox = (W, H) => {
  const side = Math.min(W, H) - 40;
  return { x0: (W - side) / 2, y0: (H - side) / 2, side };
};
const toPx = (box, p) => [box.x0 + p.x * box.side, box.y0 + p.y * box.side];
function drawShape(ctx, W, H, inp, { weights = true } = {}) {
  const box = shapeBox(W, H),
    px = inp.points.map((p) => toPx(box, p));
  ctx.beginPath();
  px.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  if (px.length > 2) {
    ctx.closePath();
    ctx.fillStyle = "rgba(255,107,154,.07)";
    ctx.fill();
  }
  ctx.strokeStyle = "#6a5a80";
  ctx.lineWidth = 2;
  ctx.stroke();
  px.forEach(([x, y], i) => {
    ctx.fillStyle = COLORS[i];
    ctx.globalAlpha =
      weights && inp.weights ? 0.35 + 0.65 * inp.weights[i] : 0.6;
    ctx.beginPath();
    ctx.arc(x, y, 8, 0, 7);
    ctx.fill();
    ctx.globalAlpha = 1;
  });
  return box;
}
function drawPoint(ctx, box, inp) {
  if (!inp.point) return;
  const [x, y] = toPx(box, inp.point);
  ctx.fillStyle = inp.active ? "#fff" : "#8d8497";
  ctx.beginPath();
  ctx.arc(x, y, 7, 0, 7);
  ctx.fill();
}

// ---------------------------------------------------------------- monitor: no game, just the slider and the button
function monitor() {
  const press = makeButton();
  return {
    update() {},
    status: () => "",
    draw(ctx, W, H, inp) {
      const down = press(inp),
        left = 40,
        w = W - 80;
      text(
        ctx,
        `slider: the share of corner ${NAMES[inp.sliderIndex]}`,
        left,
        26,
        { align: "left", color: MUTE },
      );
      bar(ctx, left, 44, w, 16, inp.s, COLORS[inp.sliderIndex], inp.threshold);
      text(ctx, inp.s.toFixed(2), left + w, 26, {
        align: "right",
        color: MUTE,
      });
      ctx.fillStyle = down ? GOOD : PANEL;
      ctx.beginPath();
      ctx.roundRect(left, 84, 120, 44, 10);
      ctx.fill();
      text(ctx, down ? "pressed" : "button", left + 60, 106, {
        color: down ? "#1d1824" : MUTE,
        weight: "600",
      });
      text(
        ctx,
        `pressed above ${inp.threshold.toFixed(2)}, released below ${(inp.threshold * 0.7).toFixed(2)}`,
        left + 136,
        106,
        { align: "left", color: MUTE, size: 12 },
      );
      text(ctx, "corners", left, 160, { align: "left", color: MUTE });
      inp.points.forEach((_, i) => {
        const x = left + 100 + i * ((w - 100) / 4);
        bar(
          ctx,
          x,
          152,
          (w - 100) / 4 - 22,
          14,
          inp.weights?.[i] ?? 0,
          COLORS[i],
        );
        text(ctx, NAMES[i], x - 10, 160, { color: COLORS[i], size: 12 });
      });
      text(
        ctx,
        inp.active
          ? "voice applied"
          : "voice not applied (quiet, or below a threshold)",
        W / 2,
        H - 22,
        { color: inp.active ? GOOD : MUTE, size: 12 },
      );
    },
  };
}

// ---------------------------------------------------------------- slider zone: hold the slider in the zone
function zoneGame() {
  const WIDTH = 0.2;
  let zone = rand(0.2, 0.8),
    hold = 0,
    since = 0,
    done = 0,
    total = 0;
  const next = () => {
    let z;
    do z = rand(0.15, 0.85);
    while (Math.abs(z - zone) < 0.25);
    zone = z;
  };
  return {
    status: () =>
      done
        ? `${done} zones · ${(total / done).toFixed(1)} s each on average`
        : "hold the marker in the zone",
    update(inp, dt) {
      since += dt;
      if (inp.active && Math.abs(inp.s - zone) <= WIDTH / 2) hold += dt;
      else hold = Math.max(0, hold - dt * 2);
      if (hold >= 1) {
        done++;
        total += since;
        since = 0;
        hold = 0;
        next();
      }
    },
    draw(ctx, W, H, inp) {
      const left = 40,
        w = W - 80,
        y = H * 0.55;
      ctx.fillStyle = PANEL;
      ctx.fillRect(left, y - 4, w, 8);
      ctx.fillStyle = `rgba(143,227,160,${0.25 + 0.5 * hold})`;
      ctx.fillRect(left + (zone - WIDTH / 2) * w, y - 22, WIDTH * w, 44);
      ctx.strokeStyle = GOOD;
      ctx.lineWidth = 2;
      ctx.strokeRect(left + (zone - WIDTH / 2) * w, y - 22, WIDTH * w, 44);
      ctx.fillStyle = inp.active ? "#fff" : "#8d8497";
      ctx.beginPath();
      ctx.arc(left + inp.s * w, y, 11, 0, 7);
      ctx.fill();
      bar(ctx, left, H - 46, w, 10, hold, GOOD);
      text(ctx, "move the slider into the green zone and hold it", W / 2, 28, {
        color: MUTE,
      });
      text(ctx, `${done}`, W - 40, 28, {
        align: "right",
        size: 22,
        weight: "700",
        color: GOOD,
      });
    },
  };
}

// ---------------------------------------------------------------- reaction: press the button when it turns green
function reactGame() {
  const press = makeButton();
  let phase = "wait",
    timer = rand(1.5, 4),
    shown = 0,
    best = Infinity,
    last = null,
    wasDown = false,
    note = "";
  const reset = (message = "") => {
    phase = "wait";
    timer = rand(1.5, 4);
    note = message;
    shown = 0;
  };
  return {
    status: () =>
      best < Infinity
        ? `best ${Math.round(best * 1000)} ms`
        : "press when it turns green",
    update(inp, dt) {
      const down = press(inp),
        edge = down && !wasDown;
      wasDown = down;
      if (phase === "wait") {
        timer -= dt;
        if (edge) reset("too early!");
        else if (timer <= 0) {
          phase = "go";
          shown = 0;
        }
      } else if (phase === "go") {
        shown += dt;
        if (edge) {
          last = shown;
          best = Math.min(best, last);
          phase = "result";
          timer = 1.8;
        } else if (shown > 3) reset("too slow");
      } else {
        timer -= dt;
        if (timer <= 0 && !down) reset();
      }
    },
    draw(ctx, W, H) {
      const color =
        phase === "go"
          ? GOOD
          : phase === "result"
            ? "#7fd1c7"
            : note === "too early!"
              ? BAD
              : PANEL;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.roundRect(W / 2 - 140, H / 2 - 60, 280, 120, 16);
      ctx.fill();
      const label =
        phase === "go"
          ? "NOW!"
          : phase === "result"
            ? `${Math.round(last * 1000)} ms`
            : note || "wait…";
      text(ctx, label, W / 2, H / 2, {
        size: 30,
        weight: "700",
        color: phase === "wait" && !note ? MUTE : "#1d1824",
      });
      text(ctx, "the slider becomes a button above the threshold", W / 2, 28, {
        color: MUTE,
      });
    },
  };
}

// ---------------------------------------------------------------- catch: the slider is a paddle
function catchGame() {
  let balls = [],
    spawn = 0.6,
    caught = 0,
    lives = 3,
    over = false,
    speed = 0.35,
    paddle = 0.5;
  return {
    status: () =>
      over
        ? `game over: ${caught} caught`
        : `${caught} caught · ${"♥".repeat(lives)}`,
    update(inp, dt) {
      if (over) return;
      paddle = inp.s;
      spawn -= dt;
      if (spawn <= 0) {
        balls.push({ x: rand(0.1, 0.9), y: 0 });
        spawn = rand(0.9, 1.6) / (1 + caught * 0.03);
      }
      speed = 0.3 + caught * 0.01;
      for (const b of balls) b.y += speed * dt;
      balls = balls.filter((b) => {
        if (b.y < 0.9) return true;
        if (Math.abs(b.x - paddle) < 0.12) caught++;
        else if (--lives <= 0) over = true;
        return false;
      });
    },
    draw(ctx, W, H) {
      const left = 30,
        w = W - 60,
        y = H - 30;
      balls.forEach((b) => {
        ctx.fillStyle = HOT;
        ctx.beginPath();
        ctx.arc(left + b.x * w, 20 + b.y * (H - 60), 9, 0, 7);
        ctx.fill();
      });
      ctx.fillStyle = over ? BAD : GOOD;
      ctx.beginPath();
      ctx.roundRect(left + paddle * w - 0.12 * w, y, 0.24 * w, 12, 6);
      ctx.fill();
      if (over)
        text(ctx, "game over: press start to play again", W / 2, H / 2, {
          size: 18,
          color: BAD,
        });
    },
  };
}

// ---------------------------------------------------------------- corner buttons: make the lit corner's sound
function cornerGame(inp0) {
  const HOLD = 0.3,
    LIMIT = 6;
  let target = -1,
    held = 0,
    left = LIMIT,
    hits = 0,
    misses = 0,
    total = 0,
    flash = 0,
    flashOk = true;
  const pick = (n) => {
    let t;
    do t = Math.floor(Math.random() * n);
    while (n > 1 && t === target);
    target = t;
    held = 0;
    left = LIMIT;
  };
  pick(inp0.n);
  return {
    status: () =>
      hits + misses
        ? `${hits} hit · ${misses} missed${hits ? ` · ${(total / hits).toFixed(1)} s each` : ""}`
        : "make the sound of the lit corner",
    update(inp, dt) {
      if (target >= inp.n) pick(inp.n);
      flash = Math.max(0, flash - dt);
      left -= dt;
      if (inp.active && (inp.weights?.[target] ?? 0) >= inp.threshold)
        held += dt;
      else held = 0;
      if (held >= HOLD) {
        hits++;
        total += LIMIT - left;
        flash = 0.4;
        flashOk = true;
        pick(inp.n);
      } else if (left <= 0) {
        misses++;
        flash = 0.4;
        flashOk = false;
        pick(inp.n);
      }
    },
    draw(ctx, W, H, inp) {
      const gap = (W - 80) / inp.n;
      inp.points.forEach((_, i) => {
        const x = 40 + gap * (i + 0.5),
          y = H * 0.5,
          w = inp.weights?.[i] ?? 0,
          isTarget = i === target;
        ctx.fillStyle = PANEL;
        ctx.beginPath();
        ctx.arc(x, y, 44, 0, 7);
        ctx.fill();
        ctx.fillStyle = COLORS[i];
        ctx.globalAlpha = isTarget ? 1 : 0.35;
        ctx.beginPath();
        ctx.arc(x, y, 8 + 36 * w, 0, 7);
        ctx.fill();
        ctx.globalAlpha = 1;
        if (isTarget) {
          ctx.strokeStyle = "#fff";
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(
            x,
            y,
            50,
            -Math.PI / 2,
            -Math.PI / 2 + 2 * Math.PI * (held / HOLD),
          );
          ctx.stroke();
        }
        text(ctx, NAMES[i], x, y + 66, { color: COLORS[i], weight: "700" });
      });
      bar(
        ctx,
        40,
        H - 34,
        W - 80,
        8,
        left / LIMIT,
        flash > 0 && !flashOk ? BAD : "#554a66",
      );
      if (flash > 0)
        text(ctx, flashOk ? "✓" : "✗", W / 2, 40, {
          size: 30,
          color: flashOk ? GOOD : BAD,
          weight: "700",
        });
      else
        text(
          ctx,
          "the lit corner needs its share above the threshold",
          W / 2,
          28,
          { color: MUTE },
        );
    },
  };
}

// ---------------------------------------------------------------- target: bring the point into the circle
function targetGame() {
  const R = 0.08,
    HOLD = 0.8;
  let target = null,
    hold = 0,
    since = 0,
    done = 0,
    total = 0;
  const randomTarget = (inp) => {
    // a random spot inside the shape (a random mix of the corners)
    const w = inp.points.map(() => -Math.log(Math.random())),
      s = w.reduce((a, b) => a + b, 0);
    target = {
      x: inp.points.reduce((a, p, i) => a + (p.x * w[i]) / s, 0),
      y: inp.points.reduce((a, p, i) => a + (p.y * w[i]) / s, 0),
    };
  };
  return {
    status: () =>
      done
        ? `${done} targets · ${(total / done).toFixed(1)} s each on average`
        : "bring the point into the circle",
    update(inp, dt) {
      if (!target) randomTarget(inp);
      since += dt;
      const inside =
        inp.active &&
        inp.point &&
        Math.hypot(inp.point.x - target.x, inp.point.y - target.y) <= R;
      if (inside) hold += dt;
      else hold = Math.max(0, hold - dt * 2);
      if (hold >= HOLD) {
        done++;
        total += since;
        since = 0;
        hold = 0;
        let old = target;
        do randomTarget(inp);
        while (Math.hypot(old.x - target.x, old.y - target.y) < 0.3);
      }
    },
    draw(ctx, W, H, inp) {
      const box = drawShape(ctx, W, H, inp, { weights: false });
      if (target) {
        const [x, y] = toPx(box, target);
        ctx.fillStyle = `rgba(143,227,160,${0.15 + 0.5 * (hold / HOLD)})`;
        ctx.beginPath();
        ctx.arc(x, y, R * box.side, 0, 7);
        ctx.fill();
        ctx.strokeStyle = GOOD;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      drawPoint(ctx, box, inp);
      text(ctx, `${done}`, W - 24, 24, {
        align: "right",
        size: 22,
        weight: "700",
        color: GOOD,
      });
    },
  };
}

export const GAMES = [
  {
    id: "monitor",
    name: "Monitor: see the slider and the button",
    make: monitor,
  },
  { id: "zone", name: "Slider: hold it in the zone", make: zoneGame },
  { id: "react", name: "Button: press when it turns green", make: reactGame },
  { id: "catch", name: "Slider: catch the falling balls", make: catchGame },
  {
    id: "corner",
    name: "Corner buttons: make the lit corner's sound",
    make: cornerGame,
  },
  {
    id: "target",
    name: "Target: bring the point into the circle",
    make: targetGame,
  },
];

/** Runs one game at a time on a canvas. getInput() gives the controller's state (see the top of this file). */
export function createGames({ canvas, getInput, onStatus }) {
  const ctx = canvas.getContext("2d");
  let game = null,
    id = "monitor",
    last = performance.now(),
    running = false,
    W = 0,
    H = 0;
  function resize() {
    const dpr = devicePixelRatio || 1,
      r = canvas.getBoundingClientRect();
    W = r.width;
    H = r.height;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  new ResizeObserver(resize).observe(canvas);
  function loop(now) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    if (W) {
      const inp = getInput();
      ctx.clearRect(0, 0, W, H);
      game ??= GAMES.find((g) => g.id === id).make(inp);
      if (running || id === "monitor") game.update(inp, dt);
      game.draw(ctx, W, H, inp);
      if (!running && id !== "monitor")
        text(ctx, "press start", W / 2, H - 20, { color: MUTE });
      onStatus?.(game.status());
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
  return {
    select(newId) {
      id = newId;
      game = null;
      running = false;
    },
    start() {
      game = null;
      running = true;
    },
    stop() {
      running = false;
      game = null;
    },
    get running() {
      return running;
    },
  };
}
