import { get, keys } from "./browserFiles.mjs";

const root = document.querySelector("#app");
let previous,
  currentUrl,
  requestId = 0;
const tap = new Audio(new URL("../media/tap.mp3", import.meta.url));
tap.volume = 0.24;
const samples = new Map();
document.addEventListener('deck-sample', ({detail}) => {
  const sound = new Audio(detail.url);
  sound.volume = .35;
  samples.set(detail.name, sound);
});
root.addEventListener("click", (event) => {
  if (
    !event.target.closest(
      ".menu-disc,.ribbon button,.selection-footer button,.play-current,.gameplay-result button",
    )
  )
    return;
  const name = event.target.closest('.menu-disc')
    ? (event.target.closest('.expanded') ? 'osu-logo-swoosh' : 'osu-logo-select')
    : event.target.closest('.menu-play') ? 'button-play-select'
    : event.target.closest('.menu-back,.selection-back') ? 'back-to-top' : 'button-default-select';
  const sound = samples.get(name) ?? tap;
  sound.currentTime = 0;
  sound.play().catch(() => {});
});
document.addEventListener("keydown", (event) => {
  if (
    event.repeat ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.target.closest("input,select,textarea,[contenteditable=true]")
  )
    return;
  const main = root.querySelector("main");
  if (!main) return;
  const scene = main.dataset.scene;
  const shortcuts = {
    select: {
      F2: ".random-map",
      Escape: ".selection-back",
      Enter: ".play-current",
    },
    result: {
      Escape: ".gameplay-result button:last-child",
      Enter: ".gameplay-result .primary",
    },
    home: {
      KeyP: ".enter-songs,.menu-play,.menu-disc",
      KeyB: ".header-actions button",
      KeyO: ".header-actions button:nth-child(2)",
      Escape: ".menu-back,.expanded .menu-disc",
    },
  };
  if (scene === "home" && event.target.closest(".deck")) return;
  if (event.code === "Enter" && event.target.closest("button,a,summary"))
    return;
  const selector = shortcuts[scene]?.[event.code];
  if (!selector) return;
  const button = main.querySelector(selector);
  if (button && !button.disabled) {
    event.preventDefault();
    button.click();
  }
});

// Resolve the first background event inside this beatmap set only. Never load external URLs.
export function backgroundPath(text, path) {
  const match = /^\s*(?:0|Background)\s*,\s*\d+\s*,\s*"([^"\r\n]+)"/im.exec(
    text,
  );
  if (!match) return null;
  const name = match[1].replaceAll("\\", "/");
  if (
    !/\.(?:png|jpe?g|webp)$/i.test(name) ||
    name.includes(":") ||
    name.startsWith("/") ||
    name.split("/").includes("..")
  )
    return null;
  return path.slice(0, path.lastIndexOf("/") + 1) + name;
}
async function updateBackground() {
  const path = root.querySelector("main")?.dataset.chart;
  if (path === previous) return;
  previous = path;
  const id = ++requestId;
  document.body.style.removeProperty("--chart-image");
  if (currentUrl) {
    URL.revokeObjectURL(currentUrl);
    currentUrl = null;
  }
  if (!path?.startsWith("beatmaps/")) return;
  try {
    const map = await get(path);
    if (!map || id !== requestId) return;
    const imagePath = backgroundPath(new TextDecoder().decode(map.data), path);
    if (!imagePath) return;
    let file = await get(imagePath);
    if (!file) {
      const prefix = path.slice(0, path.lastIndexOf("/") + 1);
      const candidate = (await keys(prefix)).find(
        (p) => p.toLowerCase() === imagePath.toLowerCase(),
      );
      if (candidate) file = await get(candidate);
    }
    if (!file || id !== requestId || file.data.length > 12 * 1024 * 1024)
      return;
    const url = URL.createObjectURL(new Blob([file.data]));
    const image = new Image();
    image.src = url;
    try {
      await image.decode();
    } catch {
      URL.revokeObjectURL(url);
      return;
    }
    if (id !== requestId) {
      URL.revokeObjectURL(url);
      return;
    }
    currentUrl = url;
    document.body.style.setProperty("--chart-image", 'url("' + url + '")');
  } catch {
    /* A missing picture must never block local play. */
  }
}
new MutationObserver(updateBackground).observe(root, {
  subtree: true,
  childList: true,
  attributes: true,
  attributeFilter: ["data-chart"],
});
updateBackground();

import { previewSpectrum } from "./browserAudio.mjs";

// Port of Screens/Menu/LogoVisualisation.cs. Draw only while the menu is visible.
const bins = new Uint8Array(256);
const levels = new Float32Array(200);
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
let spectrumRequest, lastDraw = 0, offset = 0, lastSample = 0;
function scheduleSpectrum() {
  cancelAnimationFrame(spectrumRequest);
  spectrumRequest = requestAnimationFrame(spectrumFrame);
}
function spectrumFrame(now) {
  const surface = root.querySelector(".spectrum");
  if (!surface || reducedMotion.matches || document.hidden) return;
  scheduleSpectrum();
  if (now - lastDraw < 32) return;
  const elapsed = Math.min(500, now - lastDraw);
  lastDraw = now;
  const ctx = surface.getContext("2d");
  ctx.clearRect(0, 0, 720, 720);
  const sample = now - lastSample > 50;
  if (sample) {
    previewSpectrum(bins);
    offset = (offset + 5) % 200;
    lastSample = now;
  }
  ctx.save();
  ctx.translate(360, 360);
  ctx.fillStyle = "rgba(255,255,255,.12)";
  for (let i = 0; i < 200; i++) {
    const value = sample ? bins[(i + offset) % 200] / 510 : 0;
    levels[i] = Math.max(value, levels[i] - elapsed * .0024 * (levels[i] + .03));
    if (levels[i] < .005) continue;
    for (let round = 0; round < 5; round++) {
      ctx.save();
      ctx.rotate((i / 200 + round / 5) * Math.PI * 2);
      ctx.fillRect(192, -3, levels[i] * 237, 6);
      ctx.restore();
    }
  }
  ctx.restore();
}
let menuCanvas;
function syncSpectrum() {
  const surface = root.querySelector(".spectrum");
  if (surface !== menuCanvas) {
    menuCanvas = surface;
    if (surface) {
      levels.fill(0);
      scheduleSpectrum();
    }
  }
}
new MutationObserver(syncSpectrum).observe(root, { childList:true, subtree:true });
syncSpectrum();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && menuCanvas) scheduleSpectrum();
});

// ArgonCursor.cs colours and press expansion. Keep pointer input on the game canvas.
let cursor, down = false;
function locate(event) {
  if (!event.target.matches(".canvas-panel canvas")) return;
  cursor = event.target.parentNode.querySelector(".argon-cursor");
  if (!cursor) return;
  const rect = event.target.getBoundingClientRect();
  cursor.style.transform = 'translate3d(' + (event.clientX - rect.left) + 'px,' +
    (event.clientY - rect.top) + 'px,0)';
  if (!reducedMotion.matches && event.type === "pointermove") {
    leaveTrail(event.target.parentNode, event.clientX - rect.left, event.clientY - rect.top);
  }
  cursor.classList.toggle("pressed", down);
  cursor.classList.add("visible");
}
root.addEventListener("pointermove", locate);
root.addEventListener("pointerdown", event => {down = true; locate(event);});
for (const name of ["pointerup", "pointercancel", "blur"]) {
  window.addEventListener(name, event => {
    down = false;
    cursor?.classList.remove("pressed");
    if (event.pointerType === "touch" || name === "blur") cursor?.classList.remove("visible");
  });
}
root.addEventListener("pointerout", event => {
  if (event.target.matches(".canvas-panel canvas")) cursor?.classList.remove("visible");
});

// Bounded sprite pool using the same texture as ArgonCursorTrail.
let lastX, lastY, lastTick = 0, nextTrail = 0;
function leaveTrail(panel, x, y) {
  const trail = panel.querySelector('.argon-trail');
  if (!trail) return;
  const now = performance.now();
  if (now-lastTick < 8) return;
  const length = Math.hypot(x-lastX,y-lastY);
  if (now-lastTick < 80 && length > 3) {
    const count = Math.min(3,Math.ceil(length / 10));
    for (let i=1; i<=count; ++i) {
      let node = trail.children[nextTrail];
      if (!node) {
        node = document.createElement('i');
        trail.appendChild(node);
      }
      nextTrail = (nextTrail+1)%12;
      node.style.transform = 'translate('+(lastX+(x-lastX)*i/count)+'px,'+(lastY+(y-lastY)*i/count)+'px)';
      if (!node.fade) node.fade = node.animate([{opacity:.38},{opacity:0}],{duration:74,easing:'ease-out'});
      else { node.fade.currentTime=0; node.fade.play(); }
    }
  }
  lastX=x; lastY=y; lastTick=now;
}
