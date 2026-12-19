// Adapted from Lumen_web/src/components/landing/Aurora.tsx.
// Repaint only when the window changes size. CSS animates the cached artwork.
function mountSky(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  let frame = 0;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => drawTrails(canvas, ctx));
  });
  observer.observe(canvas);

  // Keep the form still while the light trails follow the pointer.
  const area = canvas.closest("main")!;
  area.addEventListener("pointermove", event => {
    if (event.pointerType !== "mouse" || document.documentElement.classList.contains("paused")) return;
    const x = event.clientX / window.innerWidth - 0.5;
    const y = event.clientY / window.innerHeight - 0.5;
    canvas.style.translate = `${x * 14}px ${y * 16}px`;
  });
  area.addEventListener("pointerleave", () => { canvas.style.translate = ""; });
}

function drawTrails(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const scale = Math.min(window.devicePixelRatio, 2, 2560 / w);
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  ctx.scale(scale, scale);

  let seed = 82;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  ctx.globalCompositeOperation = "lighter";
  for (let i = 0; i < w * 0.42; i++) {
    const x = random() * w;
    const y = random() * h;
    const r = 0.25 + Math.pow(random(), 5) * 1.2;
    ctx.fillStyle = "rgba(195,205,255," + (random() * 0.65 + 0.1) + ")";
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    if (r > 1.42) {
      const glow = ctx.createRadialGradient(x, y, 0, x, y, 12);
      glow.addColorStop(0, "#849aff52");
      glow.addColorStop(1, "#6575ff00");
      ctx.fillStyle = glow;
      ctx.fillRect(x - 12, y - 12, 24, 24);
    }
  }

  // Two twisted ribbons converge behind the options. The outer strands
  // fan out, while the dense folds catch a thin line of white light.
  ctx.scale(w / 1600, h / 900);
  ctx.lineCap = "round";
  function ribbon(right: boolean) {
    ctx.save();
    if (right) {
      ctx.translate(1600, -45);
      ctx.scale(-1, 1);
    }
    const hue = ctx.createLinearGradient(0, 0, 900, 0);
    hue.addColorStop(0, right ? "#f358bb" : "#517eff");
    hue.addColorStop(0.32, right ? "#983efa" : "#4437ff");
    hue.addColorStop(0.7, "#5221cd");
    hue.addColorStop(1, "#28048300");

    function strand(t: number, width: number, opacity: number, color: string | CanvasGradient) {
      ctx.beginPath();
      ctx.moveTo(-40, (right ? 224 : 342) + 255 * t);
      ctx.bezierCurveTo(230, 594 + t * 20, 340, 573 - 115 * t, 544, 610 + t * 37);
      ctx.bezierCurveTo(700, 640 + 132 * t, 764, 715, 950, 850);
      ctx.lineWidth = width;
      ctx.strokeStyle = color;
      ctx.globalAlpha = opacity;
      ctx.stroke();
    }
    for (let i = 0; i < 120; i++) {
      const p = i / 120;
      strand(0, 2 + p * p * 510, 0.004 + (1 - p) * 0.013, hue);
    }
    for (let i = 0; i < 380; i++) {
      const t = Math.pow(random(), 2.6) * (random() < 0.78 ? 1 : -0.52);
      strand(t, 0.45 + random() * 2, 0.025 + random() * 0.13, hue);
    }
    for (const t of [0, 0.022, 0.26, -0.34, 0.82]) {
      strand(t, 1, t === 0 ? 0.78 : 0.26, "#ffedff");
      strand(t, 7, 0.14, hue);
    }
    ctx.restore();
  }
  ribbon(false);
  ribbon(true);
}
