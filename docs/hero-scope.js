(function () {
  function drawOscilloscope(canvas, preset) {
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    const midY = h * 0.52;

    // Dark phosphor screen ground
    ctx.fillStyle = "#121617";
    ctx.fillRect(0, 0, w, h);

    // Precision telemetry grid (12 cols x 6 rows)
    const cols = 14;
    const rows = 8;
    ctx.strokeStyle = "rgba(88, 102, 106, 0.20)";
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
    ctx.strokeStyle = "rgba(130, 146, 150, 0.34)";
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

    // Tight three-spike damped bursts matching approved bench trace
    const bursts = preset || [
      { c: 0.21, amp: 0.38, freq: 24, sigma: 0.042 },
      { c: 0.50, amp: 0.40, freq: 26, sigma: 0.040 },
      { c: 0.79, amp: 0.41, freq: 24, sigma: 0.042 },
    ];

    function sampleY(t) {
      let v = 0;
      for (let i = 0; i < bursts.length; i++) {
        const b = bursts[i];
        const d = t - b.c;
        const env = Math.exp(-(d * d) / (2 * b.sigma * b.sigma));
        v += env * b.amp * Math.sin(d * b.freq * Math.PI);
      }
      // Subtle ambient carrier ripple
      v += 0.015 * Math.sin(t * 28 * Math.PI);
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

    // Wide amber phosphor bloom
    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.strokeStyle = "rgba(255, 138, 0, 0.26)";
    ctx.lineWidth = 10;
    tracePath();
    ctx.stroke();

    // Mid orange glow
    ctx.strokeStyle = "rgba(255, 146, 43, 0.62)";
    ctx.lineWidth = 4.5;
    tracePath();
    ctx.stroke();

    // Razor bright plasma filament core
    ctx.strokeStyle = "#ffc78a";
    ctx.lineWidth = 2;
    tracePath();
    ctx.stroke();
    ctx.restore();
  }

  window.__drawHeroOscilloscope = drawOscilloscope;
  const canvas = document.getElementById("hero-scope");
  drawOscilloscope(canvas);
})();
