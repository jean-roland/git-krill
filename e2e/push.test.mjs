// A branch whose upstream has another name, as the repo tool's `repo start` makes them: pushed under its own name, Push counting against that.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { launch, repo } from "./driver.mjs";

let k, dir;
const git = (...args) => execFileSync("git", args, { cwd: dir }).toString().trim();
before(async () => {
  dir = repo(({ dir, git, commit, write }) => {
    const remote = join(dir, "..", "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    write("a.md", "a\n");
    git("add", ".");
    commit("a");
    git("remote", "add", "origin", remote);
    git("push", "-q", "origin", "main");
    // as `repo start` makes it: a topic branch following main
    git("checkout", "-q", "-b", "topic", "--track", "origin/main");
    write("b.md", "b\n");
    git("add", ".");
    commit("b");
  });
  k = await launch(dir);
});
after(() => k?.quit());

test("a branch following another name, as a repo tool's, pushes under its own name, its upstream kept, Push counting what that lacks", async () => {
  // never pushed: what the push sends
  assert.equal(await k.until(() => document.getElementById("ahead").textContent), "1");
  assert.equal(await k.js(() => document.getElementById("push").title), "Push to origin/topic");
  // its first push there makes the branch: asked first
  await k.click('[data-op="push"]');
  assert.equal(await k.until(() => !document.getElementById("dialog").hidden && document.querySelector("#dialog .dlg-head b")?.textContent), "Push topic to origin/topic?");
  await k.click("#dialog button.primary", "Push");
  await k.until(() => document.getElementById("ahead").textContent === "");
  assert.equal(git("ls-remote", "origin", "refs/heads/topic").split("\t")[0], git("rev-parse", "topic"));
  assert.equal(git("rev-parse", "--abbrev-ref", "topic@{upstream}"), "origin/main");
});

test("a remote whose push refspec decides, as a review server's refs/for/<branch>, gets git's own push", async () => {
  git("config", "remote.origin.push", "refs/heads/*:refs/for/*");
  git("checkout", "-q", "-b", "review", "--track", "origin/main");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.until(() => document.getElementById("branch").textContent === "review");
  await k.click('[data-op="push"]');
  // up for review, not on main yet: its count against main stays
  for (let i = 0; i < 100 && !git("ls-remote", "origin", "refs/for/review"); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(await k.js(() => document.getElementById("dialog").hidden));
  assert.equal(git("ls-remote", "origin", "refs/for/review").split("\t")[0], git("rev-parse", "review"));
  assert.equal(git("ls-remote", "origin", "refs/heads/review"), "");
});
