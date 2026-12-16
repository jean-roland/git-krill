import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { demo, launch } from "./driver.mjs";

let k, dir;
before(async () => {
  dir = demo();
  // its submodule as a fresh clone has it: not checked out yet
  execFileSync("git", ["submodule", "deinit", "-q", "vendor/tidecalc"], { cwd: join(dir, "tidepool") });
  k = await launch(`${dir}/tidepool`);
});
after(() => k?.quit());

const section = (key) => k.click(`#sidebar details[data-key="${key}"] > summary`);
const count = (key) => k.js((key) => document.querySelector(`#sidebar [data-key="${key}"] .n`).textContent, key);

test("a picture stored with LFS shows its badge, and both versions side by side", async () => {
  await k.click("#graph .row", "docs: chart Dover beside Brest");
  await k.until(() => document.querySelector('#commit-files .file[data-path="docs/chart.png"] .lfs'));
  await k.click('#commit-files .file[data-path="docs/chart.png"]');
  // the File view first, its version alone; the Diff view adds the old one
  await k.until(() => [...document.querySelectorAll("#diff-binary img")].filter((i) => i.complete && i.naturalWidth).length === 1);
  await k.click('[data-dview="diff"]');
  await k.until(() => [...document.querySelectorAll("#diff-binary img")].filter((i) => i.complete && i.naturalWidth).length === 2 && document.querySelector('[data-mode="split"]').classList.contains("on"));
  await k.keys("\uE00C");
});

test("a repository outside a repo tool checkout has no Workspace projects", async () => {
  assert.equal(await count("workspace"), "0");
  // nothing to fetch: greyed, saying why
  assert.deepEqual(await k.js(() => {
    const b = document.querySelector('#sidebar [data-key="workspace"] .add');
    return [b.classList.contains("off"), b.title];
  }), [true, "Nothing to fetch: this is not a repo tool checkout"]);
});

test("a submodule not checked out yet is initialized, then opened and left", async () => {
  await section("submodules");
  await k.until(() => document.querySelector('#sidebar [data-key="submodules"] .sub-state.out'));
  await k.menu('#sidebar [data-key="submodules"] .item', "tidecalc");
  await k.click("#menu button", "Initialize");
  await k.until(() => document.querySelector('#sidebar [data-key="submodules"] .sub-state.ok'));
  await k.menu('#sidebar [data-key="submodules"] .item', "tidecalc");
  await k.click("#menu button", "Open");
  await k.until(() => document.getElementById("repo-name").textContent.includes("tidecalc"));
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("repo-name").textContent.includes("tidepool"));
});

test("a worktree made from a commit opens on its new branch, then is removed", async () => {
  await k.menu("#graph .row", "chore: release 0.2.0");
  await k.click("#menu button", "Create worktree from this commit");
  await k.type("#dialog input", "spike");
  await k.click("#dialog button.primary");
  await k.until(() => document.getElementById("branch").textContent === "spike");
  const path = join(dir, "tidepool-spike");
  assert.ok(existsSync(path));
  // back to the main checkout through its row, the new worktree listed
  await section("worktrees");
  await k.menu('#sidebar [data-key="worktrees"] .item', "main");
  await k.click("#menu button", "Open worktree");
  await k.until(() => document.getElementById("branch").textContent === "main");
  await k.until(() => document.querySelector('#sidebar [data-key="worktrees"] .n')?.textContent === "3");
  await k.menu('#sidebar [data-key="worktrees"] .item', "spike");
  await k.click("#menu button", "Remove worktree");
  await k.click("#dialog button.primary");
  await k.until(() => document.querySelector('#sidebar [data-key="worktrees"] .n').textContent === "2");
  assert.ok(!existsSync(path));
  assert.equal(await count("worktrees"), "2");
});

test("a remote branch double-clicked in a worktree opens the worktree its local branch is in, behind or not", async () => {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", ...args], { cwd: join(dir, "tidepool") }).toString().trim();
  // main a commit behind origin's, pushed there: the fetch on opening keeps it
  const was = git("rev-parse", "origin/main");
  git("push", "-q", "origin", `${git("commit-tree", "--no-gpg-sign", "main^{tree}", "-p", "main", "-m", "ahead")}:refs/heads/main`);
  git("fetch", "-q", "origin");
  await k.menu('#sidebar [data-key="worktrees"] .item', "feature/moon-phase");
  await k.click("#menu button", "Open worktree");
  await k.until(() => document.getElementById("repo-name").textContent.includes("moon"));
  await k.settle();
  await k.js(() => [...document.querySelectorAll("#graph .row")].find((r) => r.textContent.includes("ahead")).querySelector(".ref").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  await k.until(() => !document.getElementById("repo-name").textContent.includes("moon") && document.getElementById("branch").textContent === "main");
  assert.match(git("worktree", "list", "--porcelain"), /tidepool-moon\nHEAD \w+\nbranch refs\/heads\/feature\/moon-phase/);
  git("push", "-qf", "origin", `${was}:refs/heads/main`);
  git("fetch", "-q", "origin");
});

test("a worktree whose folder goes away under its tab steps back to its repository", async () => {
  await k.menu("#graph .row", "chore: release 0.2.0");
  await k.click("#menu button", "Create worktree from this commit");
  await k.type("#dialog input", "gone");
  await k.click("#dialog button.primary");
  await k.until(() => document.getElementById("branch").textContent === "gone");
  const gone = join(dir, "tidepool-gone");
  rmSync(gone, { recursive: true, force: true });
  // as a refresh caught halfway through the removal says it
  await k.js((gone) => document.getElementById("toasts").insertAdjacentHTML("beforeend", `<div class="toast err"><b>Error</b><pre>${gone} no longer exists</pre></div>`), gone);
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.until(() => document.getElementById("branch").textContent === "main" && document.querySelector("#tabs .tab.on .tab-name")?.textContent === "tidepool");
  // one notice: the step back's; the worktree's LFS one, said when it opened, is no part of it
  assert.deepEqual(await k.js(() => [...document.querySelectorAll("#toasts .toast.err, #toasts .toast:last-child")].map((t) => t.querySelector("b").textContent).filter((t) => !t.endsWith("uses Git LFS"))), ["Back to tidepool"]);
  // out of the sidebar's list, not pruned: a folder on an unplugged drive comes back; git's gc prunes it in time
  await k.until(() => document.querySelector('#sidebar [data-key="worktrees"] .n')?.textContent === "2");
  assert.match(execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: join(dir, "tidepool") }).toString(), /tidepool-gone\n(.+\n)*prunable/);
});

const worktrees = () => execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: join(dir, "tidepool") }).toString();

test("a branch another worktree has swaps with this one's, and back", async () => {
  await k.menu("#graph .ref", "feature/moon-phase");
  await k.click("#menu button", "Checkout and swap with tidepool-moon");
  await k.until(() => document.getElementById("branch").textContent === "feature/moon-phase");
  assert.match(worktrees(), /tidepool-moon\nHEAD \w+\nbranch refs\/heads\/main\n/);
  await k.menu("#graph .ref", "main");
  await k.click("#menu button", "Checkout and swap with tidepool-moon");
  await k.until(() => document.getElementById("branch").textContent === "main");
  assert.match(worktrees(), /tidepool-moon\nHEAD \w+\nbranch refs\/heads\/feature\/moon-phase\n/);
  // the next tests count the toasts naming tidepool-moon
  await k.js(() => document.querySelectorAll("#toasts .toast").forEach((t) => t.remove()));
});

test("a branch another worktree has opens there, its toast checks it out here instead", async () => {
  await k.js(() => [...document.querySelectorAll("#graph .ref")].find((r) => r.textContent.includes("feature/moon-phase")).dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  await k.until(() => document.getElementById("repo-name").textContent.includes("moon"));
  await k.click("#toasts .toast .t-actions button", "Check it out in tidepool instead");
  await k.until(() => !document.getElementById("repo-name").textContent.includes("moon") && document.getElementById("branch").textContent === "feature/moon-phase");
  assert.match(worktrees(), /tidepool-moon\nHEAD \w+\nbranch refs\/heads\/main\n/);
  await k.menu("#graph .ref", "main");
  await k.click("#menu button", "Checkout and swap with tidepool-moon");
  await k.until(() => document.getElementById("branch").textContent === "main");
  await k.js(() => document.querySelectorAll("#toasts .toast").forEach((t) => t.remove()));
});

test("a swap the other worktree's changes block leaves both as they were", async () => {
  // src/main.rs differs between main and feature/moon-phase: git refuses to switch over its change
  const file = join(dir, "tidepool-moon", "src/main.rs"), was = readFileSync(file, "utf8");
  appendFileSync(file, "// wip\n");
  await k.menu("#graph .ref", "feature/moon-phase");
  await k.click("#menu button", "Checkout and swap with tidepool-moon");
  await k.until(() => document.querySelector("#toasts .toast.err"));
  await k.until(() => document.getElementById("branch").textContent === "main");
  assert.match(worktrees(), /tidepool-moon\nHEAD \w+\nbranch refs\/heads\/feature\/moon-phase\n/);
  assert.equal(readFileSync(file, "utf8"), `${was}// wip\n`);
  execFileSync("git", ["checkout", "--", "src/main.rs"], { cwd: join(dir, "tidepool-moon") });
  await k.js(() => document.querySelectorAll("#toasts .toast").forEach((t) => t.remove()));
});

test("a swap with a worktree that changed branch since is refused, that worktree left as it is", async () => {
  const moon = join(dir, "tidepool-moon");
  // behind the window's back: its sidebar still has feature/moon-phase there
  execFileSync("git", ["checkout", "-q", "-b", "moon-elsewhere"], { cwd: moon });
  await k.menu("#graph .ref", "feature/moon-phase");
  await k.click("#menu button", "Checkout and swap with tidepool-moon");
  await k.until(() => [...document.querySelectorAll("#toasts .toast.err pre")].some((p) => p.textContent.includes("feature/moon-phase is no longer checked out in")));
  assert.match(worktrees(), /tidepool-moon\nHEAD \w+\nbranch refs\/heads\/moon-elsewhere\n/);
  assert.equal(await k.js(() => document.getElementById("branch").textContent), "main");
  execFileSync("git", ["checkout", "-q", "feature/moon-phase"], { cwd: moon });
  execFileSync("git", ["branch", "-q", "-D", "moon-elsewhere"], { cwd: moon });
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.until(() => [...document.querySelectorAll('#sidebar [data-key="worktrees"] .item')].some((r) => r.textContent.includes("feature/moon-phase")));
  await k.js(() => document.querySelectorAll("#toasts .toast").forEach((t) => t.remove()));
});

test("a branch another worktree has deletes with that worktree, in one question", async () => {
  await k.menu("#graph .ref", "feature/moon-phase");
  await k.click("#menu button", "Delete local");
  await k.until(() => document.querySelector("#dialog .dlg-note")?.textContent.startsWith("feature/moon-phase is checked out there"));
  await k.click("#dialog button.primary");
  await k.until(() => document.querySelector('#sidebar [data-key="worktrees"] .n')?.textContent === "1");
  // one toast for the one action
  const toasts = () => k.js(() => [...document.querySelectorAll("#toasts .toast b")].map((b) => b.textContent).filter((t) => t.includes("tidepool-moon")));
  await k.until(() => [...document.querySelectorAll("#toasts .toast b")].some((b) => b.textContent.includes("deleted branch feature/moon-phase")));
  assert.deepEqual(await toasts(), ["Removed worktree tidepool-moon and deleted branch feature/moon-phase"]);
  assert.ok(!existsSync(join(dir, "tidepool-moon")));
  assert.equal(execFileSync("git", ["branch", "--list", "feature/moon-phase"], { cwd: join(dir, "tidepool") }).toString(), "");
});

test("a branch a gone worktree holds deletes after a prune, in one question", async () => {
  // tidepool-gone's folder went in an earlier test: its branch stays held
  await k.menu('#sidebar [data-key="local"] .item', "gone");
  await k.click("#menu button", "Delete local");
  await k.until(() => document.querySelector("#dialog .dlg-note")?.textContent.includes("This first prunes its worktree tidepool-gone, whose folder is gone"));
  await k.click("#dialog button.primary");
  await k.until(() => ![...document.querySelectorAll('#sidebar [data-key="local"] .item')].some((r) => r.textContent.includes("gone")));
  const top = join(dir, "tidepool");
  assert.equal(execFileSync("git", ["branch", "--list", "gone"], { cwd: top }).toString(), "");
  assert.doesNotMatch(execFileSync("git", ["worktree", "list"], { cwd: top }).toString(), /tidepool-gone/);
});

test("branches deleted on their remote and merged are offered for deletion in one toast, once", async () => {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", ...args], { cwd: join(dir, "tidepool") }).toString().trim();
  // merged by ancestry; squash merged, as its pull request says; merged nowhere
  git("branch", "done", "main~1");
  const squashed = git("commit-tree", "--no-gpg-sign", "main^{tree}", "-p", "main", "-m", "squashed");
  git("branch", "squashed", squashed);
  git("branch", "abandoned", git("commit-tree", "--no-gpg-sign", "main^{tree}", "-p", "main", "-m", "abandoned"));
  writeFileSync(join(dir, "gh", "prs-merged.json"), JSON.stringify([{ headRefOid: squashed }]));
  git("push", "-q", "-u", "origin", "done", "squashed", "abandoned");
  git("push", "-q", "origin", "--delete", "done", "squashed", "abandoned");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.until(() => [...document.querySelectorAll("#toasts .toast b")].some((b) => b.textContent === "2 branches were deleted on origin"));
  assert.match(await k.js(() => document.querySelector("#toasts .toast:last-child pre").textContent), /\ndone\nsquashed$/);
  // committed to while the toast waited: its new commit is merged nowhere
  git("branch", "-f", "done", git("commit-tree", "--no-gpg-sign", "done^{tree}", "-p", "done", "-m", "late"));
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.settle();
  await k.click("#toasts .toast .t-actions button", "Delete");
  await k.until(() => [...document.querySelectorAll("#toasts .toast b")].some((b) => b.textContent === "Deleted the branches squashed"));
  assert.match(await k.js(() => [...document.querySelectorAll("#toasts .toast.err pre")].map((p) => p.textContent).join()), /Kept done: they have new commits since they were found merged/);
  assert.equal(git("branch", "--list", "done", "squashed", "abandoned").replace(/\s+/g, " "), "abandoned done");
  git("branch", "-D", "done");
  // merged after it was first asked about: offered once HEAD moves
  const was = git("rev-parse", "HEAD");
  git("merge", "-q", "--ff-only", "abandoned");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.until(() => [...document.querySelectorAll("#toasts .toast b")].some((b) => b.textContent === "abandoned was deleted on origin"));
  await k.click("#toasts .toast .t-actions button", "Keep");
  git("reset", "-q", "--hard", was);
  // asked once: a refresh offers nothing more
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.settle();
  assert.equal(await k.js(() => [...document.querySelectorAll("#toasts .toast")].filter((t) => t.textContent.includes("deleted on origin")).length), 0);
  git("branch", "-D", "abandoned");
});

test("a worktree removed with its squash merged branch, gone on its remote, is not followed by an offer to delete that branch", async () => {
  const top = join(dir, "tidepool");
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", ...args], { cwd: top }).toString().trim();
  // squash merged, as its pull request says: removed with a forced delete
  const tip = git("commit-tree", "--no-gpg-sign", "main^{tree}", "-p", "main", "-m", "shipped");
  git("branch", "shipped", tip);
  writeFileSync(join(dir, "gh", "prs-merged.json"), JSON.stringify([{ headRefOid: tip }]));
  git("push", "-q", "-u", "origin", "shipped");
  git("push", "-q", "origin", "--delete", "shipped");
  git("worktree", "add", "-q", join(dir, "tidepool-shipped"), "shipped");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.js(() => (document.querySelector('#sidebar [data-key="worktrees"]').open = true));
  await k.menu('#sidebar [data-key="worktrees"] .item', "shipped");
  await k.click("#menu button", "Remove worktree");
  await k.click("#dialog button", "Remove and force delete branch");
  await k.until(() => [...document.querySelectorAll("#toasts .toast b")].some((b) => b.textContent.endsWith("deleted branch shipped")));
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.settle();
  assert.equal(await k.js(() => [...document.querySelectorAll("#toasts .toast b")].filter((b) => b.textContent.includes("shipped was deleted")).length), 0);
});

test("a clean worktree with a checked out submodule is removed; one whose submodule holds a commit or a stash on no remote, deinit or not, lists them and asks for Force remove", async () => {
  const top = join(dir, "tidepool"), wt = join(dir, "tidepool-subs");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "-c", "protocol.file.allow=always", ...args], { cwd }).toString().trim();
  git(top, "worktree", "add", "-q", "-b", "subs", wt, "main");
  git(wt, "submodule", "update", "-q", "--init");
  // a commit on a branch of the submodule's own clone, its checkout back where the worktree records it
  const sub = join(wt, "vendor/tidecalc");
  git(sub, "checkout", "-q", "-b", "side");
  git(sub, "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "side work");
  git(sub, "checkout", "-q", "--detach", "HEAD~1");
  // the remove question, its action button's label
  const ask = async () => {
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.js(() => (document.querySelector('#sidebar [data-key="worktrees"]').open = true));
    await k.menu('#sidebar [data-key="worktrees"] .item', "subs");
    await k.click("#menu button", "Remove worktree");
    return k.until(() => !document.getElementById("dialog").hidden && document.querySelector("#dialog button.primary").textContent);
  };
  assert.equal(await ask(), "Force remove");
  assert.match(await k.js(() => document.getElementById("dialog").textContent), /vendor\/tidecalc:[\s\S]*side work/);
  await k.keys("\uE00C");
  assert.ok(existsSync(wt));
  // a stash too, then the submodule deinit: its repository stays in the worktree's git dir, unseen by git submodule foreach
  writeFileSync(join(sub, "aside.txt"), "aside\n");
  git(sub, "stash", "-q", "-u");
  git(wt, "submodule", "-q", "deinit", "-f", "vendor/tidecalc");
  assert.equal(await ask(), "Force remove");
  assert.match(await k.js(() => document.getElementById("dialog").textContent), /vendor\/tidecalc:[\s\S]*side work[\s\S]*WIP on/);
  await k.keys("\uE00C");
  const mod = join(git(wt, "rev-parse", "--absolute-git-dir"), "modules/vendor/tidecalc");
  git(mod, "branch", "-q", "-D", "side");
  git(mod, "update-ref", "-d", "refs/stash");
  assert.equal(await ask(), "Remove");
  await k.click("#dialog button.primary");
  await k.until(() => ![...document.querySelectorAll('#sidebar [data-key="worktrees"] .item')].some((r) => r.textContent.includes("subs")));
  assert.ok(!existsSync(wt));
  git(top, "branch", "-q", "-D", "subs");
});

test("a worktree opened by a double-click in the sidebar keeps the sidebar where it was", async () => {
  const top = join(dir, "tidepool"), wt = join(dir, "tidepool-keep");
  execFileSync("git", ["worktree", "add", "-q", "-b", "keep", wt, "main"], { cwd: top });
  const rect = await k.cmd("GET", "window/rect");
  try {
    // a short window: the sidebar scrolls
    await k.cmd("POST", "window/rect", { width: rect.width, height: 420 });
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.js(() => (document.querySelector('#sidebar [data-key="worktrees"]').open = true));
    await k.until(() => [...document.querySelectorAll('#sidebar [data-key="worktrees"] .item')].some((r) => r.textContent.includes("keep")));
    const was = await k.js(() => {
      const row = [...document.querySelectorAll('#sidebar [data-key="worktrees"] .item')].find((r) => r.textContent.includes("keep"));
      row.scrollIntoView({ block: "end" });
      row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      return document.getElementById("sidebar").scrollTop;
    });
    assert.ok(was > 0, `${was}`);
    await k.until(() => document.getElementById("branch").textContent === "keep");
    await k.settle();
    assert.equal(await k.js(() => document.getElementById("sidebar").scrollTop), was);
  } finally {
    await k.cmd("POST", "window/rect", { width: rect.width, height: rect.height });
    await k.click("#nav-back");
    await k.until(() => document.getElementById("branch").textContent === "main");
    execFileSync("git", ["worktree", "remove", wt], { cwd: top });
    execFileSync("git", ["branch", "-q", "-D", "keep"], { cwd: top });
  }
});

test("a remote branch checks out as the local branch following it, as a repo tool's default follows origin/main", async () => {
  const repo = join(dir, "tidepool");
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo }).toString().trim();
  // main follows nothing, default follows origin/main with a commit of its own
  git("branch", "-q", "--unset-upstream", "main");
  git("branch", "-q", "--track", "default", "origin/main");
  git("checkout", "-q", "default");
  git("commit", "-q", "--allow-empty", "-m", "local manifest tweak");
  git("checkout", "-q", "main");
  try {
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.until(() => [...document.querySelectorAll("#graph .ref")].some((r) => r.textContent.includes("default")));
    // origin/main shares main's label in the graph: the sidebar has it alone
    await k.js(() => document.querySelectorAll('#sidebar details[data-key="remote"], #sidebar details[data-key="remote"] details').forEach((d) => (d.open = true)));
    // two following it: topic branches started from it, none is its local one
    git("branch", "-q", "--track", "topic", "origin/main");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.until(() => [...document.querySelectorAll("#sidebar .item")].some((r) => r.textContent.includes("topic")));
    await k.menu('#sidebar [data-key="remote"] .item', "main");
    assert.ok(!(await k.js(() => [...document.querySelectorAll("#menu button")].some((b) => b.textContent.startsWith("Checkout as")))));
    await k.keys("\uE00C");
    git("branch", "-q", "-D", "topic");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.until(() => ![...document.querySelectorAll("#sidebar .item")].some((r) => r.textContent.includes("topic")));
    await k.menu('#sidebar [data-key="remote"] .item', "main");
    await k.click("#menu button", "Checkout as default");
    await k.until(() => document.querySelector("#dialog:not([hidden])")?.textContent.includes("Local default is not at origin/main (ahead 1)"));
    await k.click("#dialog .dlg-actions button", "Reset default to origin/main");
    await k.until(() => document.getElementById("branch").textContent === "default");
    assert.equal(git("rev-parse", "default"), git("rev-parse", "origin/main"));
  } finally {
    git("checkout", "-q", "main");
    git("branch", "-q", "-D", "default");
    git("branch", "-q", "-u", "origin/main", "main");
  }
});

test("Local only on the Remote header hides from the graph a remote's branches that no local branch has, under its name or as its upstream", async () => {
  const git = (...args) => execFileSync("git", args, { cwd: join(dir, "tidepool") }).toString().trim();
  const row = (name) => `#sidebar [data-key="remote/origin"] .item[title="${name}"]`;
  const hidden = (name) => k.js((css) => document.querySelector(css).classList.contains("hidden-ref"), row(name));
  const inGraph = () => k.js(() => [...document.querySelectorAll("#graph .ref")].some((r) => r.textContent.includes("old-survey")));
  const toggle = () => k.js(() => document.querySelector('#sidebar [data-key="remote"] > summary .add.local').click());
  // one on the remote alone, one that a local branch of another name follows
  git("update-ref", "refs/remotes/origin/old-survey", "HEAD");
  git("update-ref", "refs/remotes/origin/far-survey", "HEAD");
  git("branch", "-q", "--track", "survey", "origin/far-survey");
  try {
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.js(() => document.querySelectorAll('#sidebar details[data-key="remote"], #sidebar details[data-key="remote"] details').forEach((d) => (d.open = true)));
    await k.until((css) => document.querySelector(css), row("old-survey"));
    assert.ok(await inGraph());
    await toggle();
    await k.until((css) => document.querySelector(css)?.classList.contains("hidden-ref"), row("old-survey"));
    assert.ok(!(await inGraph()));
    // main under its name, far-survey as survey's upstream: still in the graph, every row still listed
    assert.ok(!(await hidden("main")) && !(await hidden("far-survey")));
    assert.ok(await k.js(() => document.querySelector('#sidebar [data-key="remote"] > summary .add.local').classList.contains("on")));
    // one a fetch brings, on a commit no other branch has: that commit leaves the graph on the same refresh
    git("update-ref", "refs/remotes/origin/new-survey", git("-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "lone survey"));
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.until((css) => document.querySelector(css)?.classList.contains("hidden-ref"), row("new-survey"));
    await k.until(() => ![...document.querySelectorAll("#graph .row")].some((r) => r.textContent.includes("lone survey")));
    // its eye shows it again; Local only off drops that flip, so it stays shown
    await k.js((css) => document.querySelector(`${css} .eye`).click(), row("old-survey"));
    await k.until((css) => !document.querySelector(css)?.classList.contains("hidden-ref"), row("old-survey"));
    await toggle();
    await k.until(() => !document.querySelector('#sidebar [data-key="remote"] > summary .add.local.on'));
    assert.ok(!(await hidden("old-survey")) && (await inGraph()));
  } finally {
    await k.js(() => Object.keys(localStorage).filter((key) => key.startsWith("remote-local-only")).forEach((key) => localStorage.removeItem(key)));
    git("branch", "-q", "-D", "survey");
    git("update-ref", "-d", "refs/remotes/origin/old-survey");
    git("update-ref", "-d", "refs/remotes/origin/far-survey");
    git("update-ref", "-d", "refs/remotes/origin/new-survey");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  }
});

test("a local branch's upstream is set from a picker of the remote branches, those of its name first, then unset", async () => {
  const git = (...args) => execFileSync("git", args, { cwd: join(dir, "tidepool") }).toString().trim();
  const upstream = () => { try { return git("rev-parse", "--abbrev-ref", "survey@{upstream}"); } catch { return ""; } };
  // started from main, it follows main: pushed since under its own name
  git("branch", "-q", "--track", "survey", "origin/main");
  git("update-ref", "refs/remotes/origin/survey", "HEAD");
  try {
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.until(() => document.querySelector('#sidebar [data-key="local"] .item[title^="survey"]'));
    await k.menu('#sidebar [data-key="local"] .item', "survey");
    await k.click("#menu button", "Edit");
    await k.click("#submenu button", "Set upstream…");
    assert.equal(await k.until(() => document.querySelector("#menu .menu-list button")?.textContent), "origin/survey");
    await k.click("#menu .menu-list button", "origin/survey");
    for (let i = 0; i < 50 && upstream() !== "origin/survey"; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(upstream(), "origin/survey");
    await k.until(() => document.querySelector('#sidebar [data-key="local"] .item[title^="survey"]') && !document.querySelector("#menu:not([hidden])"));
    await k.menu('#sidebar [data-key="local"] .item', "survey");
    await k.click("#menu button", "Edit");
    await k.click("#submenu button", "Unset upstream");
    for (let i = 0; i < 50 && upstream(); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(upstream(), "");
  } finally {
    git("branch", "-q", "-D", "survey");
    git("update-ref", "-d", "refs/remotes/origin/survey");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  }
});
