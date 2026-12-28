(function () {
  const DEFAULT_BURSTS = [
    { c: 0.21, amp: 0.38, freq: 24, sigma: 0.042 },
    { c: 0.50, amp: 0.40, freq: 26, sigma: 0.040 },
    { c: 0.79, amp: 0.41, freq: 24, sigma: 0.042 }
  ];

  const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

  const state = {
    canvas: null,
    fromBursts: cloneBursts(DEFAULT_BURSTS),
    toBursts: cloneBursts(DEFAULT_BURSTS),
    morphStart: 0,
    morphDuration: 360,
    phase: 0,
    sweep: 0.12,
    flash: 0,
    lastTs: 0,
    rafId: 0,
    inView: true,
    paused: false
  };

  function cloneBursts(list) {
    return (list && list.length ? list : DEFAULT_BURSTS).map(function (b) {
      return { c: b.c, amp: b.amp, freq: b.freq, sigma: b.sigma };
    });
  }

  function normalizePair(a, b) {
    const len = Math.max(a.length, b.length);
    const outA = [];
    const outB = [];
    for (let i = 0; i < len; i++) {
      const ba = a[i] || { c: (b[i] && b[i].c) || 0.5, amp: 0, freq: (b[i] && b[i].freq) || 24, sigma: (b[i] && b[i].sigma) || 0.045 };
      const bb = b[i] || { c: (a[i] && a[i].c) || 0.5, amp: 0, freq: (a[i] && a[i].freq) || 24, sigma: (a[i] && a[i].sigma) || 0.045 };
      outA.push(ba);
      outB.push(bb);
    }
    return [outA, outB];
  }

  function easeOutExpo(t) {
    return t >= 1 ? 1 : 1 - Math.pow(2, -10 * t);
  }

  function currentBursts(now) {
    if (!state.morphStart || reducedMotionQuery.matches) {
      return state.toBursts;
    }
    const raw = Math.min(1, Math.max(0, (now - state.morphStart) / state.morphDuration));
    if (raw >= 1) {
      state.morphStart = 0;
      state.fromBursts = cloneBursts(state.toBursts);
      return state.toBursts;
    }
    const k = easeOutExpo(raw);
    const pair = normalizePair(state.fromBursts, state.toBursts);
    const a = pair[0];
    const b = pair[1];
    const res = [];
    for (let i = 0; i < a.length; i++) {
      res.push({
        c: a[i].c + (b[i].c - a[i].c) * k,
        amp: a[i].amp + (b[i].amp - a[i].amp) * k,
        freq: a[i].freq + (b[i].freq - a[i].freq) * k,
        sigma: a[i].sigma + (b[i].sigma - a[i].sigma) * k
      });
    }
    return res;
  }

  function isDaylight() {
    return document.documentElement.dataset.theme === "daylight";
  }

  function renderFrame(canvas, now, animate) {
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const midY = h * 0.52;
    const daylight = isDaylight();
    const bursts = currentBursts(now);

    // Screen ground (Dark phosphor CRT vs Daylight architectural plotter paper)
    ctx.fillStyle = daylight ? "#f8f6f0" : "#121617";
    ctx.fillRect(0, 0, w, h);

    // Subtle phosphor trigger sweep beam when live
    if (animate && !state.paused && !reducedMotionQuery.matches) {
      const sweepX = state.sweep * w;
      const grad = ctx.createLinearGradient(sweepX - w * 0.22, 0, sweepX + 12, 0);
      if (daylight) {
        grad.addColorStop(0, "rgba(214, 102, 16, 0)");
        grad.addColorStop(0.84, "rgba(214, 102, 16, 0.06)");
        grad.addColorStop(1, "rgba(214, 102, 16, 0.14)");
      } else {
        grad.addColorStop(0, "rgba(255, 138, 0, 0)");
        grad.addColorStop(0.84, "rgba(255, 138, 0, 0.05)");
        grad.addColorStop(1, "rgba(255, 168, 76, 0.13)");
      }
      ctx.fillStyle = grad;
      ctx.fillRect(Math.max(0, sweepX - w * 0.22), 0, w * 0.24, h);
    }

    // Precision telemetry grid (14 cols x 8 rows)
    const cols = 14;
    const rows = 8;
    ctx.strokeStyle = daylight ? "rgba(116, 112, 100, 0.22)" : "rgba(88, 102, 106, 0.20)";
    ctx.lineWidth = 1;
    for (let c = 1; c < cols; c++) {
      const x = Math.round((w / cols) * c) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (let r = 1; r < rows; r++) {
      const y = Math.round((h / rows) * r) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    // Center axis hairline + fine graduation ticks
    ctx.strokeStyle = daylight ? "rgba(84, 82, 74, 0.38)" : "rgba(130, 146, 150, 0.34)";
    ctx.beginPath();
    ctx.moveTo(0, Math.round(midY) + 0.5);
    ctx.lineTo(w, Math.round(midY) + 0.5);
    ctx.moveTo(Math.round(w * 0.5) + 0.5, 0);
    ctx.lineTo(Math.round(w * 0.5) + 0.5, h);
    for (let tx = 1; tx < cols * 5; tx++) {
      const x = Math.round((w / (cols * 5)) * tx) + 0.5;
      ctx.moveTo(x, midY - 4);
      ctx.lineTo(x, midY + 4);
    }
    for (let ty = 1; ty < rows * 4; ty++) {
      const y = Math.round((h / (rows * 4)) * ty) + 0.5;
      ctx.moveTo(w * 0.5 - 4, y);
      ctx.lineTo(w * 0.5 + 4, y);
    }
    ctx.stroke();

    const phaseOffset = animate ? state.phase : 0;
    const breath = animate ? 1 + 0.035 * Math.sin(phaseOffset * 0.9) : 1;

    function sampleY(t) {
      let v = 0;
      for (let i = 0; i < bursts.length; i++) {
        const b = bursts[i];
        const d = t - b.c;
        const env = Math.exp(-(d * d) / (2 * b.sigma * b.sigma));
        const pulse = breath + 0.04 * Math.sin(phaseOffset * 1.4 + i * 2.1);
        v += env * b.amp * pulse * Math.sin(d * b.freq * Math.PI - phaseOffset * 0.65);
      }
      v += 0.015 * Math.sin(t * 28 * Math.PI - phaseOffset * 2.2);
      return midY - v * h;
    }

    function tracePath() {
      ctx.beginPath();
      const steps = 420;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const x = t * w;
        const y = sampleY(t);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
    }

    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    const flashBoost = state.flash * 0.25;
    if (daylight) {
      // Crisp plotter ink bloom + burnt copper filament
      ctx.strokeStyle = "rgba(216, 108, 18, " + (0.18 + flashBoost * 0.5).toFixed(3) + ")";
      ctx.lineWidth = 8.5;
      tracePath();
      ctx.stroke();

      ctx.strokeStyle = "rgba(196, 84, 6, 0.72)";
      ctx.lineWidth = 3.8;
      tracePath();
      ctx.stroke();

      ctx.strokeStyle = "#8f3800";
      ctx.lineWidth = 1.9;
      tracePath();
      ctx.stroke();
    } else {
      // Wide amber phosphor bloom
      ctx.strokeStyle = "rgba(255, 138, 0, " + (0.26 + flashBoost).toFixed(3) + ")";
      ctx.lineWidth = 10;
      tracePath();
      ctx.stroke();

      // Mid orange glow
      ctx.strokeStyle = "rgba(255, 146, 43, 0.65)";
      ctx.lineWidth = 4.5;
      tracePath();
      ctx.stroke();

      // Razor bright plasma filament core
      ctx.strokeStyle = "#ffc78a";
      ctx.lineWidth = 2;
      tracePath();
      ctx.stroke();
    }

    // Leading phosphor trigger bead on live sweep
    if (animate && !state.paused && !reducedMotionQuery.matches) {
      const bx = state.sweep * w;
      const by = sampleY(state.sweep);
      ctx.beginPath();
      ctx.arc(bx, by, daylight ? 4.2 : 4.8, 0, Math.PI * 2);
      ctx.fillStyle = daylight ? "#c95400" : "#ffd8a8";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(bx, by, daylight ? 9 : 11, 0, Math.PI * 2);
      ctx.fillStyle = daylight ? "rgba(201, 84, 0, 0.22)" : "rgba(255, 152, 56, 0.34)";
      ctx.fill();
    }

    ctx.restore();
  }

  function shouldAnimate() {
    return !reducedMotionQuery.matches && !state.paused && state.inView && !document.hidden;
  }

  function tick(ts) {
    state.rafId = 0;
    if (!state.canvas) return;
    const dt = state.lastTs ? Math.min(0.05, (ts - state.lastTs) / 1000) : 0.016;
    state.lastTs = ts;

    state.phase += dt * 2.1;
    state.sweep = (state.sweep + dt * 0.24) % 1;
    if (state.flash > 0) {
      state.flash = Math.max(0, state.flash - dt * 2.4);
    }

    renderFrame(state.canvas, ts, true);

    if (shouldAnimate()) {
      state.rafId = requestAnimationFrame(tick);
    }
  }

  function ensureLoop(forceStaticPaint) {
    if (!state.canvas) return;
    if (shouldAnimate()) {
      if (!state.rafId) {
        state.lastTs = 0;
        state.rafId = requestAnimationFrame(tick);
      }
    } else {
      if (state.rafId) {
        cancelAnimationFrame(state.rafId);
        state.rafId = 0;
      }
      if (forceStaticPaint && state.inView && !document.hidden) {
        renderFrame(state.canvas, performance.now(), false);
      }
    }
  }

  function drawOscilloscope(canvas, preset) {
    state.canvas = canvas || state.canvas || document.getElementById("hero-scope");
    if (!state.canvas) return;
    if (preset && preset.length) {
      if (shouldAnimate()) {
        state.fromBursts = currentBursts(performance.now());
        state.toBursts = cloneBursts(preset);
        state.morphStart = performance.now();
        state.flash = 1;
      } else {
        state.fromBursts = cloneBursts(preset);
        state.toBursts = cloneBursts(preset);
        state.morphStart = 0;
        state.flash = 0;
      }
    }
    if (shouldAnimate()) {
      ensureLoop(false);
    } else {
      renderFrame(state.canvas, performance.now(), false);
    }
  }

  function setPaused(nextPaused) {
    state.paused = Boolean(nextPaused);
    ensureLoop(true);
    return state.paused;
  }

  window.__drawHeroOscilloscope = drawOscilloscope;
  window.__setHeroScopePaused = setPaused;
  window.__isHeroScopePaused = function () { return state.paused; };
  window.__redrawHeroScope = function () {
    if (state.canvas) renderFrame(state.canvas, performance.now(), shouldAnimate());
  };

  const canvas = document.getElementById("hero-scope");
  if (canvas) {
    state.canvas = canvas;
    if (typeof IntersectionObserver === "function") {
      const io = new IntersectionObserver(function (entries) {
        state.inView = entries.some(function (e) { return e.isIntersecting; });
        ensureLoop(false);
      }, { threshold: 0.05 });
      io.observe(canvas);
    }

    document.addEventListener("visibilitychange", function () { ensureLoop(false); });
    if (typeof reducedMotionQuery.addEventListener === "function") {
      reducedMotionQuery.addEventListener("change", function () { ensureLoop(true); });
    }
    if (shouldAnimate()) {
      ensureLoop(false);
    } else {
      renderFrame(canvas, performance.now(), false);
    }
  }
})();
