import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { demo, launch, repo } from "./driver.mjs";

let k;
before(async () => (k = await launch(`${demo()}/tidepool`)));
after(() => k?.quit());

test("an interactive rebase squashes a commit, the changes kept aside and back", async () => {
  await k.menu("#graph .row", "chore: release 0.2.0");
  await k.click("#menu button", "Interactive rebase");
  await k.until(() => !document.getElementById("rebase").hidden && document.querySelectorAll("#rebase-rows .rb-row, #rebase-rows > *").length);
  await k.keys("s");
  await k.shot("rebase");
  await k.click("#rebase-start");
  await k.until(() => document.getElementById("rebase").hidden);
  await k.until(() => document.querySelector("#graph .row.row-head")?.textContent.includes("chore: move to the 2024 edition"));
  // the uncommitted changes went into a stash for the rebase and came back
  await k.until(() => [...document.querySelectorAll("#graph .row.wip")].some((r) => /\d/.test(r.textContent)));
});

test("an older commit of the branch is reworded in place, the commits after it replayed as they were", async () => {
  const dir = repo(({ git, commit, write }) => {
    for (const n of ["zero", "one", "two", "three"]) {
      // an empty one: git refuses to amend it unless told
      if (n === "one") {
        git("commit", "-q", "--allow-empty", "-m", n);
        continue;
      }
      write(`${n}.md`, `${n}\n`);
      git("add", ".");
      commit(n);
    }
    // a commit of another branch, off this one's first commit
    git("checkout", "-qb", "side", "HEAD~3");
    write("side.md", "side\n");
    git("add", ".");
    commit("side");
    git("checkout", "-q", "main");
  });
  await k.quit();
  k = await launch(dir);
  await k.click("#graph .row", "side");
  await k.until(() => document.getElementById("commit-summary")?.textContent === "side");
  assert.equal(await k.js(() => document.querySelector("#commit-msg .edit")), null);
  await k.click("#graph .row", "one");
  await k.until(() => document.getElementById("commit-summary")?.textContent === "one");
  assert.equal(await k.js(() => document.querySelector("#commit-msg .edit").title), "Reword (double-click). This also rewrites the 2 commits after it.");
  // shown on hover only
  await k.js(() => document.querySelector("#commit-msg .edit").click());
  await k.js(() => (document.querySelector("#commit-msg input.msg-in").value = "TIDE-42 one"));
  await k.click("#commit-msg .edit-btns button", "Update message");
  await k.until(() => [...document.querySelectorAll("#graph .row")].some((r) => r.textContent.includes("TIDE-42 one")));
  const git = (...args) => execFileSync("git", args, { cwd: dir }).toString();
  assert.deepEqual(git("log", "--format=%s").trim().split("\n"), ["three", "two", "TIDE-42 one", "zero"]);
  // the commits after it keep their changes
  assert.equal(git("show", "--format=", "--name-only", "HEAD~1").trim(), "two.md");
});

test("a commit ahead on the branch's own line is fast-forwarded to, not rebased onto, the changes kept", async () => {
  const dir = repo(({ git, commit, write }) => {
    for (const [n, text] of [["one", "a\nb\nc\nd\ne\n"], ["two", "A\nb\nc\nd\ne\n"], ["three", "A\nB\nc\nd\ne\n"]]) {
      write("notes.md", text);
      git("add", ".");
      commit(n);
    }
    git("checkout", "-qb", "work", "HEAD~2");
    // the fast-forward changes this file too: git alone refuses to move over the edit
    write("notes.md", "a\nb\nc\nd\nE\n");
  });
  // one app at a time: the demo one gives way
  await k.quit();
  k = await launch(dir);
  const items = () => k.js(() => [...document.querySelectorAll("#menu button")].map((b) => b.textContent));
  // main's label, ahead too
  await k.menu('#sidebar [data-key="local"] .item', "main");
  const onMain = await items();
  assert.ok(onMain.includes("Fast-forward work to main") && !onMain.some((t) => t.startsWith("Merge into") || t.includes("onto this branch")), onMain.join(", "));
  await k.keys("\uE00C");
  await k.menu("#graph .row", "two");
  const onTwo = await items();
  assert.ok(onTwo.includes("Fast-forward work to this commit") && !onTwo.some((t) => t.includes("onto this commit")), onTwo.join(", "));
  await k.click("#menu button", "Fast-forward work to this commit");
  await k.until(() => document.querySelector("#graph .row.row-head")?.textContent.includes("two"));
  // the edit was kept aside around it, then back
  assert.equal(readFileSync(join(dir, "notes.md"), "utf8"), "A\nb\nc\nd\nE\n");
  // and around its Undo too, which git alone refuses over a file the fast-forward changed
  await k.click("#undo");
  await k.until(() => document.querySelector("#graph .row.row-head")?.textContent.includes("one"));
  assert.equal(readFileSync(join(dir, "notes.md"), "utf8"), "a\nb\nc\nd\nE\n");
});

test("a commit or branch ahead offers no fast-forward or merge while a rebase is stopped", async () => {
  const dir = repo(({ git, commit, write }) => {
    for (const [n, text] of [["one", "a\nb\n"], ["two", "A\nb\n"], ["three", "A\nB\n"]]) {
      write("notes.md", text);
      git("add", ".");
      commit(n);
    }
    git("checkout", "-qb", "work", "HEAD~2");
    write("notes.md", "X\nb\n");
    git("add", ".");
    commit("mine");
    // stopped on a conflict over line one: HEAD is two, three is ahead of it
    try {
      git("rebase", "main~1");
    } catch {}
  });
  await k.quit();
  k = await launch(dir);
  const items = () => k.js(() => [...document.querySelectorAll("#menu button")].map((b) => b.textContent));
  await k.menu("#graph .row", "three");
  const onThree = await items();
  assert.ok(onThree.length && !onThree.some((t) => t.startsWith("Fast-forward")), onThree.join(", "));
  await k.keys("\uE00C");
  await k.menu('#sidebar [data-key="local"] .item', "main");
  const onMain = await items();
  assert.ok(onMain.length && !onMain.some((t) => t.startsWith("Fast-forward") || t.startsWith("Merge into")), onMain.join(", "));
});

test("an interactive rebase onto a branch drops the oldest commits it already holds, as after a squash merge: only the new one is replayed", async () => {
  const dir = repo(({ git, commit, write }) => {
    write("notes.md", "a\nb\nc\nd\ne\n");
    git("add", ".");
    commit("base");
    git("checkout", "-qb", "work");
    // a pull request in two steps, the second redoing the first's line, then new work on top
    for (const [n, f, text] of [["pr: X", "notes.md", "a\nX\nc\nd\ne\n"], ["pr: B", "notes.md", "a\nB\nc\nD\ne\n"], ["new: todo", "todo.md", "x\n"]]) {
      write(f, text);
      git("add", ".");
      commit(n);
    }
    git("checkout", "-q", "main");
    // the pull request squash-merged, main going on after it with the line between the two it changed
    for (const [n, text] of [["pr (#1)", "a\nB\nc\nD\ne\n"], ["main: C", "a\nB\nC\nD\ne\n"]]) {
      write("notes.md", text);
      git("add", ".");
      commit(n);
    }
    git("checkout", "-q", "work");
  });
  await k.quit();
  k = await launch(dir);
  await k.menu('#sidebar [data-key="local"] .item', "main");
  await k.click("#menu button", "Interactive rebase work onto this branch");
  await k.until(() => document.querySelectorAll("#rebase-rows .rb-row.drop").length === 2);
  const rows = await k.js(() => [...document.querySelectorAll("#rebase-rows .rb-row")].map((r) => [r.querySelector(".rb-subject").textContent, r.classList.contains("drop"), r.querySelector(".rb-already")?.textContent ?? ""]));
  assert.deepEqual(rows, [["new: todo", false, ""], ["pr: B", true, "already in main"], ["pr: X", true, "already in main"]]);
  await k.click("#rebase-start");
  // the files tell when the rebase is through: notes.md is main's from the start, todo.md comes with the last pick
  const through = () => existsSync(join(dir, "todo.md")) && readFileSync(join(dir, "notes.md"), "utf8") === "a\nB\nC\nD\ne\n";
  for (let i = 0; i < 50 && !through(); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(readFileSync(join(dir, "notes.md"), "utf8"), "a\nB\nC\nD\ne\n");
  assert.equal(readFileSync(join(dir, "todo.md"), "utf8"), "x\n");
});

test("an interactive rebase keeps a whitespace fix, a partial revert, a deletion and a mode change made after a squash-merged pull request", async () => {
  const dir = repo(({ dir, git, commit, write }) => {
    write("f.c", "a\nb\nc\nd\ne\nf\n");
    git("add", ".");
    commit("base");
    git("checkout", "-qb", "work");
    for (const [n, text] of [["pr: B, with a debug line", "a\nB\nc\nd\ne\nf\nDEBUG\n"], ["indent B", "a\n  B\nc\nd\ne\nf\nDEBUG\n"], ["drop the debug line", "a\n  B\nc\nd\ne\nf\n"], ["delete d", "a\n  B\nc\ne\nf\n"]]) {
      write("f.c", text);
      git("add", ".");
      commit(n);
    }
    chmodSync(join(dir, "f.c"), 0o755);
    git("add", ".");
    commit("make it executable");
    git("checkout", "-q", "main");
    write("f.c", "a\nB\nc\nd\ne\nf\nDEBUG\n");
    git("add", ".");
    commit("pr (#1)");
    git("checkout", "-q", "work");
  });
  await k.quit();
  k = await launch(dir);
  await k.menu('#sidebar [data-key="local"] .item', "main");
  await k.click("#menu button", "Interactive rebase work onto this branch");
  // one answer flips every row it drops at once
  await k.until(() => document.querySelectorAll("#rebase-rows .rb-row.drop").length);
  const rows = await k.js(() => [...document.querySelectorAll("#rebase-rows .rb-row")].map((r) => [r.querySelector(".rb-subject").textContent, r.classList.contains("drop")]));
  assert.deepEqual(rows, [["make it executable", false], ["delete d", false], ["drop the debug line", false], ["indent B", false], ["pr: B, with a debug line", true]]);
  await k.click("#rebase-cancel");
});

test("Edit stops the rebase after its commit: Continue amends it with a new message or the staged changes, never skips it", async () => {
  const dir = repo(({ git, commit, write }) => {
    for (const n of ["zero", "one", "two", "three"]) {
      write(`${n}.md`, `${n}\n`);
      git("add", ".");
      commit(n);
    }
  });
  const git = (...args) => execFileSync("git", args, { cwd: dir }).toString().trim();
  const refresh = () => k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  // the WIP panel shown by itself, its Continue on screen
  const stoppedAt = (subject) => k.until((subject) => document.getElementById("op-continue").getClientRects().length > 0 && document.getElementById("summary").value === subject, subject);
  await k.quit();
  k = await launch(dir);
  await k.menu("#graph .row", "zero");
  await k.click("#menu button", "Interactive rebase");
  await k.until(() => document.querySelectorAll("#rebase-rows .rb-row").length === 3);
  for (const n of ["one", "two"]) {
    await k.click("#rebase-rows .rb-row", n);
    await k.keys("e");
  }
  // a squash into an edited commit: its message would come after the stop, over the one typed there
  await k.click("#rebase-rows .rb-row", "three");
  await k.keys("s");
  await k.click("#rebase-start");
  await k.settle();
  assert.ok(await k.js(() => !document.getElementById("rebase").hidden && document.getElementById("op-btns").hidden));
  // the row clicked again: the refused Start button has the focus, and would take Enter itself
  await k.click("#rebase-rows .rb-row", "three");
  await k.keys("p");
  // Enter starts it, as the Start button does
  await k.keys("\uE007");
  // stopped after one: nothing to skip, Continue amends, nothing to undo halfway
  await stoppedAt("one");
  assert.ok(await k.js(() => document.getElementById("op-skip").hidden));
  await k.until(() => [...document.querySelectorAll(".toast b")].some((b) => b.textContent === 'Stopped to edit "one"'));
  assert.ok(await k.js(() => document.getElementById("undo").disabled));
  // a new message alone: the commit takes it, the rebase goes on to the next stop
  await k.js(() => {
    const s = document.getElementById("summary");
    s.value = "one, edited";
    s.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await k.click("#op-continue");
  await stoppedAt("two");
  // its files listed unchanged, each opening in the File view to be edited
  await k.until(() => document.querySelector('#unstaged .file[data-path="two.md"] .unmodified')?.textContent === "(unmodified)");
  await k.click('#unstaged .file[data-path="two.md"]');
  await k.until(() => !document.getElementById("diff-editable").hidden && document.getElementById("diff-path").textContent.includes("two.md"));
  await k.keys("\uE00C");
  // a staged change, the message as it was: the commit takes the change
  execFileSync("sh", ["-c", "printf 'two\\nmore\\n' > two.md && git add two.md"], { cwd: dir });
  await refresh();
  await k.until(() => document.querySelector('#staged .file[data-path="two.md"]'));
  await k.click("#op-continue");
  await k.until(() => document.getElementById("op-btns").hidden);
  assert.equal(git("log", "--format=%s", "-4"), "three\ntwo\none, edited\nzero");
  assert.equal(git("show", "HEAD~1:two.md"), "two\nmore");
  assert.equal(git("show", "--stat", "--format=", "HEAD~2").includes("one.md"), true);
  assert.ok(!existsSync(join(dir, ".git", "rebase-merge")));

  // a rebase from a terminal stopping to edit: WIP picked once, another commit picked after stays picked
  await k.click("#graph .row", "zero");
  execFileSync("git", ["rebase", "-i", "HEAD~2"], { cwd: dir, env: { ...process.env, GIT_SEQUENCE_EDITOR: "sed -i 1s/^pick/edit/" } });
  await refresh();
  await k.until(() => document.querySelector("#graph .row.wip.sel") && document.querySelector('#unstaged .file[data-path="two.md"] .unmodified'));
  await k.click("#graph .row", "zero");
  await refresh();
  await k.settle();
  assert.ok(await k.js(() => document.querySelector("#graph .row.sel")?.textContent.includes("zero")));
  assert.equal(await k.js(() => !!document.querySelector("#graph .row.wip.sel")), false);
  // a file of the stop changed, then changed back: still listed, unchanged, it stays open
  await k.click("#graph .row.wip");
  await k.click('#unstaged .file[data-path="two.md"]');
  await k.until(() => !document.getElementById("diff-editable").hidden);
  execFileSync("sh", ["-c", "printf 'two\\nchanged\\n' > two.md"], { cwd: dir });
  await refresh();
  await k.until(() => document.querySelector('#unstaged .file[data-path="two.md"]:not(.same)'));
  git("checkout", "--", "two.md");
  await refresh();
  await k.until(() => document.querySelector('#unstaged .file.same[data-path="two.md"]'));
  await k.settle();
  assert.ok(await k.js(() => !document.getElementById("diff").hidden && document.getElementById("diff-path").textContent.startsWith("two.md")));
  await k.click("#diff-close");
  // a file of the stop edited, saved and staged from its File view: the File view stays on screen until the staged diff is drawn
  await k.click("#graph .row.wip");
  await k.click('#unstaged .file[data-path="two.md"]');
  await k.until(() => !document.getElementById("diff-editable").hidden);
  await k.click("#diff-file .view-lines");
  await k.keys("x");
  await k.click("#diff-save");
  await k.until(() => document.querySelector('#unstaged .file[data-path="two.md"] button'));
  await k.js(() => {
    const look = () => (/\bstaged$/.test(document.getElementById("diff-path").textContent) ? (window.copiesOnSwitch = document.querySelectorAll(".still").length) : requestAnimationFrame(look));
    look();
  });
  await k.js(() => [...document.querySelectorAll('#unstaged .file[data-path="two.md"] button')].find((b) => b.textContent === "Stage").click());
  assert.ok((await k.until(() => window.copiesOnSwitch)) > 0);
  git("rebase", "--abort");
});
