import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { demo, launch } from "./driver.mjs";

let k, dir;
before(async () => ((dir = demo()), (k = await launch(`${dir}/tidepool`))));
after(() => k?.quit());

// git as someone else, beside the app: a colleague's clone of the same remote
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Eve", GIT_AUTHOR_EMAIL: "eve@example.com", GIT_COMMITTER_NAME: "Eve", GIT_COMMITTER_EMAIL: "eve@example.com" } }).toString();
const toast = (text) => k.until((text) => [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes(text)), text);
const enter = () => k.keys("");

test("the find bar marks matching commits and steps through them", async () => {
  await k.click("#find-open");
  await k.type("#find-q", "moon");
  await k.until(() => /^1\/[2-9]/.test(document.getElementById("find-n").textContent));
  await enter();
  await k.until(() => document.getElementById("find-n").textContent.startsWith("2/"));
  await k.keys("");
  await k.until(() => document.getElementById("find").hidden);
});

test("a branch's menu shows over the column grips and the toasts", async () => {
  await k.menu('#sidebar [data-key="local"] .item', "feature/json-output");
  // where it covers the sidebar's grip, the menu is on top: a lit grip drew through it
  const top = await k.js(() => {
    const m = document.querySelector(".menu:not([hidden])").getBoundingClientRect();
    const g = [...document.querySelectorAll(".col-grip")].map((e) => e.getBoundingClientRect()).find((g) => g.left > m.left && g.left < m.right);
    return !!g && !!document.elementFromPoint(g.left + 4, m.top + m.height / 2)?.closest(".menu");
  });
  assert.ok(top);
  // a toast stays up 10 s, often under the next menu
  const z = await k.js(() => ["#toasts", "#menu", "#submenu"].map((s) => +getComputedStyle(document.querySelector(s)).zIndex));
  assert.ok(z[1] > z[0] && z[2] > z[0], `toasts ${z[0]}, menu ${z[1]}, submenu ${z[2]}`);
  await k.shot("menu-branch");
  await k.keys("\uE00C");
  await k.until(() => !document.querySelector(".menu:not([hidden])"));
});

test("a branch's Create submenu starts a branch at its tip, checked out", async () => {
  const repo = `${dir}/tidepool`;
  await k.menu('#sidebar [data-key="local"] .item', "main");
  await k.click("#menu button", "Create");
  await k.click("#submenu button", "Branch here");
  await k.type("#menu input.ask:not(.menu-filter)", "json-copy");
  await enter();
  await k.until((name) => [...document.querySelectorAll('#sidebar [data-key="local"] .item')].some((e) => e.textContent.includes(name)), "json-copy");
  assert.equal(git(repo, "rev-parse", "HEAD"), git(repo, "rev-parse", "main"));
  assert.equal(git(repo, "branch", "--show-current").trim(), "json-copy");
  git(repo, "checkout", "-q", "main");
  git(repo, "branch", "-D", "json-copy");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.until((name) => ![...document.querySelectorAll('#sidebar [data-key="local"] .item')].some((e) => e.textContent.includes(name)), "json-copy");
});

test("the checked out branch's Delete local is greyed, saying why", async () => {
  await k.menu('#sidebar [data-key="local"] .item', "main");
  const [off, why] = await k.js(() => {
    const b = [...document.querySelectorAll("#menu button")].find((b) => b.textContent === "Delete local");
    return [b?.classList.contains("off"), b?.title];
  });
  assert.ok(off);
  assert.match(why, /^Can't delete the checked out branch/);
  await k.click("#menu button", "Delete local");
  await k.until(() => document.getElementById("status").textContent.startsWith("Can't delete the checked out branch"));
  await k.keys("\uE00C");
});

test("a tag made on a commit is pushed to the remote, then deleted here", async () => {
  await k.menu("#graph .row", "chore: move to the 2024 edition");
  await k.click("#menu button", "Create tag here");
  await k.type("#menu input.ask:not(.menu-filter)", "v0.2.1");
  await enter();
  // its label is under main's on that row: the sidebar has it in sight
  await k.click('#sidebar details[data-key="tags"] > summary');
  const tag = '#sidebar [data-key="tags"] .item';
  await k.until((tag) => [...document.querySelectorAll(tag)].some((r) => r.textContent.includes("v0.2.1")), tag);
  await k.menu(tag, "v0.2.1");
  await k.click("#menu button", "Push to origin");
  await toast("Pushed tag v0.2.1 to origin");
  assert.match(git(dir, "ls-remote", "--tags", "origin.git"), /refs\/tags\/v0\.2\.1/);
  await k.menu(tag, "v0.2.1");
  await k.click("#menu button", "Delete local");
  await k.until((tag) => ![...document.querySelectorAll(tag)].some((r) => r.textContent.includes("v0.2.1")), tag);
});

test("a branch pushed without an upstream, on its remote branch's commit, is deleted there from its own menu", async () => {
  const here = join(dir, "tidepool");
  git(here, "branch", "lone", "HEAD~1");
  // as a terminal's push without -u leaves it: origin/lone beside it, no upstream
  git(here, "push", "-q", "origin", "lone");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.until(() => [...document.querySelectorAll('#sidebar [data-key="local"] .item')].some((r) => r.textContent.includes("lone")));
  await k.menu('#sidebar [data-key="local"] .item', "lone");
  await k.click("#menu button", "Delete on origin");
  await k.click("#dialog button.primary");
  await toast("Deleted branch lone on origin");
  assert.doesNotMatch(git(dir, "ls-remote", "--heads", "origin.git"), /refs\/heads\/lone/);
  // a remote whose name holds a slash: named whole, not cut at it
  git(here, "remote", "add", "team/fork", join(dir, "origin.git"));
  try {
    git(here, "push", "-q", "team/fork", "lone");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.until(() => document.querySelector('#sidebar [data-key^="remote/team"]'));
    await k.menu('#sidebar [data-key="local"] .item', "lone");
    assert.ok(await k.js(() => [...document.querySelectorAll("#menu button")].some((b) => b.textContent === "Delete on team/fork")));
    await k.keys("\uE00C");
  } finally {
    // the remote shares origin's repository: the branch goes from both
    git(here, "push", "-q", "team/fork", "--delete", "lone");
    git(here, "remote", "remove", "team/fork");
    git(here, "branch", "-D", "lone");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  }
});

test("a remote whose name holds a slash keeps it whole: its section, its branch's name, the label it shares, a checkout", async () => {
  const here = join(dir, "tidepool");
  const f5 = () => k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  git(here, "remote", "add", "team/fork", join(dir, "origin.git"));
  try {
    git(here, "push", "-q", "team/fork", "HEAD~1:refs/heads/reef");
    await f5();
    const section = '#sidebar [data-key="remote/team/fork"]';
    await k.until((section) => document.querySelector(section), section);
    await k.click(`${section} > summary`);
    // its branch is reef, not fork/reef
    await k.until((section) => [...document.querySelectorAll(`${section} .item`)].some((r) => r.title === "reef" || r.textContent.trim().startsWith("reef")), section);
    await k.menu(`${section} .item`, "reef");
    await k.click("#menu button", "Checkout");
    await k.until(() => document.getElementById("branch").textContent === "reef");
    // local reef and team/fork's on one label
    await k.until(() => [...document.querySelectorAll("#graph .ref")].some((c) => c.querySelector(".ref-name")?.textContent === "reef" && [...c.querySelectorAll("[title]")].some((i) => i.title.includes("team/fork -> reef"))));
  } finally {
    git(here, "checkout", "-q", "main");
    git(here, "branch", "-q", "-D", "reef");
    git(here, "push", "-q", "team/fork", "--delete", "reef");
    git(here, "remote", "remove", "team/fork");
    await f5();
    await k.until(() => document.getElementById("branch").textContent === "main");
  }
});

test("a remote added from the Remote section's + is fetched; one whose fetch fails is listed all the same, and removed from its menu", async () => {
  const here = join(dir, "tidepool");
  const add = async (name, url) => {
    await k.js(() => document.querySelector('#sidebar [data-key="remote"] > summary .add').click());
    await k.until(() => document.querySelector("#dialog input"));
    await k.js((name, url) => ([...document.querySelectorAll("#dialog input")].forEach((i, n) => (i.value = [name, url][n]))), name, url);
    await k.click("#dialog button.primary");
  };
  try {
    await add("mirror", join(dir, "origin.git"));
    await k.until(() => document.querySelector('#sidebar [data-key="remote/mirror"] .n')?.textContent > 0);
    await add("typo", join(dir, "nowhere.git"));
    await toast("does not appear to be a git repository");
    // listed without branches: its menu removes it
    await k.menu('#sidebar [data-key="remote/typo"] > summary', "typo");
    await k.click("#menu button", "Remove");
    await k.click("#dialog button.primary");
    await toast("Removed remote typo");
    await k.until(() => !document.querySelector('#sidebar [data-key="remote/typo"]'));
  } finally {
    for (const r of git(here, "remote").split("\n").filter((r) => r === "mirror" || r === "typo")) git(here, "remote", "remove", r);
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.until(() => !document.querySelector('#sidebar [data-key="remote/typo"]'));
  }
});

test("a branch that moved on its remote since the last fetch is not deleted there", async () => {
  const here = join(dir, "tidepool");
  git(here, "branch", "drift", "HEAD~1");
  git(here, "push", "-q", "origin", "drift");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.until(() => [...document.querySelectorAll('#sidebar [data-key="local"] .item')].some((r) => r.textContent.includes("drift")));
  // a colleague's push, not fetched here: the remote's branch is elsewhere now
  git(dir, "--git-dir", "origin.git", "update-ref", "refs/heads/drift", git(here, "rev-parse", "HEAD~2").trim());
  await k.menu('#sidebar [data-key="local"] .item', "drift");
  await k.click("#menu button", "Delete on origin");
  await k.click("#dialog button.primary");
  await toast("nothing was deleted");
  assert.match(git(dir, "ls-remote", "--heads", "origin.git"), /refs\/heads\/drift/);
  // an error stays until dismissed: it would cover the sidebar's last rows
  await k.click(".toast.err .x");
  git(dir, "--git-dir", "origin.git", "update-ref", "-d", "refs/heads/drift");
  git(here, "branch", "-D", "drift");
  git(here, "update-ref", "-d", "refs/remotes/origin/drift");
});

test("a stash applies from the sidebar, then is dropped", async () => {
  await k.click('#sidebar details[data-key="stashes"] > summary');
  await k.menu('#sidebar [data-key="stashes"] .item', "station search");
  await k.click("#menu button", "Apply");
  await k.until(() => document.querySelector('#unstaged .file[data-path="src/search.rs"]'));
  await k.menu('#sidebar [data-key="stashes"] .item', "station search");
  await k.click("#menu button", "Drop");
  await k.click("#dialog button.primary");
  await k.until(() => document.querySelector('#sidebar [data-key="stashes"] .n').textContent === "0");
});

test("a menu's own button closes it on a second click", async () => {
  await k.click("#pull-mode");
  await k.until(() => !document.getElementById("menu").hidden);
  await k.click("#pull-mode");
  await k.until(() => document.getElementById("menu").hidden);
});

test("the Local, Tags and Stashes sections' + create a branch and a tag on the checked out commit, and stash the changes under a message, closing a menu left open", async () => {
  const here = join(dir, "tidepool"), head = git(here, "rev-parse", "HEAD").trim(), stashes = git(here, "stash", "list");
  const plus = (key) => k.js((key) => document.querySelector(`#sidebar [data-key="${key}"] > summary .add`).click(), key);
  const name = async (n) => (await k.type("#dialog input", n), await k.click("#dialog button.primary"));
  try {
    // a branch's menu open: the + closes it, though it keeps its click from the fold
    await k.menu('#sidebar [data-key="local"] .item', "main");
    await plus("local");
    await k.until(() => !document.getElementById("dialog").hidden);
    assert.ok(await k.js(() => document.getElementById("menu").hidden));
    await name("plus-branch");
    await k.until(() => document.getElementById("branch").textContent === "plus-branch");
    await plus("tags");
    await name("plus-tag");
    await k.until(() => [...document.querySelectorAll("#graph .row .ref")].some((r) => r.textContent.includes("plus-tag")));
    assert.equal(git(here, "rev-parse", "plus-tag^{commit}").trim(), head);
    writeFileSync(join(here, "plus-note.txt"), "aside\n");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.until(() => document.querySelector('#unstaged .file[data-path="plus-note.txt"]'));
    await plus("stashes");
    await name("plus aside");
    await k.until(() => !document.querySelector('#unstaged .file[data-path="plus-note.txt"]'));
    assert.equal(git(here, "stash", "list").split("\n").length, stashes.split("\n").length + 1);
    assert.match(git(here, "stash", "list").split("\n")[0], /: plus aside$/);
  } finally {
    // the changes back, the demo's own among them
    if (git(here, "stash", "list") !== stashes) git(here, "stash", "pop", "-q");
    rmSync(join(here, "plus-note.txt"), { force: true });
    git(here, "checkout", "-q", "main");
    for (const [kind, n] of [["branch", "plus-branch"], ["tag", "plus-tag"]]) if (git(here, kind, "--list", n).trim()) git(here, kind, "-d", n);
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.until(() => document.getElementById("branch").textContent === "main");
  }
});

test("Discard hunk takes one change out of the working tree", async () => {
  await k.click('#unstaged .file[data-path="src/tide.rs"]');
  await k.until(() => document.querySelectorAll("#diff-editor .hunk-discard").length === 2);
  await k.click("#diff-editor .hunk-discard");
  const ask = await k.js(() => !document.getElementById("dialog").hidden);
  if (ask) await k.click("#dialog button.primary");
  await k.until(() => document.querySelectorAll("#diff-editor .hunk-discard").length === 1);
  await k.keys("");
});

test("Revert hunk on a commit puts the change back, unstaged", async () => {
  await k.click("#graph .row", "docs: chart Dover beside Brest");
  await k.click("#graph .row", "fix(tide): round heights to the centimetre");
  await k.click('#commit-files .file[data-path="src/tide.rs"]');
  await k.click("#diff-editor .hunk-revert");
  await toast("Reverted a hunk of tide.rs");
  assert.match(git(join(dir, "tidepool"), "diff", "--", "src/tide.rs"), /-.*\.round\(\)/);
  await k.keys("");
});

test("Undo takes a commit back to staged changes, Redo makes it again", async () => {
  await k.click("#graph .row", "// WIP");
  await k.click("#stage-all");
  await k.until(() => !document.querySelector("#unstaged .file"));
  await k.type("#summary", "feat: search stations");
  // clicked twice: the second click, while the commit runs, commits nothing more
  await k.js(() => [1, 2].forEach(() => document.querySelector("#commit-btn").click()));
  await k.until(() => document.querySelector("#graph .row.row-head")?.textContent.includes("feat: search stations"));
  await k.settle();
  assert.equal(await k.js(() => [...document.querySelectorAll(".toast.err b")].some((b) => b.textContent === "Commit failed")), false);
  await k.click("#undo");
  await k.until(() => !document.querySelector("#graph .row.row-head")?.textContent.includes("feat: search stations") && document.querySelector("#staged .file"));
  await k.click("#redo");
  await k.until(() => document.querySelector("#graph .row.row-head")?.textContent.includes("feat: search stations"));
});

test("Push sends main's commits; a colleague's commit comes back with Fetch and Pull", async () => {
  await k.click('[data-op="push"]');
  await k.until(() => !document.getElementById("ahead").textContent);
  const other = join(dir, "eve");
  git(dir, "clone", "-q", "origin.git", other);
  git(other, "commit", "-q", "--allow-empty", "-m", "chore: Eve was here");
  git(other, "push", "-q", "origin", "main");
  await k.click('[data-op="fetch"]');
  await k.until(() => document.getElementById("behind").textContent === "1");
  await k.click("#pull");
  await k.until(() => !document.getElementById("behind").textContent && document.querySelector("#graph .row.row-head")?.textContent.includes("chore: Eve was here"));
});

test("an empty commit, and two commits with the same files, say they have no changes", async () => {
  // Eve's commit, made with --allow-empty, has its parent's files
  await k.click("#graph .row", "chore: Eve was here");
  await k.until(() => document.querySelector("#commit-files .files-none")?.textContent === "No changes in this commit");
  await k.js(() => [...document.querySelectorAll("#graph .row")].find((r) => r.textContent.includes("feat: search stations")).dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true })));
  await k.until(() => document.querySelector("#commit-files .files-none")?.textContent === "No changes between these commits");
});

const refresh = () => k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));

test("a push refused as protected moves the commits to a new branch and pushes that one", async () => {
  const top = join(dir, "tidepool"), hook = join(dir, "origin.git", "hooks", "pre-receive");
  // as GitHub answers a push a ruleset refuses
  writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do [ "$ref" = refs/heads/main ] && { printf "error: GH013: Repository rule violations found for refs/heads/main.\\n\\n- Changes must be made through a pull request.\\n" >&2; exit 1; }; done\nexit 0\n', { mode: 0o755 });
  git(top, "commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "docs: note the datum");
  await refresh();
  await k.until(() => document.getElementById("branch").textContent === "main" && document.getElementById("ahead").textContent === "1");
  await k.click('[data-op="push"]');
  await k.until(() => !document.getElementById("banner").hidden && document.getElementById("banner").textContent.includes("main is protected on origin"));
  // the server's own words, to hover
  assert.match(await k.js(() => document.querySelector("#banner span").title), /GH013: Repository rule violations found for refs\/heads\/main\.[\s\S]*Changes must be made through a pull request/);
  // a commit since the refusal: the banner's commits are not all of them
  git(top, "commit", "-q", "--no-gpg-sign", "--allow-empty", "-m", "docs: note the tide");
  await refresh();
  await k.until(() => document.getElementById("ahead").textContent === "2");
  await k.click("#banner button.primary", "Move and push");
  await k.until(() => [...document.querySelectorAll("#toasts .toast.err pre")].some((p) => p.textContent.includes("main changed since its push was refused: push it again")));
  assert.ok(await k.js(() => document.getElementById("dialog").hidden));
  await k.click('[data-op="push"]');
  await k.until(() => !document.getElementById("banner").hidden && document.getElementById("banner").textContent.includes("Move your 2 commits"));
  await k.click("#banner button.primary", "Move and push");
  await k.until(() => document.querySelector("#dialog input")?.value === "docs-note-the-datum");
  await k.click("#dialog button.primary");
  await toast("Moved 2 commits to docs-note-the-datum and pushed it to origin. main is back at origin/main");
  assert.match(git(dir, "ls-remote", "--heads", "origin.git"), /refs\/heads\/docs-note-the-datum/);
  assert.equal(git(top, "rev-parse", "main"), git(top, "rev-parse", "origin/main"));
  rmSync(hook);
});

test("a branch not checked out pulls by fast-forward from its menu; its push, refused, offers a force push", async () => {
  const top = join(dir, "tidepool"), other = join(dir, "eve"), b = "feature/full-moon";
  const greyed = (label) => k.js((label) => [...document.querySelectorAll("#menu button.off")].find((e) => e.textContent === label)?.title ?? "", label);
  // a branch another worktree has is pulled there
  await k.menu('#sidebar [data-key="local"] .item', "feature/moon-phase");
  assert.match(await greyed("Pull"), /checked out in the worktree tidepool-moon/);
  await k.keys("\uE00C");
  git(other, "checkout", "-q", "-b", b);
  git(other, "commit", "-q", "--allow-empty", "-m", "feat: the full moon");
  git(other, "push", "-q", "origin", b);
  git(top, "fetch", "-q", "origin");
  git(top, "branch", "-q", "--track", b, `origin/${b}`);
  git(other, "commit", "-q", "--allow-empty", "-m", "feat: the full moon's tides");
  git(other, "push", "-q", "origin", b);
  await refresh();
  await k.menu('#sidebar [data-key="local"] .item', b);
  await k.click("#menu button", "Pull");
  await toast(`Pulled ${b}`);
  assert.equal(git(top, "rev-parse", b), git(other, "rev-parse", b));
  // rewritten here: it has a commit its upstream has not, and lacks one
  const rewritten = git(top, "commit-tree", "--no-gpg-sign", "-p", `${b}~1`, "-m", "feat: the moon rewritten", `${b}^{tree}`).trim();
  git(top, "update-ref", `refs/heads/${b}`, rewritten);
  await refresh();
  await k.menu('#sidebar [data-key="local"] .item', b);
  assert.match(await greyed("Pull"), /has commits that origin\/feature\/full-moon does not have/);
  await k.click("#menu button", "Push");
  await k.until((b) => !document.getElementById("banner").hidden && document.getElementById("banner").textContent.includes(`Push rejected: origin/${b} has 1 commit that ${b} does not have`), b);
  await k.click("#banner button.primary", "Force push");
  await toast(`Force pushed ${b}`);
  assert.match(git(dir, "ls-remote", "origin.git", `refs/heads/${b}`), new RegExp(`^${rewritten}`));
  // an upstream of another name, as a repo tool's branch started from origin/main: git refuses to push it, its menu sends it under its own name, main untouched
  const fix = "fix/tide-table", main = git(dir, "ls-remote", "origin.git", "refs/heads/main");
  git(top, "branch", "-q", "--track", fix, "origin/main");
  git(top, "update-ref", `refs/heads/${fix}`, git(top, "commit-tree", "--no-gpg-sign", "-p", fix, "-m", "fix: the tide table", `${fix}^{tree}`).trim());
  await refresh();
  await k.menu('#sidebar [data-key="local"] .item', fix);
  await k.click("#menu button", "Push");
  // its first push there makes the branch: asked first
  await k.click("#dialog button.primary", "Push");
  await toast(`Pushed ${fix}`);
  assert.equal(git(dir, "ls-remote", "origin.git", `refs/heads/${fix}`).split("\t")[0], git(top, "rev-parse", fix).trim());
  assert.equal(git(dir, "ls-remote", "origin.git", "refs/heads/main"), main);
  git(top, "push", "-q", "origin", "--delete", fix);
  // pushed to a fork of its own: git sends it there under its own name
  git(dir, "init", "-q", "--bare", "fork.git");
  git(top, "remote", "add", "fork", join(dir, "fork.git"));
  git(top, "config", `branch.${fix}.pushRemote`, "fork");
  await refresh();
  // one toast more than the push to origin's
  const pushes = () => k.js((fix) => [...document.querySelectorAll(".toast b")].filter((b) => b.textContent === `Pushed ${fix}`).length, fix);
  const before = await pushes();
  await k.menu('#sidebar [data-key="local"] .item', fix);
  await k.click("#menu button", "Push");
  await k.until(([fix, n]) => [...document.querySelectorAll(".toast b")].filter((b) => b.textContent === `Pushed ${fix}`).length > n, [fix, before]);
  assert.equal(git(dir, "ls-remote", "fork.git", `refs/heads/${fix}`).split("\t")[0], git(top, "rev-parse", fix).trim());
  git(top, "remote", "remove", "fork");
});

test("a branch with no upstream, rewritten, its push to where it went before refused, offers a force push there", async () => {
  const top = join(dir, "tidepool"), b = "lone-tide";
  git(top, "branch", "-q", b, "main");
  // pushed once without -u, then rebased: the remote has the old tip, the branch's reflog too
  git(top, "push", "-q", "origin", b);
  const rewritten = git(top, "commit-tree", "--no-gpg-sign", "-p", "main~1", "-m", "feat: the tide rewritten", "main^{tree}").trim();
  git(top, "update-ref", `refs/heads/${b}`, rewritten);
  try {
    await refresh();
    await k.menu('#sidebar [data-key="local"] .item', b);
    await k.click("#menu button", "Push");
    await k.until(() => document.querySelector("#banner select"));
    await k.click("#banner button.primary", "Push");
    await k.until((b) => !document.getElementById("banner").hidden && document.getElementById("banner").textContent.includes(`Push rejected: origin/${b} has commits that ${b} does not have`), b);
    await k.click("#banner button.primary", "Force push");
    await toast(`Force pushed ${b} to origin/${b}`);
    assert.match(git(dir, "ls-remote", "origin.git", `refs/heads/${b}`), new RegExp(`^${rewritten}`));
    assert.equal(git(top, "rev-parse", "--abbrev-ref", `${b}@{upstream}`).trim(), `origin/${b}`);
  } finally {
    git(top, "branch", "-q", "-D", b);
    git(top, "push", "-q", "origin", "--delete", b);
    await refresh();
  }
});

test("a commit's hooks are counted in their toast, one line each", async () => {
  const top = join(dir, "tidepool"), hook = join(top, ".git", "hooks", "pre-commit"), post = join(top, ".git", "hooks", "post-commit");
  // as pre-commit reports them; a post-commit hook's failure leaves the commit made
  writeFileSync(hook, "#!/bin/sh\necho 'trim trailing whitespace.................................................Passed'\necho 'check yaml...........................................(no files to check)Skipped'\n", { mode: 0o755 });
  writeFileSync(post, "#!/bin/sh\necho 'notify.................................................Failed'\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(top, "NOTES.md"), "hooks\n");
  await refresh();
  await k.click("#graph .row", "// WIP");
  await k.click("#stage-all");
  await k.until(() => !document.querySelector("#unstaged .file"));
  await k.type("#summary", "docs: notes");
  await k.click("#commit-btn");
  await toast("Hooks: 1 passed, 1 skipped");
  assert.equal(await k.js(() => [...document.querySelectorAll(".toast")].find((t) => t.textContent.includes("Hooks: ")).querySelector("pre").textContent), "✓ trim trailing whitespace\n– check yaml (skipped)");
  rmSync(hook);
  rmSync(post);
});

test("a commit its hooks refuse shows each failed hook first with its output, the others counted in one line, the full output a click away", async () => {
  const top = join(dir, "tidepool"), hook = join(top, ".git", "hooks", "pre-commit"), file = join(top, "REFUSED.md");
  // as pre-commit reports a failure
  const report = ["[WARNING] Unstaged files detected.", "trim trailing whitespace.................................................Passed", "check yaml...........................................(no files to check)Skipped", "flake8...................................................................Failed", "- hook id: flake8", "- exit code: 1", "", "tide.py:1:1: F401 'os' imported but unused"];
  writeFileSync(hook, `#!/bin/sh\n${report.map((l) => `printf '%s\\n' "${l}"`).join("\n")}\nexit 1\n`, { mode: 0o755 });
  writeFileSync(file, "refused\n");
  try {
    await refresh();
    await k.click("#graph .row", "// WIP");
    await k.click("#stage-all");
    await k.until(() => !document.querySelector("#unstaged .file"));
    await k.type("#summary", "docs: refused");
    await k.click("#commit-btn");
    const text = await k.until(() => [...document.querySelectorAll(".toast.err")].find((t) => t.querySelector("b").textContent === "Commit failed")?.querySelector("pre").textContent);
    assert.ok(text.startsWith("✗ flake8\n- exit code: 1\n\ntide.py:1:1: F401 'os' imported but unused\n\n✓ 1 passed, 1 skipped"), text);
    assert.ok(!/Unstaged files|hook id|\.{3}/.test(text), text);
    // the report as pre-commit wrote it, in a dialog
    await k.click(".toast.err button", "Full output");
    const full = await k.until(() => document.querySelector("#dialog:not([hidden]) .dlg-output")?.textContent);
    assert.ok(full.includes(report.join("\n")), full);
  } finally {
    await k.js(() => document.querySelector("#dialog:not([hidden]) .dlg-head .x")?.click());
    rmSync(hook);
    git(top, "reset", "-q", "--", "REFUSED.md");
    rmSync(file);
    await k.js(() => (document.getElementById("summary").value = ""));
    await refresh();
  }
});

test("Push to sends a branch to another remote from now on under its own name, or once under another, its upstream kept; its row, Push's tooltip and toast name where it goes", async () => {
  const top = join(dir, "tidepool"), fork = join(dir, "fork.push.git"), b = "reef-fork";
  const f5 = () => k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  // the banner from the branch's menu, on the remote "mine"
  const pushTo = async (b) => {
    await k.menu('#sidebar [data-key="local"] .item', b);
    await k.click("#menu button", "Push to…");
    await k.until(() => document.querySelector("#banner select"));
    await k.js(() => (document.querySelector("#banner select").value = "mine"));
  };
  git(dir, "init", "-q", "--bare", fork);
  git(top, "remote", "add", "mine", fork);
  git(top, "branch", "-q", "--track", b, "origin/main");
  try {
    await f5();
    await pushTo(b);
    // another name: pushed once
    await k.js(() => (document.querySelector("#banner input").value = "reef-copy"));
    await k.click("#banner button.primary");
    await toast(`Pushed ${b} to mine/reef-copy`);
    assert.match(git(dir, "--git-dir", fork, "branch", "--list"), /reef-copy/);
    assert.throws(() => git(top, "config", `branch.${b}.pushRemote`));
    // its own name: from now on
    await pushTo(b);
    await k.click("#banner button.primary");
    // a toast's title whole, and its body: the toasts before may end the same way
    const told = (title, body = "") => k.until(([title, body]) => [...document.querySelectorAll(".toast")].filter((t) => t.querySelector("b")?.textContent === title && t.textContent.includes(body)).length, [title, body]);
    await told(`Pushed ${b} to mine/${b}`, "Later pushes of this branch also go to mine");
    assert.equal(git(top, "config", `branch.${b}.pushRemote`).trim(), "mine");
    assert.equal(git(top, "rev-parse", "--abbrev-ref", `${b}@{upstream}`).trim(), "origin/main");
    // with two remotes or more, every row says where it pushes, in the sidebar's grey, the tooltip in full
    const hint = (b) => k.js((b) => [...document.querySelectorAll('#sidebar [data-key="local"] .item')].find((r) => r.querySelector(".label").textContent === b)?.querySelector(".push-to")?.textContent, b);
    await k.until((b) => [...document.querySelectorAll('#sidebar [data-key="local"] .item')].find((r) => r.querySelector(".label").textContent === b)?.querySelector(".push-to")?.textContent === "→ mine", b);
    assert.equal(await hint("main"), "→ origin");
    assert.equal(await k.js(() => getComputedStyle(document.querySelector("#sidebar .push-to")).color), await k.js(() => getComputedStyle(document.querySelector("#sidebar details details summary .n")).color));
    assert.match(await k.js((b) => [...document.querySelectorAll('#sidebar [data-key="local"] .item')].find((r) => r.querySelector(".label").textContent === b).title, b), /Pulls from origin\/main\nPushes to mine\/reef-fork/);
    // checked out, a new commit: Push sends it to mine, its toast says so
    git(top, "checkout", "-q", b);
    git(top, "commit", "-q", "--allow-empty", "-m", "chore: for the fork");
    await f5();
    await k.until((b) => document.getElementById("branch").textContent === b, b);
    assert.equal(await k.js(() => document.getElementById("push").title), `Push to mine/${b}`);
    const before = await told(`Pushed ${b} to mine/${b}`);
    await k.click('[data-op="push"]');
    await k.until(([title, n]) => [...document.querySelectorAll(".toast b")].filter((e) => e.textContent === title).length > n, [`Pushed ${b} to mine/${b}`, before]);
    assert.equal(git(dir, "--git-dir", fork, "rev-parse", b).trim(), git(top, "rev-parse", b).trim());
    // a branch with no upstream: pushed under its name all the same, marked, git's push remote set
    git(top, "branch", "-q", "lone-fork", "main");
    await f5();
    await pushTo("lone-fork");
    await k.click("#banner button.primary");
    await told("Pushed lone-fork to mine/lone-fork", "Later pushes of this branch also go to mine");
    assert.equal(git(top, "config", "branch.lone-fork.pushRemote").trim(), "mine");
    await k.until(() => [...document.querySelectorAll('#sidebar [data-key="local"] .item')].find((r) => r.querySelector(".label").textContent === "lone-fork")?.querySelector(".push-to")?.textContent === "→ mine");
    // its upstream's own remote under another name than its upstream's: pushed there, not refused as having nowhere to go
    git(top, "branch", "-q", "--track", "solo-track", "origin/main");
    await f5();
    await pushTo("solo-track");
    await k.js(() => (document.querySelector("#banner select").value = "origin"));
    await k.click("#banner button.primary");
    await told("Pushed solo-track to origin/solo-track", "Later pushes of this branch also go to origin");
  } finally {
    git(top, "checkout", "-q", "main");
    git(top, "branch", "-q", "-D", b);
    if (git(top, "branch", "--list", "lone-fork").trim()) git(top, "branch", "-q", "-D", "lone-fork");
    if (git(top, "branch", "--list", "solo-track").trim()) git(top, "branch", "-q", "-D", "solo-track");
    if (git(top, "ls-remote", "--heads", "origin", "solo-track").trim()) git(top, "push", "-q", "origin", "--delete", "solo-track");
    git(top, "remote", "remove", "mine");
    rmSync(fork, { recursive: true, force: true });
    await f5();
    await k.until(() => document.getElementById("branch").textContent === "main");
  }
});

test("a remote ref of no remote, on a commit of its own, is labelled and its menu deletes it; the repo tool's m/ has no label", async () => {
  const top = join(dir, "tidepool"), ref = "refs/remotes/pr/7";
  // a pull request head fetched by hand, and the repo tool's m/main of a manifest pinned to a commit
  const head = git(top, "commit-tree", "-p", "HEAD", "-m", "docs: fetched head", "HEAD^{tree}").trim();
  git(top, "update-ref", ref, head);
  git(top, "update-ref", "refs/remotes/m/main", "HEAD");
  try {
    await refresh();
    await k.menu("#graph .ref.stray", "pr/7");
    assert.ok(!(await k.js(() => [...document.querySelectorAll("#graph .ref")].some((r) => r.textContent.includes("m/main")))));
    await k.click("#menu button", "Delete ref");
    await k.click("#dialog button.primary");
    await k.until(() => ![...document.querySelectorAll("#graph .row")].some((r) => r.textContent.includes("docs: fetched head")));
    assert.equal(git(top, "for-each-ref", ref), "");
  } finally {
    git(top, "update-ref", "-d", ref);
    git(top, "update-ref", "-d", "refs/remotes/m/main");
    await refresh();
  }
});
