import { get, keys } from "./browserFiles.mjs";

const root = document.querySelector("#app");
let previous,
  currentUrl,
  requestId = 0;
const tap = new Audio(new URL("../media/tap.mp3", import.meta.url));
tap.volume = 0.24;
root.addEventListener("click", (event) => {
  if (
    !event.target.closest(
      ".menu-disc,.ribbon button,.selection-footer button,.play-current,.gameplay-result button",
    )
  )
    return;
  tap.currentTime = 0;
  tap.play().catch(() => {});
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
