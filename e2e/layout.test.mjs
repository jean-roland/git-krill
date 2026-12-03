import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launch, repo } from "./driver.mjs";

const lines = (n, at) => Array.from({ length: n }, (_, i) => (at.includes(i + 1) ? `line ${i + 1} changed` : `line ${i + 1}`)).join("\n") + "\n";

let k;
before(async () => {
  const dir = repo(({ git, commit, write }) => {
    write("long.txt", lines(400, []));
    git("add", ".");
    commit("Add a long file");
    write("long.txt", lines(400, [100, 300]));
  });
  k = await launch(dir);
});
after(() => k?.quit());

// where the text of line 300 is on screen, in px from the window's top; null out of view
// Monaco draws spaces as no-break ones
const line300 = () => [...document.querySelectorAll("#diff .view-line")].find((l) => l.textContent.replace(/\s+/g, " ").trim() === "line 300 changed")?.getBoundingClientRect().top ?? null;
const mode = () => k.js(() => document.querySelector("[data-mode].on")?.dataset.mode);

test("a hunk's Inline button and Alt+H, Alt+I, Alt+S switch the layout, the line being read kept where it is on screen", async () => {
  await k.click('#unstaged .file[data-path="long.txt"]');
  await k.click('[data-mode="hunk"]');
  await k.until(() => document.querySelectorAll("#diff .hunk-bar").length === 2);
  const was = await k.until(line300);
  await k.js(() => [...document.querySelectorAll("#diff .hunk-bar")].find((b) => b.textContent.includes("+300,")).querySelector(".hunk-inline").click());
  await k.until(() => document.querySelector('[data-mode="inline"]').classList.contains("on"));
  await k.settle();
  // the whole file above it now: without the anchor, line 300 would be far below the view
  const near = async () => {
    const at = await k.js(line300);
    assert.ok(at !== null && Math.abs(at - was) <= 2, `line 300 at ${at}, was ${was}`);
  };
  await near();
  for (const [letter, layout] of [["h", "hunk"], ["s", "split"], ["i", "inline"]]) {
    await k.keys("", letter);
    await k.until((layout) => document.querySelector("[data-mode].on")?.dataset.mode === layout, layout);
    await k.settle();
    await near();
  }
  assert.equal(await mode(), "inline");
});

test("Alt+F switches a diff to its File view and back", async () => {
  const view = () => k.js(() => document.querySelector("[data-dview].on")?.dataset.dview);
  // still open from the test before
  await k.until(() => !document.getElementById("diff").hidden && document.querySelector('[data-dview="diff"]').classList.contains("on"));
  for (const to of ["file", "diff"]) {
    await k.keys("\uE00A", "f");
    await k.until((to) => document.querySelector("[data-dview].on")?.dataset.dview === to, to);
  }
  assert.equal(await view(), "diff");
});

test("Alt+F to the File view and back, in Hunk, draws no frame of a blank view", async () => {
  await k.keys("", "h");
  await k.until(() => document.querySelector('[data-mode="hunk"]').classList.contains("on") && document.querySelectorAll("#diff .hunk-bar").length === 2);
  await k.settle();
  // each frame: the view shown, nothing laid over it, hardly a line of it drawn
  await k.js(() => {
    window.blank = 0;
    const look = () => {
      const ed = document.getElementById("diff-editor"), pane = ed.hidden ? document.getElementById("diff-file") : ed, box = pane.getBoundingClientRect();
      const drawn = [...pane.querySelectorAll(".view-line")].filter((l) => {
        const r = l.getBoundingClientRect();
        return r.bottom > box.top && r.top < box.bottom && l.textContent.trim();
      }).length;
      if (!document.querySelector("#diff .still") && drawn < 10) window.blank++;
      if (performance.now() < window.lookUntil) requestAnimationFrame(look);
    };
    window.lookUntil = performance.now() + 3000;
    requestAnimationFrame(look);
  });
  for (const to of ["file", "diff"]) {
    await k.keys("", "f");
    await k.until((to) => document.querySelector("[data-dview].on")?.dataset.dview === to, to);
    await new Promise((r) => setTimeout(r, 600));
  }
  assert.equal(await k.js(() => window.blank), 0);
  await k.keys("", "i");
  await k.until(() => document.querySelector('[data-mode="inline"]').classList.contains("on"));
});

test("Option+S as macOS sends it, ß by the S key's place: typed in a field, Split outside one", async () => {
  // false when the shortcut took it
  const option = (field) => k.js((field) => (field ? document.getElementById("summary") : document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "ß", code: "KeyS", altKey: true, bubbles: true, cancelable: true })), field);
  assert.equal(await option(true), true);
  assert.equal(await mode(), "inline");
  assert.equal(await option(false), false);
  await k.until(() => document.querySelector("[data-mode].on")?.dataset.mode === "split");
});
