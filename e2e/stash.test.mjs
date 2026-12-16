import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { launch, repo } from "./driver.mjs";

let k, dir;
before(async () => {
  dir = repo(({ git, commit, write }) => {
    write("tide.txt", "high\n");
    git("add", ".");
    commit("Add the tide");
    write("tide.txt", "low\n");
    write("moon.txt", "full\n");
  });
  k = await launch(dir);
});
after(() => k?.quit());

const stashes = () => k.js(() => +document.querySelector('#sidebar [data-key="stashes"] .n')?.textContent || 0);
const onWip = () => k.js(() => !!document.querySelector("#graph .row.sel")?.textContent.includes("// WIP"));

test("stashing everything stays on the work in progress, WIP row clicked or not", async () => {
  assert.ok(await onWip());
  await k.click("#stash");
  await k.until(() => +document.querySelector('#sidebar [data-key="stashes"] .n')?.textContent === 1);
  await k.settle();
  assert.ok(await onWip());
});

test("a single file stashes from its own menu", async () => {
  writeFileSync(join(dir, "tide.txt"), "ebb\n");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.menu("#unstaged .file", "tide.txt");
  await k.click("#menu button", "Stash file");
  await k.until(() => +document.querySelector('#sidebar [data-key="stashes"] .n')?.textContent === 2 && !document.querySelector('#unstaged .file[data-path="tide.txt"]'));
  assert.equal(await stashes(), 2);
});

test("a Stash mode picked from the caret stashes nothing; asking a message first, the next Stash asks, unless there is nothing to stash; the button's right-click sets it back", async () => {
  writeFileSync(join(dir, "tide.txt"), "flood\n");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.until(() => document.querySelector('#unstaged .file[data-path="tide.txt"]'));
  await k.click("#stash-mode");
  await k.click("#menu button", "Stash (ask for a message first)");
  await k.settle();
  assert.equal(await k.js(() => document.getElementById("dialog").hidden), true);
  await k.click("#stash");
  await k.type("#dialog input", "flood aside");
  await k.click("#dialog button.primary");
  await k.until(() => !document.querySelector('#unstaged .file[data-path="tide.txt"]'));
  assert.match(execFileSync("git", ["stash", "list"], { cwd: dir }).toString().split("\n")[0], /: flood aside$/);
  // nothing left to stash: said, not asked
  await k.click("#stash");
  await k.until(() => [...document.querySelectorAll("#toasts .toast b")].some((b) => b.textContent === "Nothing to stash"));
  assert.equal(await k.js(() => document.getElementById("dialog").hidden), true);
  // a change made since the last refresh, unseen yet: read again before deciding
  writeFileSync(join(dir, "tide.txt"), "neap\n");
  await k.click("#stash");
  await k.until(() => !document.getElementById("dialog").hidden);
  await k.keys("\uE00C");
  await k.menu("#stash");
  await k.click("#menu button", "Stash (right away)");
  await k.until(() => document.getElementById("stash").title === "Stash all changes (right away)");
  assert.equal(await k.js(() => document.getElementById("dialog").hidden), true);
});

test("Stash and the toolbar's carets wait while an op runs", async () => {
  await k.js(() => document.body.classList.add("busy"));
  try {
    assert.deepEqual(await k.js(() => ["stash", "stash-mode", "pull-mode"].map((id) => getComputedStyle(document.getElementById(id)).pointerEvents)), ["none", "none", "none"]);
  } finally {
    await k.js(() => document.body.classList.remove("busy"));
  }
});
