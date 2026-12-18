// The README's demo, docs/screenshots/demo.{gif,mp4,jpg}, recorded from the demo repositories: node e2e/demo.mjs
// Needs what the e2e tests need, its display one ffmpeg can grab (Xvfb), and ffmpeg.
import pixelmatch from "pixelmatch";
import { demo, groupWorkspace, suffix } from "./driver.mjs";
import { REST, click, drawPointer, encode, frame, glide, k, menu, record, shiftClick, sleep, start, to, type } from "./record.mjs";

const out = new URL("../docs/screenshots/", import.meta.url).pathname;

// stage a hunk and a picture, commit, squash three commits, then undo it all: the last frame is the first
async function scene() {
  // the views the last run left, back as a fresh profile has them
  await k.js(() => (localStorage.setItem("diff-mode", "hunk"), localStorage.setItem("svg-view", "text")));
  await sleep(800);
  await click('#unstaged .file[data-path="src/tide.rs"]');
  await k.until(() => document.querySelector("#diff-editor .hunk-bar button.hunk-stage"));
  await sleep(700);
  await click("#diff-editor .hunk-bar button.hunk-stage");
  await k.until(() => document.querySelector('#staged .file[data-path="src/tide.rs"]'));
  await sleep(500);
  // the logo's text, side by side, then its two pictures
  await click('#unstaged .file[data-path="docs/logo.svg"]');
  await k.until(() => !document.getElementById("svg-view").hidden);
  await sleep(700);
  await click('[data-mode="split"]');
  await sleep(900);
  await click('[data-svg="image"]');
  await k.until(() => [...document.querySelectorAll("#diff-binary img")].filter((i) => i.complete && i.naturalWidth).length === 2);
  await sleep(1600);
  // its row's button shows on a hover
  await to('#unstaged .file[data-path="docs/logo.svg"]');
  await click('#unstaged .file[data-path="docs/logo.svg"] button', "Stage");
  await k.until(() => document.querySelector('#staged .file[data-path="docs/logo.svg"]'));
  await sleep(300);
  await click("#summary");
  await type("feat(tide): add Saint-Malo, a logo at night");
  await sleep(300);
  await click("#commit-btn");
  await k.until(() => document.querySelector("#graph .row.row-head")?.textContent.includes("Saint-Malo"));
  // the commit closes the diff
  await k.until(() => document.getElementById("diff").hidden);
  await sleep(1000);
  // the new commit and the two before it squashed into the one under them
  await menu("#graph .row", "chore: release 0.2.0");
  await sleep(500);
  await click("#menu button", "Interactive rebase");
  await k.until(() => !document.getElementById("rebase").hidden);
  await sleep(800);
  await shiftClick("#rebase-rows .rb-row", "move to the 2024 edition");
  await sleep(400);
  await menu("#rebase-rows .rb-row", "move to the 2024 edition");
  await sleep(400);
  await click("#menu button", "Squash 3 commits");
  await sleep(900);
  await click("#rebase-start");
  await k.until(() => document.getElementById("rebase").hidden && document.querySelector("#graph .row.row-head")?.textContent.includes("one file per region"));
  await sleep(1200);
  // all of it undone
  await click("#undo");
  await k.until(() => document.querySelector("#graph .row.row-head")?.textContent.includes("Saint-Malo"));
  await sleep(700);
  await click("#undo");
  await k.until(() => document.querySelector('#staged .file[data-path="docs/logo.svg"]'));
  await sleep(600);
  await click("#unstage-all");
  await k.until(() => !document.querySelector("#staged .file"));
  await sleep(300);
  await glide(REST.x, REST.y);
  await k.settle();
}

await start(`${demo("workspace")}/tidepool`);
let raw;
try {
  await groupWorkspace(k);
  await drawPointer();
  raw = await record("demo", scene);
} finally {
  await k.quit();
}
const [first, last] = [frame(raw, 0.5), frame(raw, -0.1)];
console.log(`first and last frames: ${pixelmatch(first.data, last.data, null, first.width, first.height, { threshold: 0.1 })} pixels differ`);
// the README's GIF in the dark theme only: GitHub shows it on either background
if (!suffix) encode(raw, "-vf", "fps=12,scale=1000:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5", `${out}demo.gif`);
encode(raw, "-c:v", "libx264", "-crf", "26", "-pix_fmt", "yuv420p", "-movflags", "+faststart", `${out}demo${suffix}.mp4`);
encode(raw, "-ss", "0.5", "-frames:v", "1", "-q:v", "3", `${out}demo${suffix}.jpg`);
