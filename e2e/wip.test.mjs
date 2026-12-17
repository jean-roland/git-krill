import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { demo, launch, repo } from "./driver.mjs";

let k, repository;
before(async () => (k = await launch((repository = `${demo()}/tidepool`))));
after(() => k?.quit());

const listed = (list) => k.js((list) => [...document.querySelectorAll(`#${list} .file`)].map((f) => f.dataset.path), list);

test("a commit picked after the WIP shows its own details at once, never the commit picked before", async () => {
  await k.click("#graph .row", "fix(tide): round heights to the centimetre");
  await k.until(() => document.getElementById("commit-summary")?.textContent.includes("round heights"));
  await k.click("#graph .row", "// WIP");
  await k.until(() => document.getElementById("commit").hidden);
  // each time the commit panel shows, its summary then
  await k.js(() => {
    window.shown = [];
    window.panelWatch = new MutationObserver(() => document.getElementById("commit").hidden || window.shown.push(document.getElementById("commit-summary").textContent));
    window.panelWatch.observe(document.getElementById("commit"), { attributes: true, attributeFilter: ["hidden"] });
  });
  await k.click("#graph .row", "docs: --json in the README");
  await k.until(() => !document.getElementById("commit").hidden);
  await k.settle();
  assert.deepEqual(await k.js(() => (window.panelWatch.disconnect(), window.shown)), ["docs: --json in the README"]);
  await k.click("#graph .row", "// WIP");
  await k.until(() => document.getElementById("commit").hidden);
});

test("a change opens in Hunk view, then Split", async () => {
  await k.click("#unstaged .file", "src/tide.rs");
  await k.until(() => document.querySelector("#diff-editor .hunk-bar button.hunk-stage"));
  assert.equal(await k.js(() => document.querySelector("[data-mode].on").dataset.mode), "hunk");
  // the sidebar folded to its icons, for the diff's width
  await k.until(() => document.querySelector("main").classList.contains("rail"));
  await k.shot("diff-hunk");
  await k.click('[data-mode="split"]');
  await k.until(() => !document.querySelector("#diff-editor .hunk-bar"));
  await k.shot("diff-split");
  // the File view picked: the next change opens in it too, the Diff view's buttons greyed, saying so
  await k.click('[data-dview="file"]');
  await k.click("#unstaged .file", "docs/logo.svg");
  await k.until(() => !document.getElementById("diff-file").hidden && document.querySelector('[data-dview="file"]').classList.contains("on"));
  assert.equal(await k.js(() => document.getElementById("next-change").title), "Next change (N) (Diff mode only)");
  // the native tip alone: a data-tip would pop a second one at once
  assert.equal(await k.js(() => document.querySelectorAll("#prev-change[data-tip], #next-change[data-tip], [data-mode][data-tip]").length), 0);
  await k.click('[data-dview="diff"]');
  // a new file shows alone first, its Diff view still there to pick its lines
  await k.click("#unstaged .file", "src/units.rs");
  await k.until(() => !document.getElementById("diff-file").hidden && !document.querySelector('[data-dview="diff"]').classList.contains("off"));
  // an unchanged file has nothing to compare: it shows alone, Diff greyed
  await k.click(".all-files");
  await k.click("#unstaged .file", "Cargo.toml");
  await k.until(() => !document.getElementById("diff-file").hidden && document.querySelector('[data-dview="diff"]').classList.contains("off"));
  assert.ok(await k.js(() => document.getElementById("diff-editor").hidden && document.querySelector('[data-dview="file"]').classList.contains("on")));
  await k.click(".all-files");
  await k.click("#unstaged .file", "src/tide.rs");
  await k.click('[data-mode="hunk"]');
});

test("Stage hunk moves the change to the staged list, then a commit takes it and closes the diff", async () => {
  await k.click("#diff-editor .hunk-bar button.hunk-stage");
  await k.until(() => document.querySelector('#staged .file[data-path="src/tide.rs"]'));
  // its other hunk stays unstaged
  assert.deepEqual(await listed("unstaged"), ["docs/logo.svg", "src/tide.rs", "src/units.rs"]);
  await k.type("#summary", "test: a commit from the e2e run");
  await k.click("#commit-btn");
  await k.until(() => [...document.querySelectorAll("#graph .row")].some((r) => r.textContent.includes("a commit from the e2e run")));
  assert.deepEqual(await listed("staged"), []);
  await k.until(() => document.getElementById("diff").hidden);
});

test("Stash puts the rest away, Pop brings it back", async () => {
  // the sidebar's count
  const stashes = () => k.js(() => +[...document.querySelectorAll("#sidebar summary")].find((s) => s.textContent.includes("Stashes")).querySelector(".n").textContent);
  const before = await stashes();
  await k.click("#stash");
  await k.until((n) => +[...document.querySelectorAll("#sidebar summary")].find((s) => s.textContent.includes("Stashes")).querySelector(".n").textContent > n, before);
  await k.click('[data-op="stash-pop"]');
  await k.until(() => document.querySelector('#unstaged .file[data-path="src/units.rs"]')?.getClientRects().length);
  assert.equal(await stashes(), before);
});

test("WIP files picked together keep a diff open, the last clicked one's; Shift+Down/Up grow and shrink the pick", async () => {
  for (const n of [1, 2, 3]) writeFileSync(join(repository, `z${n}.txt`), `${n}\n`);
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.click("#graph .row", "// WIP");
  await k.until(() => document.querySelector('#unstaged .file[data-path="z3.txt"]'));
  const picked = () => k.js(() => [...document.querySelectorAll("#unstaged .file.sel")].map((f) => f.dataset.path));
  const shows = (path) => k.until((path) => !document.getElementById("diff").hidden && document.getElementById("diff-path").textContent.startsWith(path), path);
  const ctrlClick = (path) => k.js((path) => document.querySelector(`#unstaged .file[data-path="${path}"]`).dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true })), path);
  await k.click('#unstaged .file[data-path="z1.txt"]');
  await shows("z1.txt");
  await ctrlClick("z3.txt");
  await shows("z3.txt");
  assert.deepEqual(await picked(), ["z1.txt", "z3.txt"]);
  assert.equal(await k.js(() => document.getElementById("stage-all").textContent), "Stage 2 files");
  // the open file out of the pick: the one left shows
  await ctrlClick("z3.txt");
  await shows("z1.txt");
  // Shift+Down grows the pick from it, Shift+Up shrinks it, the file reached shown
  await k.keys("\uE008", "\uE015");
  await shows("z2.txt");
  await k.keys("\uE008", "\uE015");
  await shows("z3.txt");
  assert.deepEqual(await picked(), ["z1.txt", "z2.txt", "z3.txt"]);
  await k.keys("\uE008", "\uE013");
  await shows("z2.txt");
  assert.deepEqual(await picked(), ["z1.txt", "z2.txt"]);
  // the open file staged: the rest of the pick stays, the diff on the one before it
  await k.keys("\uE008", "\uE015");
  await shows("z3.txt");
  await k.js(() => [...document.querySelectorAll('#unstaged .file[data-path="z3.txt"] button')].find((b) => b.textContent === "Stage").click());
  await k.until(() => document.querySelector('#staged .file[data-path="z3.txt"]'));
  await shows("z2.txt");
  assert.deepEqual(await picked(), ["z1.txt", "z2.txt"]);
  // a click in the pick brings it down to that file, its diff still open
  await k.click('#unstaged .file[data-path="z2.txt"]');
  await k.until(() => document.querySelectorAll("#unstaged .file.sel").length === 1);
  await shows("z2.txt");
  // edits kept on a refused drop: the pick goes back to the file still open, the head's buttons with it
  await ctrlClick("z1.txt");
  await shows("z1.txt");
  await k.click("#diff-file .view-lines");
  await k.keys("x");
  await k.until(() => !document.getElementById("diff-save").disabled);
  await k.click('#unstaged .file[data-path="z2.txt"]');
  await k.click("#dialog .dlg-actions button", "Cancel");
  await k.until(() => document.getElementById("dialog").hidden);
  assert.deepEqual(await picked(), ["z1.txt"]);
  assert.equal(await k.js(() => document.getElementById("stage-all").textContent), "Stage all changes");
  await k.click('#unstaged .file[data-path="z2.txt"]');
  await k.click("#dialog .dlg-actions button", "Drop edits");
  await shows("z2.txt");
  // saved instead: the edit on disk, the other file shown
  const z2 = readFileSync(join(repository, "z2.txt"), "utf8");
  await k.click("#diff-file .view-lines");
  await k.keys("y");
  await k.until(() => !document.getElementById("diff-save").disabled);
  // a file come meanwhile: listed by the refresh after the save
  writeFileSync(join(repository, "z4.txt"), "4\n");
  await k.click('#unstaged .file[data-path="z1.txt"]');
  await k.click("#dialog .dlg-actions button", "Save");
  await shows("z1.txt");
  assert.notEqual(readFileSync(join(repository, "z2.txt"), "utf8"), z2);
  await k.until(() => document.querySelector('#unstaged .file[data-path="z4.txt"]'));
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("diff").hidden);
  execFileSync("git", ["reset", "-q", "--", "z3.txt"], { cwd: repository });
  for (const n of [1, 2, 3, 4]) rmSync(join(repository, `z${n}.txt`));
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.until(() => !document.querySelector('#unstaged .file[data-path="z1.txt"]'));
});

test("a staged file's diff says it shows the staged version; changed in the working tree since, its bar links to those changes", async () => {
  const file = join(repository, "zs.txt"), git = (...args) => execFileSync("git", args, { cwd: repository });
  const refresh = () => k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  writeFileSync(file, "one\n");
  git("add", "zs.txt");
  try {
    await refresh();
    await k.click('#staged .file[data-path="zs.txt"]');
    await k.until(() => !document.getElementById("diff").hidden && document.getElementById("diff-path").textContent === "zs.txt  ·  staged");
    assert.ok(await k.js(() => document.getElementById("diff-also").hidden));
    // changed outside; F5 pressed in the diff, read-only, refreshes all the same
    writeFileSync(file, "one\ntwo\n");
    await k.click("#diff .view-lines");
    assert.ok(await k.js(() => !!document.activeElement?.closest("#diff")));
    await k.keys("\uE035");
    await k.click("#diff-also", "Show unstaged changes");
    await k.until(() => document.getElementById("diff-path").textContent === "zs.txt  ·  unstaged" && document.querySelector('#unstaged .file.sel[data-path="zs.txt"]') && document.getElementById("diff-also").hidden);
  } finally {
    git("rm", "-q", "-f", "--cached", "zs.txt");
    rmSync(file);
    await refresh();
    await k.until(() => !document.querySelector('.file[data-path="zs.txt"]'));
    await k.keys("\uE00C");
  }
});

// last: it opens its own repository
test("each WIP list's head counts its lines added and deleted, an untracked file's lines as added", async () => {
  const dir = repo(({ git, commit, write }) => {
    write("a.txt", "1\n2\n3\n");
    git("add", ".");
    commit("a");
  });
  await k.quit();
  k = await launch(dir);
  const lines = (list) => k.js((list) => document.getElementById(`${list}-lines`).textContent, list);
  const refresh = () => k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  assert.equal(await lines("unstaged"), "");
  // one line changed, one added; a new file of two lines, untracked
  writeFileSync(join(dir, "a.txt"), "1\nTWO\n3\n4\n");
  writeFileSync(join(dir, "new.txt"), "x\ny\n");
  await refresh();
  await k.click("#graph .row.wip");
  await k.until(() => document.getElementById("unstaged-lines").textContent === "+4 −1");
  execFileSync("git", ["add", "a.txt"], { cwd: dir });
  await refresh();
  await k.until(() => document.getElementById("staged-lines").textContent === "+2 −1" && document.getElementById("unstaged-lines").textContent === "+2 −0");
});
