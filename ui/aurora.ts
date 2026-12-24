// Keep a single scene and animation timeline for both window layouts.
function mountSky(scene: HTMLElement) {
  const compact = matchMedia("(max-width: 799px)");
  const main = document.querySelector("main")!;
  const banner = document.querySelector("#viewIdle .hero")!;
  function layout() {
    if (compact.matches) banner.prepend(scene);
    else main.before(scene);
  }
  compact.addEventListener("change", layout);
  layout();

  // Procedural wind waves for the scarf ribbons, upward-swept tail tip, and drifting motes.
  const ribbonFront = scene.querySelector<SVGPathElement>(".ribbon");
  const ribbonShade = scene.querySelector<SVGPathElement>(".ribbon-shade");
  const ribbonBack = scene.querySelector<SVGPathElement>(".ribbon-back");
  const tailMain = scene.querySelector<SVGPathElement>("[data-tail='main']");
  const tailShade = scene.querySelector<SVGPathElement>("[data-tail='shade']");
  const tailHi = scene.querySelector<SVGPathElement>("[data-tail='hi']");
  const motes = scene.querySelector<SVGPathElement>(".motes");

  if (!ribbonFront || !ribbonBack) return;

  function sampleArc(
    startX: number,
    startY: number,
    totalLen: number,
    steps: number,
    angleFn: (u: number) => number,
    clampY?: number,
  ): Array<[number, number, number, number]> {
    const ds = totalLen / steps;
    const pts: Array<[number, number, number, number]> = new Array(steps + 1);
    let x = startX;
    let y = startY;
    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      const th = angleFn(u);
      const tx = -Math.cos(th);
      const ty = Math.sin(th);
      const py = clampY !== undefined ? Math.min(clampY, y) : y;
      pts[i] = [x, py, -ty, tx];
      if (i < steps) {
        x += tx * ds;
        y += ty * ds;
      }
    }
    return pts;
  }

  function sweepPts(
    pts: Array<[number, number, number, number]>,
    widthFn: (u: number) => [number, number],
    offsetFn?: (u: number) => number,
    clampY?: number,
  ): string {
    const n = pts.length - 1;
    const up: string[] = new Array(n + 1);
    const dn: string[] = new Array(n + 1);
    for (let i = 0; i <= n; i++) {
      const u = i / n;
      const [x, y, nx, ny] = pts[i];
      const off = offsetFn ? offsetFn(u) : 0;
      const [tw, bw] = widthFn(u);
      const uy = y + ny * (off + tw);
      const ly = y + ny * (off - bw);
      up[i] = `${(x + nx * (off + tw)).toFixed(1)} ${(clampY !== undefined ? Math.min(clampY, uy) : uy).toFixed(1)}`;
      dn[n - i] = `${(x + nx * (off - bw)).toFixed(1)} ${(clampY !== undefined ? Math.min(clampY, ly) : ly).toFixed(1)}`;
    }
    return `M${up.join("L")}L${dn.join("L")}Z`;
  }

  function drawSceneFrame(sec: number) {
    const t = sec * 2.35;
    const gust = Math.sin(sec * 0.72);

    // Front scarf ribbon (anchored tightly at knot 181,346)
    const frontPts = sampleArc(181, 346, 150, 22, (u) => {
      const wind = t - 5.2 * u + gust * 0.6 * u;
      const env = 1 - Math.exp(-4.2 * u);
      return 0.04 + env * (0.28 * Math.sin(wind) + 0.11 * Math.sin(2 * wind + 0.5)) - 0.09 * gust * u;
    });
    const frontWidth = (u: number): [number, number] => {
      const w = (8.2 + 2.8 * Math.sin(u * Math.PI)) * Math.pow(1 - Math.pow(u, 4.5), 0.74);
      return [w * 0.9, w];
    };
    ribbonFront!.setAttribute("d", sweepPts(frontPts, frontWidth));
    if (ribbonShade) {
      ribbonShade.setAttribute(
        "d",
        sweepPts(
          frontPts,
          (u) => {
            const [, bw] = frontWidth(u);
            return [bw * 0.12, bw];
          },
          (u) => {
            const [, bw] = frontWidth(u);
            return -bw * 0.44;
          },
        ),
      );
    }

    // Back scarf ribbon (slight phase lag)
    const backPts = sampleArc(177, 345, 118, 18, (u) => {
      const wind = t - 4.4 * u + 0.85 + gust * 0.45 * u;
      const env = 1 - Math.exp(-4.5 * u);
      return 0.22 + env * (0.26 * Math.sin(wind) + 0.09 * Math.sin(2 * wind)) - 0.08 * gust * u;
    });
    const backWidth = (u: number): [number, number] => {
      const w = (6.5 + 1.8 * Math.sin(u * Math.PI)) * Math.pow(1 - Math.pow(u, 4.2), 0.72);
      return [w * 0.9, w * 0.9];
    };
    ribbonBack!.setAttribute("d", sweepPts(backPts, backWidth));

    // Cohesive seated tail waving gently upward — framed cleanly inside viewport (x >= 20, y <= 520).
    if (tailMain && tailShade && tailHi) {
      const tailPts = sampleArc(
        122,
        511,
        112,
        22,
        (u) => {
          const wave = sec * 1.65 - 2.6 * u;
          // Negative theta slopes upward (dx = -cos, dy = sin -> negative dy moves up).
          return -0.34 - 0.62 * Math.pow(u, 1.05) + u * (0.14 * Math.sin(wave) + 0.06 * gust);
        },
        520,
      );
      const tailWidth = (u: number): [number, number] => {
        const base = (12.0 + 14.0 * Math.sin(Math.pow(u, 0.8) * Math.PI)) * Math.pow(1 - Math.pow(u, 2.6), 0.72);
        const tuft = u > 0.22 && u < 0.84 ? 3.2 * Math.pow(Math.max(0, Math.sin(u * 18.0)), 2.2) : 0;
        return [base * 0.92 + tuft, base * 0.95];
      };
      tailMain.setAttribute("d", sweepPts(tailPts, tailWidth, undefined, 522));
      tailShade.setAttribute(
        "d",
        sweepPts(
          tailPts,
          (u) => {
            const [, bw] = tailWidth(u);
            return [bw * 0.08, bw * 0.98];
          },
          (u) => {
            const [, bw] = tailWidth(u);
            return -bw * 0.4;
          },
          522,
        ),
      );
      tailHi.setAttribute(
        "d",
        sweepPts(
          tailPts.slice(1, 15),
          (u) => {
            const env = Math.sin(u * Math.PI);
            return [2.4 * env, 0.7 * env];
          },
          (u) => {
            const [tw] = tailWidth(u * 0.7);
            return Math.max(1.5, tw * 0.52);
          },
          518,
        ),
      );
    }

    // Subtle drifting alpine snow/light motes skimming across the ridge.
    if (motes) {
      let d = "";
      for (let i = 0; i < 14; i++) {
        const speed = 14 + (i % 5) * 4.5;
        const x = (((360 - sec * speed - i * 31) % 420) + 420) % 420 - 30;
        const baseY = 120 + ((i * 53) % 390);
        const y = baseY + Math.sin(sec * 0.8 + i * 1.7) * 9;
        const r = 1.0 + (i % 3) * 0.65;
        d += `M${x.toFixed(1)} ${(y - r).toFixed(1)}L${(x + r).toFixed(1)} ${y.toFixed(1)}L${x.toFixed(1)} ${(y + r).toFixed(1)}L${(x - r).toFixed(1)} ${y.toFixed(1)}Z`;
      }
      motes.setAttribute("d", d);
    }
  }

  const root = document.documentElement;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let rafId = 0;
  let startMs = performance.now();
  let frozenSec = 0;

  function tick(now: number) {
    const sec = (now - startMs) * 0.001;
    frozenSec = sec;
    drawSceneFrame(sec);
    rafId = requestAnimationFrame(tick);
  }

  function syncMotion() {
    cancelAnimationFrame(rafId);
    if (reduced.matches) {
      drawSceneFrame(0.35);
    } else if (root.classList.contains("paused")) {
      drawSceneFrame(frozenSec);
    } else {
      startMs = performance.now() - frozenSec * 1000;
      rafId = requestAnimationFrame(tick);
    }
  }

  const observer = new MutationObserver(syncMotion);
  observer.observe(root, { attributes: true, attributeFilter: ["class"] });
  reduced.addEventListener("change", syncMotion);
  syncMotion();
}
