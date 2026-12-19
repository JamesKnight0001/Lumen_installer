// Adapted from Lumen_web/src/components/landing/Aurora.tsx.
// Repaint only when the window changes size. CSS animates the cached artwork.
function mountSky(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  let frame = 0;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => drawStars(canvas, ctx));
  });
  observer.observe(canvas);

  // Keep the form still while the stars follow the pointer.
  const area = document.body;
  area.addEventListener("pointermove", event => {
    if (event.pointerType !== "mouse" || document.documentElement.classList.contains("paused")) return;
    const x = event.clientX / window.innerWidth - 0.5;
    const y = event.clientY / window.innerHeight - 0.5;
    canvas.style.translate = `${x * 14}px ${y * 16}px`;
  });
  area.addEventListener("pointerleave", () => { canvas.style.translate = ""; });
}

function drawStars(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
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

}
