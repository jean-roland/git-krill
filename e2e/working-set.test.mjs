import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { launch, repo } from "./driver.mjs";

let k, dir;
// main with a.txt; one and two each add a file of their own, three is stacked on two, clash changes a.txt's line as one does
before(async () => {
  dir = repo(({ git, commit, write }) => {
    write("a.txt", "a\nb\nc\n");
    git("add", ".");
    commit("base");
    for (const [branch, from, file, text] of [["one", "main", "a.txt", "a\none\nc\n"], ["two", "main", "two.txt", "2\n"], ["three", "two", "three.txt", "3\n"], ["clash", "main", "a.txt", "a\nclash\nc\n"]]) {
      git("switch", "-qc", branch, from);
      write(file, text);
      git("add", ".");
      commit(branch);
    }
    git("switch", "-q", "one");
    // main shared, as a clone's: its commits are no working set's to change
    git("update-ref", "refs/remotes/origin/main", "main");
  });
  k = await launch(dir);
});
after(() => k?.quit());

const git = (...args) => execFileSync("git", args, { cwd: dir }).toString().trim();
const f5 = () => k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
const branchMenu = (name) => k.menu('#sidebar [data-key="local"] .item', name);
/** `check` of the repository true within 10 s: an op's effect, whatever the window shows meanwhile. */
async function eventually(check) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(check(), String(check));
}
const onSet = () => k.until(() => document.querySelector("#graph .row")?.textContent.includes("krill working set") || [...document.querySelectorAll("#graph .row")].some((r) => r.textContent.includes("krill working set")));

test("a branch worked on beside the checked out one: both merged in the working set, the files of both there", async () => {
  await branchMenu("three");
  await k.click("#menu button", "Work on both at once");
  await onSet();
  assert.equal(git("branch", "--show-current"), "krill/working-set");
  assert.equal(git("log", "-1", "--format=%s %P"), `krill working set ${git("rev-parse", "one")} ${git("rev-parse", "three")}`);
  assert.ok(existsSync(join(dir, "three.txt")) && existsSync(join(dir, "two.txt")));
});

test("the commit box commits to the branch picked, a lower one of a stack included: the branches on it follow", async () => {
  writeFileSync(join(dir, "two.txt"), "2\n2b\n");
  git("add", "two.txt");
  await f5();
  await k.click("#graph .row", "// WIP");
  // the working set's own branches first
  await k.click("#commit-to");
  const picks = await k.js(() => [...document.querySelectorAll("#menu button")].map((b) => b.textContent.trim()));
  assert.deepEqual(picks.slice(0, 3), ["one  ✓", "three", "two"]);
  await k.click("#menu button", "two");
  await k.until(() => document.getElementById("commit-to").textContent.includes("two"));
  await k.type("#summary", "two more");
  await k.until(() => document.getElementById("commit-btn").textContent.includes("on two"));
  await k.click("#commit-btn");
  await eventually(() => git("status", "--porcelain") === "");
  assert.equal(git("log", "--format=%s", "three"), "three\ntwo more\ntwo\nbase");
  assert.equal(git("show", "three:two.txt"), "2\n2b");
  assert.equal(git("log", "-1", "--format=%P"), `${git("rev-parse", "one")} ${git("rev-parse", "three")}`);
  assert.equal(git("status", "--porcelain"), "");
  // Undo walks every branch back, the change staged again; Redo makes it once more
  const made = ["two", "three", "HEAD"].map((r) => git("rev-parse", r));
  await k.until(() => document.getElementById("undo").title.startsWith("Undo commit on two"));
  await k.click("#undo");
  await eventually(() => git("status", "--porcelain") === "M  two.txt");
  assert.equal(git("log", "--format=%s", "three"), "three\ntwo\nbase");
  // the step goes to Redo once the undo's refresh is done
  await k.until(() => !document.getElementById("redo").disabled);
  await k.click("#redo");
  await eventually(() => git("status", "--porcelain") === "");
  assert.deepEqual(["two", "three", "HEAD"].map((r) => git("rev-parse", r)), made);
});

test("staged changes amend a commit of the working set from its row's menu", async () => {
  writeFileSync(join(dir, "a.txt"), "a\none\nc\nd\n");
  git("add", "a.txt");
  await f5();
  await k.menu("#graph .row", "one");
  await k.click("#menu button", "Amend with the staged changes");
  await eventually(() => git("status", "--porcelain") === "");
  assert.equal(git("log", "--format=%s", "one"), "one\nbase");
  assert.equal(git("show", "one:a.txt"), "a\none\nc\nd");
  assert.equal(git("status", "--porcelain"), "");
});

test("a file dragged from the WIP onto a commit amends it with that file's changes only", async () => {
  writeFileSync(join(dir, "a.txt"), "a\none\nc\nd\ne\n");
  writeFileSync(join(dir, "three.txt"), "3\n3b\n");
  await f5();
  await k.click("#graph .row", "// WIP");
  const file = await k.until(() => document.querySelector('#unstaged .file[data-path="a.txt"]'));
  const row = await k.until(() => [...document.querySelectorAll("#graph .row")].find((r) => r.querySelector(".subject")?.firstChild?.textContent === "one"));
  // a press, a few moves to cross the 5 px and reach the row, a release there
  const steps = [0.25, 0.5, 0.75, 1].map((t) => ({ type: "pointerMove", origin: row, x: Math.round(-200 * (1 - t)), y: 0, duration: 50 }));
  const actions = [{ type: "pointerMove", origin: file, x: 0, y: 0 }, { type: "pointerDown", button: 0 }, { type: "pointerMove", origin: file, x: -20, y: 0 }, ...steps, { type: "pointerUp", button: 0 }];
  await k.cmd("POST", "actions", { actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions }] });
  await k.cmd("DELETE", "actions");
  await eventually(() => git("show", "one:a.txt") === "a\none\nc\nd\ne");
  assert.equal(git("log", "--format=%s", "one"), "one\nbase");
  assert.equal(git("status", "--porcelain"), "M three.txt");
  git("checkout", "--", "three.txt");
});

test("a branch's commit rewords in place, past the merge: the working set commit keeps its own message", async () => {
  await k.click("#graph .row", "krill working set");
  await k.until(() => document.getElementById("commit-summary")?.textContent === "krill working set");
  assert.equal(await k.js(() => document.querySelector("#commit-msg .edit")), null);
  const row = await k.until(() => [...document.querySelectorAll("#graph .row")].find((r) => r.querySelector(".subject")?.firstChild?.textContent === "two"));
  await k.cmd("POST", "actions", { actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: [{ type: "pointerMove", origin: row, x: 0, y: 0 }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }] }] });
  await k.until(() => document.getElementById("commit-summary")?.textContent === "two");
  await k.js(() => document.querySelector("#commit-msg .edit").click());
  await k.js(() => (document.querySelector("#commit-msg input.msg-in").value = "two, said better"));
  await k.click("#commit-msg .edit-btns button", "Update message");
  await eventually(() => git("log", "--format=%s", "three") === "three\ntwo more\ntwo, said better\nbase");
  assert.equal(git("log", "-1", "--format=%s %P"), `krill working set ${git("rev-parse", "one")} ${git("rev-parse", "three")}`);
});

test("a commit taken out of a stack gives its changes back staged, and Undo puts it back", async () => {
  const before = ["two", "three", "HEAD"].map((r) => git("rev-parse", r));
  await k.menu("#graph .row", "two more");
  await k.click("#menu button", "Uncommit");
  await eventually(() => git("status", "--porcelain") === "M  two.txt");
  assert.equal(git("log", "--format=%s", "three"), "three\ntwo, said better\nbase");
  // earlier steps keep Undo lit: this one's name says it is recorded
  await k.until(() => document.getElementById("undo").title.startsWith("Undo uncommit"));
  await k.click("#undo");
  await eventually(() => git("status", "--porcelain") === "");
  assert.deepEqual(["two", "three", "HEAD"].map((r) => git("rev-parse", r)), before);
});

test("a branch leaves the working set and comes back, its files with it", async () => {
  await branchMenu("three");
  await k.click("#menu button", "Remove from the working set");
  // the files go before the ref moves: both waited for
  await eventually(() => git("log", "-1", "--format=%s %P") === `krill working set ${git("rev-parse", "one")}`);
  assert.ok(!existsSync(join(dir, "three.txt")) && !existsSync(join(dir, "two.txt")));
  await branchMenu("three");
  await k.click("#menu button", "Add to the working set");
  await eventually(() => git("log", "-1", "--format=%s %P") === `krill working set ${git("rev-parse", "one")} ${git("rev-parse", "three")}`);
  assert.ok(existsSync(join(dir, "three.txt")));
});

test("a branch whose lines clash joins once resolved: one working set commit on all three, the resolution in it", async () => {
  // a conventional commit hook: the working set's own message is none, its Continue runs no hook
  const hook = join(dir, ".git/hooks/commit-msg");
  writeFileSync(hook, "#!/bin/sh\ngrep -q '^[a-z]*: ' \"$1\" || { echo 'type: subject' >&2; exit 1; }\n", { mode: 0o755 });
  await branchMenu("clash");
  await k.click("#menu button", "Add to the working set");
  await k.until(() => !document.getElementById("op-btns").hidden);
  git("checkout", "--ours", "a.txt");
  git("add", "a.txt");
  await f5();
  await k.click("#op-continue");
  await k.until(() => document.getElementById("op-btns").hidden);
  unlinkSync(hook);
  assert.equal(git("log", "-1", "--format=%s %P"), `krill working set ${["one", "three", "clash"].map((b) => git("rev-parse", b)).join(" ")}`);
  assert.equal(git("show", "HEAD:a.txt"), "a\none\nc\nd\ne");
});

test("a commit made on the working set from a terminal comes back as staged changes, its subject in the commit box", async () => {
  const set = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "two.txt"), "2\n2b\n2c\n");
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", "commit", "-qam", "two from a terminal"], { cwd: dir });
  await f5();
  await k.click("#toasts button", "Turn back into staged changes");
  await eventually(() => git("rev-parse", "HEAD") === set);
  assert.equal(git("status", "--porcelain"), "M  two.txt");
  await k.until(() => document.getElementById("summary").value === "two from a terminal");
  git("reset", "-q", "--hard");
});
