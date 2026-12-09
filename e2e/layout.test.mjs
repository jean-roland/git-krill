import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launch, repo } from "./driver.mjs";

// lines of growing lengths: Split wraps more of them than Inline
const lines = (n, at) => Array.from({ length: n }, (_, i) => (at.includes(i + 1) ? `line ${i + 1} changed` : `line ${i + 1} ${"word ".repeat(i % 50)}`)).join("\n") + "\n";

let k;
before(async () => {
  const dir = repo(({ git, commit, write }) => {
    write("long.txt", lines(400, []));
    git("add", ".");
    commit("Add a long file");
    write("long.txt", lines(400, [100, 300]));
    // a Tags section taller than the sidebar
    for (let i = 0; i < 60; i++) git("tag", `t${i}`);
  });
  k = await launch(dir);
});
after(() => k?.quit());

// where the text of line 300 is on screen, in px from the window's top; null out of view
// Monaco draws spaces as no-break ones
const line300 = () => [...document.querySelectorAll("#diff .view-line")].find((l) => l.textContent.replace(/\s+/g, " ").trim() === "line 300 changed")?.getBoundingClientRect().top ?? null;
const mode = () => k.js(() => document.querySelector("[data-mode].on")?.dataset.mode);
// each frame until 20 after the switch to `layout`, those under a still copy aside: line 300's farthest distance from `was`, out of view as 1e6
const watch = (was, layout) =>
  k.js(`(was, layout) => {
    const line300 = ${line300};
    window.off = 0;
    window.watched = false;
    let after = 20;
    const look = () => {
      const at = line300();
      if (!document.querySelector("#diff .still")) window.off = Math.max(window.off, at === null ? 1e6 : Math.abs(at - was));
      if (document.querySelector("[data-mode].on")?.dataset.mode === layout) after--;
      if (after) requestAnimationFrame(look);
      else window.watched = true;
    };
    requestAnimationFrame(look);
  }`, was, layout);

test("a hunk's Inline button and Alt+H, Alt+I, Alt+S switch the layout, the line being read kept where it is on screen in every frame", async () => {
  await k.click('#unstaged .file[data-path="long.txt"]');
  await k.click("#wrap");
  await k.click('[data-mode="hunk"]');
  await k.until(() => document.querySelectorAll("#diff .hunk-bar").length === 2);
  const was = await k.until(line300);
  // the whole file above it in Inline: without the anchor, line 300 would be far below the view
  const near = async (layout) => {
    await k.until(() => window.watched);
    const off = await k.js(() => window.off);
    assert.ok(off <= 2, `line 300 off by ${off} px in a frame of ${layout}`);
    // frames under a still copy are skipped: one left over would hide every frame
    assert.ok(!(await k.js(() => document.querySelector("#diff .still"))), `a still copy left in ${layout}`);
  };
  await watch(was, "inline");
  await k.js(() => [...document.querySelectorAll("#diff .hunk-bar")].find((b) => b.textContent.includes("+300,")).querySelector(".hunk-inline").click());
  await near("inline");
  for (const [letter, layout] of [["h", "hunk"], ["s", "split"], ["i", "inline"]]) {
    await watch(was, layout);
    await k.keys("", letter);
    await near(layout);
  }
  assert.equal(await mode(), "inline");
  // the reader's own scroll ends the hold: unwrapping the lines above keeps Monaco's top line, line 300 only goes up
  await k.js(() => document.querySelector("#diff-editor .editor.modified .monaco-scrollable-element").dispatchEvent(new WheelEvent("wheel", { deltaY: 300, bubbles: true, cancelable: true })));
  await k.settle();
  const wheeled = await k.js(line300);
  await k.click("#wrap");
  await k.settle();
  const at = await k.js(line300);
  assert.ok(wheeled < was - 2 && (at === null || at <= wheeled + 2), `line 300 at ${at}, ${wheeled} after the wheel, ${was} before`);
  // so does a press Monaco cancels, as on its scrollbar's track: no mousedown follows it
  await k.keys("\uE00A", "s");
  await k.settle();
  const slider = () => k.js(() => parseFloat(document.querySelector("#diff-editor .editor.modified .scrollbar.vertical .slider").style.top));
  const held = await slider();
  const track = await k.js(() => {
    const r = document.querySelector("#diff-editor .editor.modified .scrollbar.vertical").getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 4) };
  });
  await k.cmd("POST", "actions", { actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: [{ type: "pointerMove", origin: "viewport", ...track }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }] }] });
  await k.settle();
  const top = await slider();
  assert.ok(top < held - 20, `slider at ${top} px after a click on the track's top, ${held} before`);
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

test("a section folded at the sidebar's bottom keeps its header under the pointer, the blank space under it gone once scrolled back up; its scrollbar widens it, not its rows", async () => {
  // the diff open: the sidebar is a rail
  await k.keys("\uE00C");
  await k.until(() => !document.querySelector("main.rail"));
  const top = () => k.js(() => document.querySelector('#sidebar [data-key="tags"] > summary').getBoundingClientRect().top);
  // the widths of the rows, the sidebar, and the grip's place
  const widths = () => k.js(() => [document.querySelector('#sidebar [data-key="tags"] > summary').offsetWidth, document.getElementById("sidebar").offsetWidth, document.getElementById("sidebar-grip").getBoundingClientRect().left]);
  const [row, side, grip] = await widths();
  await k.click('#sidebar [data-key="tags"] > summary');
  await k.until(() => document.querySelectorAll('#sidebar [data-key="tags"] .item').length === 60);
  // its scrollbar widens the sidebar, not its rows: the grip follows
  assert.deepEqual(await widths(), [row, side + 14, grip + 14]);
  // its header at the sidebar's top: folded, the rest fits the sidebar
  await k.js(() => (document.getElementById("sidebar").scrollTop += document.querySelector('#sidebar [data-key="tags"] > summary').getBoundingClientRect().top - document.getElementById("sidebar").getBoundingClientRect().top));
  const was = await top();
  assert.ok(await k.js(() => document.getElementById("sidebar").scrollTop > 50));

  await k.click('#sidebar [data-key="tags"] > summary');
  assert.equal(await k.js(() => document.querySelector('#sidebar [data-key="tags"]').open), false);
  assert.equal(await top(), was);
  await k.js(() => (document.getElementById("sidebar").scrollTop = 0));
  await k.until(() => document.getElementById("sidebar").scrollHeight === document.getElementById("sidebar").clientHeight);
  assert.deepEqual(await widths(), [row, side, grip]);
});
