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
}
