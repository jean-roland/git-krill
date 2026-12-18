// The getting started guide's clips, docs/guide/<scene>.{mp4,jpg}, recorded from the demo repositories: node e2e/guide.mjs [scene...]
// Needs what the e2e tests need, its display one ffmpeg can grab (Xvfb), and ffmpeg. Each scene ends where it started: its clip loops.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demo, suffix } from "./driver.mjs";
import { REST, click, dblclick, drawPointer, encode, glide, k, menu, record, shiftClick, sleep, start, to, type } from "./record.mjs";

const out = new URL("../docs/guide/", import.meta.url).pathname;

/** git status, git add -p, git commit: a hunk staged, then a single line, committed, all undone. */
async function commit() {
  await k.js(() => localStorage.setItem("diff-mode", "hunk"));
  await sleep(600);
  await click('#unstaged .file[data-path="src/tide.rs"]');
  await k.until(() => document.querySelector("#diff-editor .hunk-bar button.hunk-stage"));
  await sleep(900);
  await click("#diff-editor .hunk-bar button.hunk-stage");
  await k.until(() => document.querySelector('#staged .file[data-path="src/tide.rs"]'));
  await sleep(700);
  // a line of the hunk left: its + shows on a hover
  await to("#diff-editor .editor.modified .view-overlays .line-insert");
  await sleep(400);
  await click("#diff-editor .line-act");
  await sleep(900);
  await click("#summary");
  await type("fix(tide): round to the centimetre");
  await sleep(300);
  await click("#commit-btn");
  await k.until(() => document.querySelector("#graph .row.row-head")?.textContent.includes("round to the centimetre"));
  await k.until(() => document.getElementById("diff").hidden);
  await sleep(1200);
  await click("#undo");
  await k.until(() => !document.querySelector("#graph .row.row-head")?.textContent.includes("round to the centimetre"));
  await sleep(600);
  await click("#unstage-all");
  await k.until(() => !document.querySelector("#staged .file"));
  await sleep(300);
  await glide(REST.x, REST.y);
  await k.settle();
}

const escape = () => k.keys("\uE00C");
// back on the WIP row, the pointer at rest: where every scene starts
async function home() {
  await click("#graph .row", "WIP");
  await sleep(300);
  await glide(REST.x, REST.y);
  await k.settle();
}

/** git log --graph, git show, git log --grep: a commit's files, one's diff side by side, then the graph searched. */
async function history() {
  await k.js(() => localStorage.setItem("diff-mode", "hunk"));
  await sleep(600);
  await click("#graph .row", "feat(cli): --days to print several days");
  await k.until(() => document.querySelector("#commit-files .file"));
  await sleep(900);
  await click("#commit-files .file");
  await k.until(() => !document.getElementById("diff").hidden);
  await sleep(1200);
  await click('[data-mode="split"]');
  await sleep(1500);
  await click('[data-mode="hunk"]');
  await sleep(500);
  await click("#diff-close");
  await k.until(() => document.getElementById("diff").hidden);
  await sleep(500);
  await click("#find-open");
  await type("moon");
  await sleep(1500);
  await click("#find-close");
  await sleep(400);
  await home();
}

/** git switch -c, git switch, git merge, git branch -d: a branch made and checked out, the merge menu, back on main, the branch deleted. */
async function branches() {
  await sleep(600);
  await click('#sidebar [data-key="local"] > summary .add');
  await k.until(() => document.querySelector("#dialog input"));
  await type("feature/tide-colours");
  await sleep(300);
  await click("#dialog button", "Create");
  await k.until(() => document.getElementById("branch").textContent.includes("tide-colours"));
  await sleep(1200);
  await menu('#sidebar [data-key="local"] .item', "feature/moon-phase");
  await sleep(1600);
  await escape();
  await sleep(400);
  await dblclick('#sidebar [data-key="local"] .item', "main");
  await k.until(() => document.getElementById("branch").textContent.trim() === "main");
  await sleep(900);
  await menu('#sidebar [data-key="local"] .item', "feature/tide-colours");
  await sleep(500);
  await click("#menu button", "Delete local");
  await k.until(() => document.querySelector("#dialog button.primary"));
  await sleep(400);
  await click("#dialog button.primary");
  await k.until(() => ![...document.querySelectorAll('#sidebar [data-key="local"] .item')].some((i) => i.textContent.includes("tide-colours")));
  await sleep(400);
  await home();
}

/** git stash, git stash pop: the changes put aside, their stash in the graph, popped back. */
async function stash() {
  await sleep(600);
  await click("#stash");
  await k.until(() => !document.querySelector("#unstaged .file"));
  await sleep(1800);
  await click('button.tool[data-op="stash-pop"]');
  await k.until(() => document.querySelector('#unstaged .file[data-path="src/tide.rs"]'));
  await sleep(1200);
  await home();
}

/** git fetch, git pull --rebase, git push: a colleague's commit fetched, main rebased onto it, then pushed. */
async function sync() {
  await k.js(() => localStorage.setItem("pull-mode", "rebase"));
  await sleep(600);
  await click('[data-op="fetch"]');
  await k.until(() => document.getElementById("behind").textContent === "1");
  await sleep(1500);
  await click("#pull");
  await k.until(() => document.getElementById("behind").textContent === "");
  await sleep(1500);
  await click("#push");
  await k.until(() => document.getElementById("ahead").textContent === "");
  await sleep(1500);
  await glide(REST.x, REST.y);
  await k.settle();
}
// a colleague's commit on `repo`'s origin, for Fetch to find: a push cannot be taken back, the scene runs once
async function colleaguePushes(repo) {
  // upstream is a made-up server: fetching all remotes skips it
  execFileSync("git", ["-C", repo, "config", "remote.upstream.skipFetchAll", "true"]);
  const origin = execFileSync("git", ["-C", repo, "remote", "get-url", "origin"]).toString().trim();
  const clone = mkdtempSync(join(tmpdir(), "krill-colleague-"));
  const git = (...args) => execFileSync("git", ["-C", clone, "-c", "user.name=Chloé Martin", "-c", "user.email=chloe@example.com", "-c", "commit.gpgSign=false", ...args], { stdio: "ignore" });
  execFileSync("git", ["clone", "-q", origin, clone], { stdio: "ignore" });
  appendFileSync(join(clone, "README.md"), "\nSaint-Malo has the largest tides in Europe.\n");
  git("commit", "-q", "-am", "docs: Saint-Malo in the README");
  git("push", "-q", "origin", "main");
  await glide(REST.x, REST.y);
  await k.settle();
}

/** git rebase -i: the two newest commits squashed into the one under them, the rebase undone. */
async function rebase() {
  await sleep(600);
  await menu("#graph .row", "chore: release 0.2.0");
  await sleep(500);
  await click("#menu button", "Interactive rebase");
  await k.until(() => !document.getElementById("rebase").hidden);
  await sleep(900);
  await click("#rebase-rows .rb-row", "feat(cli): --days");
  await shiftClick("#rebase-rows .rb-row", "move to the 2024 edition");
  await sleep(400);
  await menu("#rebase-rows .rb-row", "move to the 2024 edition");
  await sleep(500);
  await click("#menu button", "Squash 2 commits");
  await sleep(1000);
  await click("#rebase-start");
  // squashed into the commit under them
  await k.until(() => document.getElementById("rebase").hidden && document.querySelector("#graph .row.row-head")?.textContent.includes("one file per region"));
  await sleep(1500);
  await click("#undo");
  await k.until(() => !document.querySelector("#graph .row.row-head")?.textContent.includes("one file per region"));
  await sleep(600);
  await home();
}

/** A merge stopped on a conflict: its file in the merge tool, both sides picked, saved, the merge committed. */
async function conflict() {
  await sleep(600);
  await click("#unstaged .file");
  await k.until(() => !document.getElementById("merge").hidden && document.getElementById("m-count").textContent);
  await sleep(1500);
  await click("#m-all-a");
  await sleep(700);
  await click("#m-all-b");
  await sleep(1500);
  await click("#m-save");
  await k.until(() => document.getElementById("merge").hidden && !document.querySelector("#unstaged .file"));
  await sleep(900);
  await click("#op-continue", "Commit and merge");
  await k.until(() => document.getElementById("opstate").hidden && document.querySelector("#graph .row.row-head")?.textContent.includes("Merge"));
  await sleep(1500);
}
// Monaco loaded, the merge tool once open: a merge commit cannot be undone, the scene runs once
async function openMerge() {
  await click("#unstaged .file");
  await k.until(() => !document.getElementById("merge").hidden && document.getElementById("m-count").textContent);
  await click("#m-close");
  await k.until(() => document.getElementById("merge").hidden);
  await glide(REST.x, REST.y);
  await k.settle();
}

/** git log -p -- <file>, git blame: a file's past versions stepped through, blame on. */
async function blame() {
  await sleep(600);
  await click("#graph .row", "docs: --json in the README");
  await k.until(() => document.querySelector('#commit-files .file[data-path="README.md"]'));
  await sleep(500);
  await click('#commit-files .file[data-path="README.md"]');
  await k.until(() => !document.getElementById("diff").hidden);
  await sleep(900);
  await click("#diff-history");
  await k.until(() => !document.getElementById("hist").hidden && document.querySelector("#hist-list .hist-row"));
  await sleep(1200);
  await click("#hist-list .hist-row", "docs: add a README");
  await sleep(1200);
  await click("#hist-blame");
  await sleep(2000);
  await click("#hist-blame");
  await sleep(300);
  await click("#hist-close");
  await k.until(() => document.getElementById("hist").hidden);
  await sleep(300);
  await click("#diff-close");
  await k.until(() => document.getElementById("diff").hidden);
  await home();
}

// each scene's repository, under the demo folder, its poster's time in s, and its warm-up when it cannot run twice
const SCENES = {
  commit: { repo: "tidepool", scene: commit, poster: 6 },
  history: { repo: "tidepool", scene: history, poster: 4.5 },
  branches: { repo: "tidepool", scene: branches, poster: 7.5 },
  stash: { repo: "tidepool", scene: stash, poster: 3.5 },
  sync: { repo: "tidepool", scene: sync, poster: 3, warm: colleaguePushes },
  rebase: { repo: "tidepool", scene: rebase, poster: 7 },
  conflict: { repo: "conflict/tidepool", scene: conflict, poster: 4, warm: openMerge },
  blame: { repo: "tidepool", scene: blame, poster: 11 },
};
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SCENES);
mkdirSync(out, { recursive: true });
for (const name of names) {
  const { repo, scene, poster, warm } = SCENES[name];
  const path = `${demo()}/${repo}`;
  await start(path);
  let raw;
  try {
    await drawPointer();
    raw = await record(`guide-${name}`, scene, warm && (() => warm(path)));
  } finally {
    await k.quit();
  }
  encode(raw, "-vf", "scale=1280:-2", "-c:v", "libx264", "-crf", "26", "-pix_fmt", "yuv420p", "-movflags", "+faststart", `${out}${name}${suffix}.mp4`);
  encode(raw, "-ss", String(poster), "-frames:v", "1", "-vf", "scale=1280:-2", "-q:v", "3", `${out}${name}${suffix}.jpg`);
}
