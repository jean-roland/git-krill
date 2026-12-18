// krill driven as a person would for a clip: a pointer drawn in the page that glides, clicks and types, a scene recorded once a first run warmed it up.
// Needs what the e2e tests need, its display one ffmpeg can grab (Xvfb), and ffmpeg.
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { launch, themed } from "./driver.mjs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// where the pointer waits, over nothing that answers a hover
export const REST = { x: 1390, y: 640 };
export let k;
let at = { x: 0, y: 0 };

const pointer = (actions) => k.cmd("POST", "actions", { actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions }] });

/** The pointer to `x`, `y` in `ms`, slow at both ends. */
export async function glide(x, y, ms = Math.min(900, 250 + Math.hypot(x - at.x, y - at.y) * 0.6)) {
  const steps = Math.max(1, Math.round(ms / 25)), from = at;
  const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - (2 - 2 * t) ** 2 / 2);
  at = { x, y };
  await pointer(Array.from({ length: steps }, (_, i) => ({ type: "pointerMove", origin: "viewport", duration: Math.round(ms / steps), x: Math.round(from.x + (x - from.x) * ease((i + 1) / steps)), y: Math.round(from.y + (y - from.y) * ease((i + 1) / steps)) })));
}

/** The pointer to the middle of the first element `css` finds whose text includes `text`. */
export async function to(css, text = "") {
  const r = await k.until(
    (css, text) => {
      const e = [...document.querySelectorAll(css)].find((e) => e.textContent.includes(text) && e.getClientRects().length);
      if (!e) return null;
      e.scrollIntoView({ block: "nearest" });
      const b = e.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
    },
    css,
    text,
  );
  await glide(r.x, r.y);
  await sleep(150);
}

export async function click(css, text) {
  await to(css, text);
  await pointer([{ type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }]);
}

export async function dblclick(css, text) {
  await to(css, text);
  await pointer([{ type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }]);
}

export async function shiftClick(css, text) {
  await to(css, text);
  const key = (type) => ({ type, value: "" });
  await k.cmd("POST", "actions", {
    actions: [
      { type: "key", id: "keyboard", actions: [key("keyDown"), { type: "pause" }, { type: "pause" }, key("keyUp")] },
      { type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: [{ type: "pause" }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }, { type: "pause" }] },
    ],
  });
}

// WebDriver's right button also sends a click, which closes menus: the event comes from the page
export async function menu(css, text) {
  await to(css, text);
  await k.js((x, y) => document.elementFromPoint(x, y).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y })), at.x, at.y);
}

export const type = (text) => k.cmd("POST", "actions", { actions: [{ type: "key", id: "keyboard", actions: [...text].flatMap((value) => [{ type: "keyDown", value }, { type: "keyUp", value }, { type: "pause", duration: 55 }]) }] });

/** krill on `repo`, on the display ffmpeg records. */
export async function start(repo) {
  k = await launch(repo, { DISPLAY: process.env.DISPLAY });
  await themed(k);
  return k;
}

/** The pointer drawn in the page, as WebDriver moves none on the screen; tooltips off, as they would show where the screen's own pointer sits. */
export async function drawPointer() {
  await k.js(() => {
    const p = document.createElement("div");
    p.innerHTML = '<svg width="22" height="22"><path d="M2 2v16l4.5-4.2 3 6.6 2.8-1.2-3-6.5H16z" fill="#fff" stroke="#000" stroke-width="1.2" stroke-linejoin="round"/></svg>';
    p.style.cssText = "position: fixed; left: -2px; top: -2px; z-index: 2147483647; pointer-events: none; line-height: 0";
    document.body.append(p);
    addEventListener("pointermove", (e) => (p.style.transform = `translate(${e.clientX}px, ${e.clientY}px)`), true);
    const untitle = () => document.querySelectorAll("[title]").forEach((el) => el.removeAttribute("title"));
    untitle();
    new MutationObserver(untitle).observe(document.body, { attributes: true, attributeFilter: ["title"], childList: true, subtree: true });
  });
}

/** `warm` run off the record, by default `scene`, the recorded run starting warm where it ended, then `scene` recorded: the raw recording's path. */
export async function record(name, scene, warm = scene) {
  await warm();
  // the warm run's toasts gone, as they go on their own within 10 s
  for (let i = 0; i < 30 && (await k.js(() => !!document.querySelector("#toasts .toast"))); i++) await sleep(500);
  const raw = join(tmpdir(), `krill-${name}.mkv`);
  const { x, y, width, height } = await k.cmd("GET", "window/rect");
  const rec = spawn("ffmpeg", ["-y", "-v", "error", "-f", "x11grab", "-draw_mouse", "0", "-framerate", "30", "-video_size", `${width}x${height}`, "-i", `${process.env.DISPLAY}+${x},${y}`, "-c:v", "libx264rgb", "-crf", "0", "-preset", "ultrafast", raw], { stdio: ["pipe", "inherit", "inherit"] });
  await sleep(1000);
  await scene();
  await sleep(500);
  rec.stdin.end("q");
  await new Promise((r) => rec.on("exit", r));
  return raw;
}

/** The frame of recording `raw` at `seek` seconds into it (negative: from its end) as a PNG. */
export const frame = (raw, seek) => PNG.sync.read(execFileSync("ffmpeg", ["-v", "error", ...(seek < 0 ? ["-sseof", String(seek)] : ["-ss", String(seek)]), "-i", raw, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"]));

/** Recording `raw` encoded by ffmpeg `args`, the last one the file written. */
export const encode = (raw, ...args) => (execFileSync("ffmpeg", ["-y", "-v", "error", "-i", raw, ...args]), console.log(args.at(-1).split("/").pop()));
