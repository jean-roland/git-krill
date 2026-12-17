// The open repository: shared state, git ops, refresh, undo, pull/push, tabs and the home screen.
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { repoName } from "./core.js";
import { $, COLORS, ICONS, MenuItem, SANTA_HAT, ask, basename, colorIndex, copy, dialog, h, hideBanner, hideDialog, hint, ico, input, isDecember, mod, noGit, pickDir, pickDirs, plural, popup, say, short, showBanner, showDialog, showMenu, store, svg, toast, warnOnce } from "./ui";
import { cancelOpen, closeHistory, closeMerge, closeResolvedMerge, confirmDrop, diffFile, hist, openRow, reloadDiff, reloadHistory } from "./diff";
import { conflictCount, getMsg, panelData, renderPanel, setMsg } from "./panel";
import { loadProjects, offerGone, offerMove, offerUncommit, stepBack, paintSelection, paintWipRow, renderGraph, renderSide, resetGraph, showRow } from "./graph";
import { dropTerm, showTerm } from "./terminal";
import { closePr, loadPrs, paintPrBar } from "./pr";
import { renderSettings, rerereTip } from "./settings";
import krill from "../src-tauri/icons/32x32.png";

// lfs: git-lfs stores it
// sub: in a commit, whether git recorded a submodule there; the work tree asks today's list
// ofEditStop: listed unchanged as a file of the commit a rebase stopped at to edit (see renderWip)
export type Change = { path: string; old: string | null; code: string; conflict?: string; lfs?: boolean; sub?: boolean; ofEditStop?: boolean };
type OpInfo = { state: string; current: string; incoming: string; currentCommit: string; incomingCommit: string; step: string; message: string; editing: boolean };
export type Commit = { hash: string; parents: string[]; author: string; time: number; refs: string[]; subject: string; body: string };
export type Status = { branch: string; state: string; ahead: number | null; behind: number | null; staged: Change[]; unstaged: Change[] };
// push: where a push sends a local branch, "<remote>/<name there>"; empty for none
type Ref = { name: string; hash: string; upstream: string; track: string; push: string };
export type Stash = { name: string; hash: string; parents: string[]; subject: string };
export type Worktree = { path: string; head: string; branch: string; locked: boolean; prunable: boolean };
// head: the commit checked out in it, empty when not initialized
export type Submodule = { name: string; path: string; url: string; recorded: string; head: string; modified: boolean; untracked: boolean; ahead: number | null; behind: number | null };
type Refs = { refs: Ref[]; strays: string[]; stashes: Stash[]; remotes: string[]; worktrees: Worktree[]; submodules: Submodule[]; superproject: string; repoTop: string; lfs: boolean; lfsProblem: string };
// large: too big to load unasked, its size in bytes
// lfs: a git-lfs pointer in git, "here" when its object was read instead, "missing" when it is not downloaded
export type Blob = { text: string; exists: boolean; binary: boolean; large: number | null; lfs: "" | "here" | "missing" };
// what: the menu's name for it, the commit made or where HEAD went; files: a discard's, each path with its work tree text before and after (null: no file)
// stash: a stash applied with conflicts, [its hash, the index tree before, the print of its files after]
// refs: the branches a history rewrite moved, [full name, hash before, hash after], "" for none: walked back all at once
type UndoStep = { op: string; what: string; branch: [string, string]; head: [string, string]; files?: [string, string | null, string | null][]; stash?: [string, string, string]; refs?: [string, string, string][] };
// limit: how many commits the graph loads, raised by "Load more"
// parent: what this tab steps back to, the main checkout of a worktree or the repository a submodule was opened from in it; one level only
// settings: the Settings tab, which has no repository either; back: the tab as it was before stepping into a worktree or submodule
// side-by-side tabs behind one chip: an empty name shows a dot, color indexes TAB_COLORS, folded hides the tabs
// last: its tab shown last, which a click on its folded chip opens; null, or gone from it since: its first tab
export type TabGroup = { name: string; color: number; folded: boolean; last: Tab | null };
export type Tab = { repo: string; parent: string; selected: string[]; msg: string; scroll: number; undo: UndoStep[]; redo: UndoStep[]; worktree: boolean; limit: number; settings: boolean; group: TabGroup | null; back?: Tab };
export const LOG_LIMIT = 3000;
// ops that move HEAD, walked back with a reset or a checkout
const UNDOABLE = new Set([
  "commit", "amend", "reword", "checkout", "merge", "merge-ff", "rebase", "rebase-interactive", "cherry-pick", "pull",
  "branch-create", "checkout-reset", "pr-checkout", "reset-soft", "reset-mixed", "reset-hard", "revert",
  "working-set-start", "working-set-add", "working-set-remove", "commit-to", "amend-into", "amend-files-into", "reword-into", "uncommit",
]);
// ops that make commits again further down the history: their branches all move, HEAD's among them
const REWRITES = new Set(["commit-to", "amend-into", "amend-files-into", "reword-into", "uncommit"]);
// how a rewrite's output ends: the line listing what it moved, see working_set.rs MOVED
const MOVED = "krill moved ";
const KEEP_INDEX = new Set(["commit", "amend", "reword", "reset-soft", "reset-mixed"]);
// ops named in the Undo menu by the commit they made
const MAKE_COMMIT = new Set(["commit", "amend", "reword", "revert", "cherry-pick"]);
// an op's name in its failure's title, where its own name is not words
const FAIL_NAMES: Record<string, string> = { "push-upstream": "Push", "rebase-interactive": "Interactive rebase", "merge-ff": "Fast-forward", "push-branch": "Push", "push-branch-force": "Force push", "push-branch-upstream": "Push", "push-branch-to": "Push", "push-branch-remote": "Push", "push-branch-upstream-force": "Force push", "push-branch-to-force": "Force push", "push-branch-remote-force": "Force push", "pull-branch": "Pull", "working-set-start": "Starting the working set", "working-set-add": "Adding to the working set", "working-set-remove": "Removing from the working set", "commit-to": "Commit", "amend-into": "Amend", "amend-files-into": "Amend", "reword-into": "Reword", uncommit: "Uncommit" };
// ops whose result is on a remote or gone from view: a toast confirms them, from (arg, arg2, branch, where its push goes)
const DONE: Record<string, (arg: string, arg2: string, branch: string, pushedTo: string) => string> = {
  push: (_a, _b, branch, pushedTo) => `Pushed ${branch} to ${pushedTo}`,
  // a branch named: where it went is git's own line under the title
  "push-branch": (b) => `Pushed ${b}`,
  "push-branch-force": (b) => `Force pushed ${b}`,
  "push-branch-upstream": (remote, spec) => `Pushed ${spec.replace(":", ` to ${remote}/`)}`,
  "push-branch-to": (remote, spec) => `Pushed ${spec.replace(":", ` to ${remote}/`)}`,
  "push-branch-remote": (remote, b) => `Pushed ${b} to ${remote}/${b}`,
  "push-branch-upstream-force": (remote, spec) => `Force pushed ${spec.replace(":", ` to ${remote}/`)}`,
  "push-branch-to-force": (remote, spec) => `Force pushed ${spec.replace(":", ` to ${remote}/`)}`,
  "push-branch-remote-force": (remote, b) => `Force pushed ${b} to ${remote}/${b}`,
  "pull-branch": (b) => `Pulled ${b}`,
  "push-upstream": (remote, name, branch) => `Pushed ${branch} to ${remote}/${name}`,
  "push-delete": (remote, name) => `Deleted ${name.replace(/:.*/, "").replace(/^refs\/tags\//, "tag ").replace(/^refs\/heads\//, "branch ")} on ${remote}`,
  "tag-push": (remote, name) => `Pushed tag ${name} to ${remote}`,
  "tag-delete": (name) => `Deleted tag ${name}`,
  "stray-delete": (ref) => `Deleted ref ${ref.slice("refs/remotes/".length)}`,
  "tag-rename": (name, to) => `Renamed tag ${name} to ${JSON.parse(to)[0]}`,
  "branch-delete": (name) => `Deleted branch ${name}`,
  "branch-force-delete": (name) => `Deleted branch ${name}`,
  "branches-delete": (names) => `Deleted the branches ${names.split("\0").join(", ")}`,
  "worktree-add": (path, branch) => `Created worktree ${basename(path)} on ${branch}`,
  "worktree-add-new": (path, spec) => `Created worktree ${basename(path)} on the new branch ${JSON.parse(spec)[0]}`,
  "worktree-remove": (path) => `Removed worktree ${basename(path)}`,
  "worktree-force-remove": (path) => `Removed worktree ${basename(path)}`,
  "worktree-prune": () => "Pruned the worktrees whose folders no longer exist",
  "worktree-swap": (path, theirs, mine) => `Swapped branches: ${theirs} is now here and ${mine} is in the worktree ${basename(path)}`,
  "lfs-pull": () => "Pulled the LFS files",
  "lfs-fetch": () => "Downloaded the LFS files",
  "lfs-prune": () => "Pruned the LFS files",
  "submodule-add": (_url, path) => `Added submodule ${path}. Commit to record it.`,
  "remote-remove": (name) => `Removed remote ${name}`,
};
// lib.rs restore_autostash's line when the changes kept aside would come back with conflicts
const KEPT = "krill: changes kept in the stash";
// what to do when git-lfs cannot serve a repository that uses it, by refs' lfsProblem
const LFS_PROBLEMS: Record<string, string> = {
  missing: "git-lfs is not installed, so its large files show as small pointer files. Install git-lfs, run `git lfs install` once, then use Pull LFS files.",
  unset: "git-lfs is installed but not set up. Run `git lfs install` once, then use Pull LFS files.",
};
// the chip's short take on LFS_PROBLEMS; git-lfs is looked for once per run
const LFS_CHIP_TIPS: Record<string, string> = {
  missing: "This file uses Git LFS, which is not installed. Install it and restart Git Krill.",
  unset: "This file uses Git LFS, which is not set up. Run `git lfs install` once.",
};
/** A chip marking a file git-lfs stores: struck out in red while git-lfs cannot serve the repository. */
export function lfsChip() {
  const why = LFS_CHIP_TIPS[refs.lfsProblem];
  return h("small", { className: why ? "lfs broken" : "lfs", textContent: "LFS", title: why ?? "Stored with Git LFS" });
}
// what may change the remotes' tags, or the list of them
// a push refused for the branch itself: GitHub's protection and rulesets, GitLab, Bitbucket
const PROTECTED = /GH006|Changes must be made through a pull request|protected branch|can only be modified through pull requests/i;
const NET_OPS = new Set(["fetch", "fetch-remote", "remote-add", "remote-remove", "push-branch-to", "push-branch-remote", "push-branch-upstream-force", "push-branch-to-force", "push-branch-remote-force", "pr-checkout", "pull", "push", "push-upstream", "push-branch", "push-branch-force", "push-branch-upstream", "pull-branch", "tag-push", "push-delete", "tag-rename"]);
// how Pull reconciles a diverged branch, by git_op's pull argument
const PULLS: Record<string, string> = { "": "fast-forward if possible", "ff-only": "fast-forward only", rebase: "rebase" };
const STASHES: Record<string, string> = { "": "right away", ask: "ask for a message first" };

export let tabs: Tab[] = [];
export let active = 0;
export let repo = "";
export let commits: Commit[] = [];
export let status: Status | null = null;
export let refs: Refs = { refs: [], strays: [], stashes: [], remotes: [], worktrees: [], submodules: [], superproject: "", repoTop: "", lfs: false, lfsProblem: "" };
// the picked graph rows ("WIP" or hashes), where a Shift range starts, whether it is one, or the stash shown instead
// held: WIP clicked, kept even with nothing to commit (its All files); never picked empty otherwise
// pr: the pull request whose files the panel lists, from `base`, where it left its base branch, to its head commit `hash`
export const selection = { hashes: ["WIP"], anchor: "", isRange: false, stash: null as Stash | null, held: false, pr: null as { number: number; hash: string; base: string; title: string } | null };
// the next refresh scrolls the pick into view: it moved on its own
let reveal = false;
// ops whose changes land in WIP: it is picked before they run
const TO_WIP = new Set(["reset-soft", "reset-mixed", "stash-apply", "stash-pop"]);
// ops that take changes out of WIP: run from it, it stays shown
const EMPTY_WIP = new Set(["stash-push", "stash-files", "discard", "clean", "discard-staged", "discard-all", "submodule-discard"]);

/** Pick WIP before an op whose changes land there; its refresh moves on to HEAD if none are left. */
function pickWip() {
  selection.stash = null;
  // an op's landing, not a click: an empty WIP still goes to HEAD
  selection.held = false;
  selection.hashes = [(selection.anchor = "WIP")];
  selection.isRange = false;
  reveal = true;
}
// the merge, rebase... in progress, and the step whose message the commit box holds
export let opInfo: OpInfo | null = null;
// by repository, the rebase step it was last seen stopped at to edit, "" for none: WIP is picked once per stop
const editStops = new Map<string, string>();
let opStep = "";
let graphKey = "", sideKey = "", panelKey = "";
export const headHash = () => commits.find(isHead)?.hash ?? "";
// HEAD's subject when it is a working set commit, several branches merged to work on at once: see working_set.rs
export const WORKING_SET = "krill working set";
export const onWorkingSet = () => commits.find(isHead)?.subject === WORKING_SET;
// on a working set, the branches a commit may go to, its own first: see working_set_branches
export let setBranches: string[] = [];

// KRILL_TRACE set: the window's calls, refreshes and operations are timed into its file too
let tracing = false;
invoke<boolean>("tracing").then((on) => (tracing = on), () => {});
const ms = (since: number) => `${String(Math.round(performance.now() - since)).padStart(6)}ms`;
const trace = (line: string) => void (tracing && invoke("trace_line", { line }).catch(() => {}));

let pending = 0;
let slow = 0;
/** Invoke `cmd` on the tab's repo; `quiet` for calls the user did not start or that show their own spinner. */
export function run<T>(cmd: string, args: Record<string, unknown> = {}, quiet = false) {
  const started = performance.now();
  const call = invoke<T>(cmd, { repo, ...args }).finally(() => tracing && trace(`${ms(started)} call ${cmd}`));
  return quiet ? call : busy(call);
}

/** Work under the spinning pointer and the sweep bar while it runs past 300 ms: a quick stage does not flicker them. */
export function busy<T>(work: Promise<T>) {
  if (!pending++) slow = setTimeout(() => document.body.classList.add("slow"), 300);
  // a task later: the refresh an op chains on is out by then, no gap between them
  return work.finally(() => setTimeout(() => --pending || (clearTimeout(slow), document.body.classList.remove("slow"))));
}

// a commit never changes: the last answer per command about one is kept
const fixed = new Map<string, { key: string; data: Promise<unknown> }>();
export function runFixed<T>(cmd: string, args: Record<string, unknown>, quiet = false) {
  const key = JSON.stringify([repo, args]);
  const known = fixed.get(cmd);
  if (known?.key === key) return known.data as Promise<T>;
  const data = run<T>(cmd, args, quiet);
  fixed.set(cmd, { key, data });
  data.catch(() => fixed.get(cmd)?.data === data && fixed.delete(cmd));
  return data;
}

/** Run git op `name`; a pair passes a second argument (new name, start point, remote branch); `done` replaces its toast, "" for none. */
export async function gitOp(name: string, arg: string | [string, string] = "", record = true, done?: string) {
  const [arg1, arg2] = Array.isArray(arg) ? arg : [arg, ""];
  const tab = tabs[active], branch = status?.branch ?? "", head = headHash(), started = performance.now();
  // the branches a rewrite moved, as working_set.rs's MOVED line lists them
  let moved: UndoStep["refs"];
  say(`${name}…`, false, true);
  document.body.classList.add("busy");
  // picked before the op: its refresh lands there in one go
  if (TO_WIP.has(name)) pickWip();
  // emptying the shown WIP: it stays until HEAD moves (a commit)
  else if (EMPTY_WIP.has(name) && selection.hashes[0] === "WIP" && !selection.stash && !selection.pr) selection.held = true;
  // the index a stash applies over: undoing a conflicted apply puts it back
  const stash = record && (name === "stash-apply" || name === "stash-pop") ? refs.stashes.find((s) => s.name === (arg1 || "stash@{0}")) : undefined;
  const tree = stash ? await run<string>("index_tree").catch(() => "") : "";
  // stopped: a rebase that stopped at an edit step, not over yet
  let ok = true, stopped = false;
  try {
    let out = await run<string>("git_op", { op: name, arg: arg1, arg2 });
    const movedLine = out.split("\n").find((l) => l.startsWith(MOVED));
    if (movedLine) [moved, out] = [JSON.parse(movedLine.slice(MOVED.length)), out.replace(movedLine, "").trim()];
    // git's own last word, not pre-commit's notes about stashing
    const last = out.trim().split("\n").filter((l) => !hookLine(l) && !/^\[(INFO|WARNING)\]/.test(l)).pop()?.trim() || `${name}: done`;
    say(last);
    toastHooks(out);
    // what the server says on push (pull request links, warnings) deserves more than the status bar
    const remote = out.split("\n").flatMap((l) => (l.startsWith("remote:") && l.slice(7).trim() ? [l.slice(7).trim()] : []));
    const ref = findRef(`refs/heads/${branch}`);
    done ??= DONE[name]?.(arg1, arg2, branch, ref?.push || ref?.upstream || "");
    // git said nothing: the title is all there is
    if (done) toast(done, remote.length ? remote.join("\n") : out.trim() ? last : "", "info");
    else if (remote.length) toast("Message from the remote", remote.join("\n"), "info");
    if (out.includes(KEPT)) toast("Changes kept in the stash", 'Your changes would have conflicted, so they stay in the stash "krill autostash".', "info");
    // an edit step, git's "Stopped at <hash>...": krill's todo gives no subject, the graph before the rebase does; the rebase waits in WIP, whose Continue amends the commit
    const stop = /^Stopped at ([0-9a-f]+)/m.exec(out);
    if (stop) {
      stopped = true;
      const what = `Stopped to edit "${commits.find((c) => c.hash.startsWith(stop[1]))?.subject ?? stop[1]}"`;
      if (tab === tabs[active]) pickWip();
      say(what);
      toast(what, "Its files are listed in WIP. Open one, edit it, save it, then stage it. Continue amends the commit with the staged changes or a new message, and the rebase resumes.", "info");
    }
  } catch (e) {
    const msg = String(e);
    const what = FAIL_NAMES[name] ?? name[0].toUpperCase() + name.slice(1).replace(/-/g, " ");
    // the branch a push or pull acts on: named in arg1, or in arg2's "branch:its name there" for a first push
    let target = branch;
    if (/^push-branch-(upstream|to|remote)/.test(name)) target = arg2.split(":")[0];
    else if (/^(push|pull)-branch/.test(name)) target = arg1;
    const onBranch = /^(push|pull)/.test(name) && target ? `: ${target}` : "";
    // stopping on conflicts is no failure: the WIP panel takes over
    const conflicts = msg.split("\n").filter((l) => l.startsWith("CONFLICT"));
    // rerere's replays: "Resolved 'f' using previous resolution."
    const reused = msg.split("\n").filter((l) => l.includes("using previous resolution"));
    // an autostash that came back with conflicts stays listed
    const kept = msg.split("\n").filter((l) => l.includes("kept in the stash"));
    if (conflicts.length) {
      toast(`${what} stopped on conflicts`, [...conflicts, ...reused, ...kept].join("\n"), "info");
      // rerere replays merges, not stashes
      if (!/^(stash|checkout|branch-create)/.test(name)) rerereTip();
      if (tab === tabs[active]) pickWip();
      // no print, no undo: it could not tell what changed since
      const print = stash && tree && tab === tabs[active] ? await run<string>("stash_print", { tree }).catch(() => "") : "";
      if (stash && print) recordUndo(tab, { op: name, what: stash.subject, branch: [branch, branch], head: [head, head], stash: [stash.hash, tree, print] });
    } else if (/^push(-branch(-upstream|-to|-remote)?)?$/.test(name) && target && msg.includes("(non-fast-forward)") && tab === tabs[active]) forcePush(target, name, arg1, arg2);
    else if (name === "push" && PROTECTED.test(msg) && tab === tabs[active]) offerMove(branch, msg);
    else {
      const title = `${what} failed${onBranch}`, report = hookReport(msg);
      const t = toast(title, report + hint(msg), "err");
      // the report rewritten: git's own output a click away, unwrapped, to scroll or copy
      const full = () => showDialog(title, [h("pre", { className: "dlg-output", textContent: msg })], [h("button", { className: "primary", textContent: "Copy", onclick: () => copy(msg) })], null);
      if (report !== msg) t.el.querySelector(".t-body")!.append(h("div", { className: "t-actions" }, h("button", { textContent: "Full output", onclick: full })));
    }
    say(`${what} ${conflicts.length ? "stopped on conflicts" : "failed"}`);
    ok = false;
  }
  document.body.classList.remove("busy");
  await refresh();
  trace(`${ms(started)} op ${name}, its refresh included`);
  if (ok && NET_OPS.has(name)) (loadRemoteTags(), loadPrs(true));
  // a stopped rebase is not over: its Undo would check out in its middle
  if (ok && !stopped && record && UNDOABLE.has(name) && tab === tabs[active]) {
    const what = MAKE_COMMIT.has(name) ? `"${commits.find(isHead)?.subject ?? ""}"` : name === "pull" ? "" : short(arg1).replace(/^refs\/(heads|remotes|tags)\//, "");
    const step: UndoStep = { op: name, what, branch: [branch, status?.branch ?? ""], head: [head, headHash()] };
    if (REWRITES.has(name)) step.refs = moved;
    if (step.head.every(Boolean) && (step.head[0] !== step.head[1] || step.branch[0] !== step.branch[1])) recordUndo(tab, step);
  }
  return ok;
}

// pre-commit's report, "name.....Passed": proof the hooks ran, worth a toast
const hookLine = (l: string) => l.match(/^(.+?)\.{3,}(?:\(.*\))?(Passed|Skipped|Failed)$/);

/** Failure `msg` with pre-commit's report read failed hooks first, each with its own output, the others counted in one line; as it is without a report. */
function hookReport(msg: string) {
  const failed: string[] = [], rest: string[] = [];
  let passed = 0, skipped = 0, into = rest;
  for (const l of msg.split("\n")) {
    const m = hookLine(l);
    if (!m) {
      // pre-commit's notes on stashing, and the hook id its title already gives
      if (!/^\[(INFO|WARNING)\]|^- hook id: /.test(l)) into.push(l);
    } else if (m[2] === "Failed") {
      failed.push("", `✗ ${m[1]}`);
      into = failed;
    } else {
      if (m[2] === "Passed") passed++;
      else skipped++;
      into = rest;
    }
  }
  if (!failed.length && !passed && !skipped) return msg;
  // none when the failed hook ran alone, as a pre-push one
  const others = passed || skipped ? [`✓ ${passed} passed${skipped ? `, ${skipped} skipped` : ""}`] : [];
  return [...failed, "", ...others, ...rest].join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function toastHooks(out: string) {
  // one match per hook: flatMap would spread each match into its strings; a post-commit hook's failure, the commit made all the same, is none of these
  const hooks = out.split("\n").map(hookLine).filter((m) => m !== null).filter((m) => m[2] !== "Failed");
  if (!hooks.length) return;
  const passed = hooks.filter((m) => m[2] === "Passed").length;
  const lines = hooks.map((m) => `${m[2] === "Passed" ? "✓" : "–"} ${m[1]}${m[2] === "Passed" ? "" : " (skipped)"}`);
  toast(`Hooks: ${passed} passed, ${hooks.length - passed} skipped`, lines.join("\n"), "info");
}

/** Push `name` of branch `branch` (args `arg1`, `arg2`) refused, the remote branch diverged: a banner offers the same push forced, if that branch holds nothing unseen; only in the tab that pushed, its button pushes that branch, whichever is checked out by then. */
function forcePush(branch: string, name: string, arg1: string, arg2: string) {
  const r = findRef(`refs/heads/${branch}`);
  // where git sends it, else the remote and the name picked in a banner: "branch:its name there", or the branch's own
  const asGit = name === "push" || name === "push-branch";
  const there = asGit ? r?.push || r?.upstream || "its upstream" : `${arg1}/${arg2.split(":").pop()}`;
  // the count git keeps is against the upstream: none for a push destination of another name
  const behind = asGit && (!r?.push || r.push === r.upstream) ? Number(r?.track.match(/behind (\d+)/)?.[1] ?? 0) : 0;
  const lost = behind ? plural(behind, "commit") : "commits";
  // --force-if-includes: what a background fetch brought in is never overwritten unseen
  const force = () => (asGit ? gitOp("push-branch-force", branch) : gitOp(`${name}-force`, [arg1, arg2]));
  showBanner(
    h("span", { textContent: `Push rejected: ${there} has ${lost} that ${branch} does not have. A force push would drop them.` }),
    h("button", { className: "primary", textContent: "Force push", onclick: () => (hideBanner(), force()) }),
  );
}

// the Undo menu's words for an op, {} what it acted on; the others read as they are
const STEP_NAMES: Record<string, string> = {
  "merge-ff": "fast-forward to {}",
  rebase: "rebase onto {}",
  "rebase-interactive": "interactive rebase onto {}",
  "branch-create": "create branch {}",
  "checkout-reset": "reset {} to its remote",
  "pr-checkout": "checkout of pull request #{}",
  "reset-soft": "soft reset to {}",
  "reset-mixed": "mixed reset to {}",
  "reset-hard": "hard reset to {}",
  "stash-apply": 'apply stash "{}"',
  "stash-pop": 'pop stash "{}"',
  "working-set-start": "start a working set with {}",
  "working-set-add": "add {} to the working set",
  "working-set-remove": "remove {} from the working set",
  "commit-to": "commit on {}",
  "amend-into": "amend of {}",
  "amend-files-into": "amend of {}",
  "reword-into": "reword of {}",
  uncommit: "uncommit of {}",
};
const stepText = (s: UndoStep) => (STEP_NAMES[s.op] ?? `${s.op} {}`).replace("{}", s.what).trim();

/** Undo's (or Redo's) steps, newest first: picking one walks back through it. */
export function undoMenu(e: MouseEvent, back: boolean) {
  const t = tabs[active];
  // ponytail: the 20 newest of the 50 kept, a longer menu runs off the window
  const steps = (back ? t.undo : t.redo).slice(-20).reverse();
  popup(
    e,
    steps.map((s, i): MenuItem => [`${back ? "Undo" : "Redo"} ${stepText(s)}`, async () => {
      for (let k = 0; k <= i && tabs[active] === t && (await undoRedo(back)); k++);
    }]),
  );
}

/** A step for Undo; the oldest go past 50, a discard's holding its file twice. */
export function recordUndo(t: Tab, step: UndoStep) {
  t.undo.push(step);
  if (t.undo.length > 50) t.undo.shift();
  t.redo = [];
  renderToolbar();
}

// the working set's branch is krill's own, merged from the others: they push and pull by themselves
export const SET_BRANCH = "krill/working-set";
const onSetBranch = (verb: string) => status?.branch === SET_BRANCH && (say(`${verb} each of the working set's branches from its own menu. ${SET_BRANCH} stays local`, true), true);

export const pull = () => onSetBranch("Pull") || gitOp("pull", store("pull-mode") ?? "");

/** A toolbar caret's modes, stored under `key`, the current one ticked: picking one makes it the default and, given `go`, runs it. */
const modeItems = (modes: Record<string, string>, key: string, verb: string, paint: () => unknown, go?: () => unknown) =>
  Object.entries(modes).map(([k, label]): MenuItem => [`${verb} (${label})${k === (store(key) ?? "") ? "  ✓" : ""}`, () => (store(key, k), paint(), go?.())]);

/** `items` in a menu under the button `e` came from. */
export function menuUnder(e: MouseEvent, items: MenuItem[]) {
  e.stopPropagation();
  const b = e.currentTarget as HTMLElement, r = b.getBoundingClientRect();
  showMenu(items, r.left, r.bottom, b);
}

/** The Pull modes under the toolbar's caret: picking one makes it the default and pulls. */
export const pullMenu = (e: MouseEvent) =>
  menuUnder(e, [
    ...modeItems(PULLS, "pull-mode", "Pull", paintPull, pull),
    // the files a clone or checkout left as pointers
    ...(refs.lfs ? ([null, ["Pull LFS files", () => gitOp("lfs-pull")], ["Prune LFS files", pruneLfs]] as MenuItem[]) : []),
  ]);

/** git-lfs keeps what is checked out, recent or not pushed yet: the rest can download again. */
const pruneLfs = () => ask("Delete the local copies of old LFS file versions? Checked-out, recent and unpushed versions stay. The others download again when needed.", "Prune").then((ok) => ok && gitOp("lfs-prune"));

export const paintPull = () => ($("pull").title = `Pull (${PULLS[store("pull-mode") ?? ""]})`);

/** Whether there is a change to stash; an empty status is read again first: the click that focused the window lands before its refresh. */
async function hasChanges() {
  const any = () => !!(status?.staged.length || status?.unstaged.length);
  if (!any()) await refresh();
  return any();
}

// no change to put aside: a toast says so, nothing asked
const nothingToStash = () => toast("Nothing to stash", "The working tree has no changes.", "info");

/** Stash every change under a message asked first; left empty, git's own. */
export async function stashAsking() {
  if (!(await hasChanges())) return nothingToStash();
  dialog("Stash all changes", [["Message (leave empty for git's default, WIP on <branch>)", ""]], "Stash", ([m]) => gitOp("stash-push", m));
}

export async function stash() {
  if (store("stash-mode")) return stashAsking();
  if (!(await hasChanges())) return nothingToStash();
  return gitOp("stash-push");
}

/** The Stash modes under the toolbar's caret: picking one makes it the default, nothing stashed yet. */
export const stashMenu = (e: MouseEvent) => menuUnder(e, modeItems(STASHES, "stash-mode", "Stash", paintStash));

export const paintStash = () => ($("stash").title = `Stash all changes (${STASHES[store("stash-mode") ?? ""]})`);

/** Push; a branch without upstream first asks where to, in a banner. */
export function push() {
  return onSetBranch("Push") || pushBranch(status?.branch ?? "");
}

/** Push `branch` where git would, or under its own name where git refuses its upstream's other name, asked first while that is new; with no upstream, a banner asks where to first. One not checked out goes by its name. */
export async function pushBranch(branch: string) {
  const mine = branch === (status?.branch ?? ""), r = findRef(`refs/heads/${branch}`), up = r?.upstream ?? "", to = r?.push ?? "";
  // an upstream of another name on the remote it pushes to, as a repo tool's branch following main: git refuses it, push-branch sends it under its own name
  const refused = !!up && !!to && to !== up && splitRemote(to)[0] === splitRemote(up)[0];
  if (mine && (!branch || (up && !refused))) return gitOp("push");
  // its first push there makes a branch git was not asked for, as a local master following origin/main would
  if (refused && !findRef(`refs/remotes/${to}`) && !(await ask(`Push ${branch} to ${to}?\nIt tracks ${up}, which has a different name, so git will not push there. This push creates ${to}, and later pushes go there too.`, "Push"))) return false;
  if (up) return gitOp("push-branch", branch);
  // by name: the branch the banner asked about, whichever is checked out by then
  pushBanner(branch, `Where should "${branch}" push to and pull from?`, refs.remotes.includes("origin") ? "origin" : refs.remotes[0], (remote, to) => gitOp("push-branch-upstream", [remote, `${branch}:${to}`]));
}

/** Push `branch` to a remote and a name picked in a banner, its upstream kept: under its own name, that remote takes its next pushes too; under another, it is pushed once. */
export function pushTo(branch: string) {
  const ref = findRef(`refs/heads/${branch}`), upRemote = ref?.upstream ? splitRemote(ref.upstream)[0] : "";
  pushBanner(branch, `Push "${branch}" to`, refs.remotes.find((r) => r !== upRemote) ?? refs.remotes[0], (remote, to) =>
    to === branch ? gitOp("push-branch-remote", [remote, branch]) : gitOp("push-branch-to", [remote, `${branch}:${to}`]),
  );
}

/** A banner asking where `branch` goes: a remote, `start` picked first, and its name there, which its Push button hands to `push`. */
function pushBanner(branch: string, question: string, start: string, push: (remote: string, to: string) => unknown) {
  if (!refs.remotes.length) return toast(`Push failed: ${branch}`, "This repository has no remote.", "err");
  const remote = h("select", {}, ...refs.remotes.map((r) => h("option", { value: r, textContent: r })));
  remote.value = start;
  const name = h("input", { value: branch, spellcheck: false });
  const submit = () => {
    const to = name.value.trim();
    if (!to) return;
    hideBanner();
    push(remote.value, to);
  };
  name.onkeydown = (e) => {
    if (e.key === "Enter") submit();
  };
  showBanner(h("span", { textContent: question }), remote, h("span", { textContent: "/" }), name, h("button", { className: "primary", textContent: "Push", onclick: submit }));
  name.select();
}

/** Undo (or redo) the last HEAD move krill made, if nothing moved HEAD since. */
export async function undoRedo(back: boolean): Promise<boolean> {
  const t = tabs[active];
  // a tab still loading has no HEAD to compare yet: its steps would look stale
  if (!status) return false;
  const step = (back ? t.undo : t.redo).pop();
  if (!step) return false;
  const [from, to] = back ? [1, 0] : [0, 1];
  if (headHash() !== step.head[from] || (status?.branch ?? "") !== step.branch[from]) {
    t.undo = [];
    t.redo = [];
    renderToolbar();
    return void say(`HEAD moved outside krill, so there is nothing to ${back ? "undo" : "redo"}`, true), false;
  }
  let ok;
  if (step.files) {
    const r = repo;
    const now = await Promise.all(step.files.map(([path]) => run<Blob>("blob", { at: "WORKTREE", path })));
    // left for another tab meanwhile: the step waits for its own
    if (repo !== r) return (back ? t.undo : t.redo).push(step), false;
    const moved = step.files.find(([, ...text], i) => (now[i].exists ? now[i].text : null) !== text[from]);
    if (moved) {
      renderToolbar();
      return void say(`${moved[0]} has changed since, so there is nothing to ${back ? "undo" : "redo"}`, true), false;
    }
    const write = ([path, ...text]: [string, string | null, string | null]) => (text[to] === null ? run("delete_file", { path }) : run("write_file", { path, text: text[to] }));
    ok = await Promise.all(step.files.map(write)).then(() => true, (e) => (say(String(e), true), false));
    await refresh();
  } else if (step.stash) {
    const [hash, tree, print] = step.stash;
    // applied again, its conflicts are the redo's success
    ok = back ? await gitOp("stash-undo", [tree, print], false) : (await gitOp("stash-apply", hash, false)) || conflictCount() > 0;
    // refused, its files changed since: the step is spent, as a discard's
    if (!ok) return (renderToolbar(), false);
  } else if (step.refs) {
    // each from where the step left it: one moved since, nothing moves
    ok = await gitOp("refs-move", JSON.stringify(step.refs.map(([n, ...at]) => [n, at[from], at[to]])), false);
  } else if (step.branch[0] !== step.branch[1]) ok = await gitOp("checkout", step.branch[to] || step.head[to], false);
  else ok = await gitOp(KEEP_INDEX.has(step.op) ? "reset-soft" : "reset-keep", step.head[to], false);
  (ok === back ? t.redo : t.undo).push(step);
  renderToolbar();
  return ok;
}

let refreshing: Promise<void> | null = null;
let refreshAgain: Promise<void> | null = null;
/** Reload and repaint the tab; one run at a time so an older snapshot never lands last, callers meanwhile share the next run. */
export function refresh(): Promise<void> {
  if (!refreshing) {
    return (refreshing = reload()
      .catch((e) => say(String(e), true))
      .finally(() => (refreshing = null)));
  }
  return (refreshAgain ??= refreshing.then(() => ((refreshAgain = null), refresh())));
}

/** Refresh, redrawing the graph and the sidebar even when their data is the same: what they hide changed. */
export function redraw() {
  graphKey = sideKey = "";
  return refresh();
}

async function reload() {
  const r = repo, started = performance.now();
  if (!r) return;
  // taken now: a reload that stops early must not hand it to a later one
  let show = reveal;
  reveal = false;
  try {
    const filter = graphFilter();
    const [s, log, rf] = await Promise.all([run<Status>("status"), run<Commit[]>("log", { limit: tabs[active].limit, ...filter }), run<Refs>("refs")]);
    const info = s.state ? await run<OpInfo>("op_info").catch(() => null) : null;
    const loaded = performance.now();
    if (r !== repo) return;
    status = s;
    refs = rf;
    // branches the filter did not know yet, as an auto-fetch brings: the log again with them
    if (JSON.stringify(graphFilter()) !== JSON.stringify(filter)) void refresh();
    offerGone();
    loadProjects();
    if (rf.lfs && rf.lfsProblem) warnOnce(`lfs:${r}`, `${basename(r)} uses Git LFS`, LFS_PROBLEMS[rf.lfsProblem], "err");
    opInfo = info;
    // a new edit stop, as a rebase run in a terminal makes: WIP picked, as krill does for its own
    // its number of "n/total": git rebase --edit-todo changes the total at the same stop
    const stop = info?.editing ? `step ${info.step.split("/")[0]}` : "";
    if (stop && stop !== editStops.get(r)) {
      pickWip();
      // its reveal belongs to this reload
      [show, reveal] = [true, false];
    }
    editStops.set(r, stop);
    const landed = landing;
    // the WIP row comes and goes with changes or an operation; its counts alone repaint just that row
    // the worktrees too: a branch label shows whether one has it checked out
    const key = JSON.stringify([log.map((c) => [c.hash, c.refs]), !!(s.staged.length || s.unstaged.length || opInfo), rf.stashes.map((x) => x.hash), rf.worktrees.map((w) => [w.branch, w.prunable])]);
    if (key !== graphKey) {
      const was = headHash();
      commits = log;
      const now = headHash();
      // a new HEAD, as a commit makes, lets go of an empty WIP
      if (now !== was) selection.held = false;
      // HEAD moved (pull, checkout, rebase...): on to it, unless on WIP, where an op's changes went, or under a commit's open diff
      if (!landed && was && now && now !== was && selection.hashes[0] !== "WIP" && diffFile?.kind !== "commit") {
        selection.stash = null;
        selection.hashes = [(selection.anchor = now)];
        selection.isRange = false;
        show = true;
      }
      selection.hashes = selection.hashes.filter((x) => x === "WIP" || commits.some((c) => c.hash === x));
      if (!selection.hashes.length && !selection.stash) [selection.hashes, selection.held] = [["WIP"], false];
    }
    setBranches = onWorkingSet() ? await run<string[]>("working_set_branches").catch(() => []) : [];
    if (r !== repo) return;
    if (s.branch === SET_BRANCH && !onWorkingSet() && !s.state) offerUncommit();
    // nothing to commit: open on HEAD, not on an empty WIP panel; also after an op that changed nothing
    if (selection.hashes[0] === "WIP" && !selection.held && !s.staged.length && !s.unstaged.length && !opInfo && headHash()) selection.hashes = [(selection.anchor = headHash())];
    if (landed) {
      // the panel's data read first: graph, sidebar and panel then change in one frame
      await panelData();
      if (r !== repo) return;
      land();
    }
    closeResolvedMerge();
    const step = opInfo ? JSON.stringify([opInfo.state, opInfo.step, opInfo.message]) : "";
    if (step !== opStep) {
      if (opStep || step) setMsg(opInfo?.message ?? "");
      opStep = step;
    }
    // the graph as it was: a pick moved by an op still repaints
    if (key === graphKey) (paintWipRow(), paintSelection());
    else {
      graphKey = key;
      renderGraph(landed?.scroll);
    }
    if (show) showRow(selection.hashes[0] ?? "", "nearest");
    if (selection.stash && !rf.stashes.some((x) => x.hash === selection.stash!.hash)) selection.stash = null;
    const rk = JSON.stringify([rf, s.branch]);
    if (rk !== sideKey) {
      sideKey = rk;
      renderSide();
    }
    renderToolbar();
    paintPrBar();
    // a picked commit's panel changes only with the pick, or with HEAD for its Edit button
    const panel = JSON.stringify([selection.hashes, selection.stash?.hash, selection.pr, headHash()]), row = openRow();
    if ((selection.hashes[0] === "WIP" && !selection.stash && !selection.pr) || panel !== panelKey) {
      panelKey = panel;
      await renderPanel();
    }
    if (diffFile) await reloadDiff(row);
    if (hist) await reloadHistory();
    // the waiting on git against the drawing and the panel's own calls
    trace(`${ms(started)} refresh ${basename(r)}: ${Math.round(loaded - started)}ms for status, log and refs, ${ms(loaded).trim()} for the rest`);
  } catch (e) {
    if (r !== repo) return;
    // the folder went away under the tab, like a removed worktree: back to its repository, else closed, rather than fail on every refresh
    if (!(await isRepo(r))) {
      const parent = tabs[active].parent, back = !!parent && (await isRepo(parent));
      if (r !== repo) return;
      // a refresh caught halfway through its removal said so already: one notice for both
      if (back) document.querySelectorAll("#toasts .toast.err").forEach((t) => t.textContent?.includes(`${r} no longer exists`) && t.remove());
      toast(back ? `Back to ${repoLabel(parent)}` : `Closed ${tabName(tabs[active])}`, `${r} no longer exists. Removed from the recent list.`, "info");
      forgetRecent(r);
      // not awaited: both switch tabs, whose refresh waits for this one to end
      void (back ? stepBack() : closeTab(active));
      return;
    }
    say(String(e), true);
  }
}

// without git it cannot tell: the folder is taken as still there
export const isRepo = (path: string) => invoke("repo_root", { path }).then(() => true, (e) => noGit(String(e)));

const KRILL = /krill/i, WHALE = /whale/i, SHRIMP = /shrimp/i;
// branch names git or the eye reads as something else, and krill ones
const ODD: [(b: string) => boolean, string][] = [
  [(b) => /^\(?detached([ _-]?head)?\)?$/i.test(b), "...but HEAD is still firmly attached."],
  [(b) => /^head$/i.test(b), "Windows and macOS may lose their HEAD on this."],
  [(b) => b === "@", "@ who? This is Git's HEAD address."],
  [(b) => /^[A-Z_]+_HEAD$/.test(b), "Git called dibs on that name, for its pet hydra."],
  [(b) => refs.remotes.some((r) => b.startsWith(`${r}/`)), "Nice try, but you need to PUSH your branch, silly."],
  [(b) => /^[0-9a-f]{40}$/i.test(b), "Pretty sure you just pasted a commit hash. Cool branch name, though."],
  [(b) => /^stash$/i.test(b), "This is not how stashing works!"],
  [(b) => /^refs\/(heads|tags|remotes)\//.test(b), "refs/heads/refs/heads/... it's refs all the way down."],
  [(b) => /^v?\d+\.\d+\.\d+$/.test(b), "That's a tag wearing a branch costume."],
  [(b) => /(^|[/_-])santa($|[/_-])/i.test(b), "Force-pushing to main is an automatic spot on the naughty list."],
  [(b) => /(^|[/_-])(x-?mas|christmas)($|[/_-])/i.test(b), "All I want for Christmas is a clean rebase."],
  // whales eat krill: checked first
  [(b) => WHALE.test(b), "Krill is very much NOT thrilled."],
  // and taken for shrimp: before krill too
  [(b) => SHRIMP.test(b), "Krill is not a shrimp, and it is mildly offended."],
  // its own working set branch is no news to it
  [(b) => KRILL.test(b) && b !== SET_BRANCH, "Krill is thrilled."],
];

function renderToolbar() {
  if (!status) return;
  const b = status.branch;
  const odd = b && ODD.find(([is]) => is(b))?.[1];
  $("branch").textContent = b || "detached HEAD";
  $("branch").title = odd ? `A branch named ${b}. ${odd}` : b || "detached HEAD";
  if (odd) warnOnce(`odd\0${repo}\0${b}`, `A branch named ${b}`, odd, "egg");
  $("repo-ico").innerHTML = svg(refs.superproject ? ICONS.submodule : tabs[active].worktree ? ICONS.worktree : ICONS.repo);
  // in December the krill wears a Santa hat, turning with it
  const krillIco = isDecember() ? `<span class="hatted"><img src="${krill}" alt="">${SANTA_HAT}</span>` : `<img src="${krill}" alt="">`;
  // a whale about: the krill shakes instead
  const ico = WHALE.test(b) ? `<img class="fear" src="${krill}" alt="">` : SHRIMP.test(b) ? `<span class="shrimp">🦐</span>` : KRILL.test(b) ? krillIco : svg(ICONS.branch);
  // set on a change only: a refresh would restart the logo's turn
  if ($("branch-ico").dataset.ico !== ico) $("branch-ico").innerHTML = $("branch-ico").dataset.ico = ico;
  $("behind").textContent = status.behind ? String(status.behind) : "";
  $("ahead").textContent = status.ahead ? String(status.ahead) : "";
  const pushedTo = findRef(`refs/heads/${status.branch}`)?.push;
  $("push").title = pushedTo ? `Push to ${pushedTo}` : "Push";
  $("opstate").hidden = !status.state;
  const conflicts = conflictCount() > 0;
  $("opstate").classList.toggle("bad", conflicts);
  $("opstate").replaceChildren(h("b", { textContent: status.state }), ` in progress${conflicts ? " (conflicts detected)" : ""}`);
  const { undo, redo } = tabs[active];
  const u = $("undo") as HTMLButtonElement, r = $("redo") as HTMLButtonElement;
  u.disabled = !undo.length;
  r.disabled = !redo.length;
  u.title = undo.length ? `Undo ${stepText(undo[undo.length - 1])} (Ctrl+Z)` : "Nothing to undo";
  r.title = redo.length ? `Redo ${stepText(redo[redo.length - 1])} (Ctrl+Shift+Z)` : "Nothing to redo";
}

/* tabs and home */

const aliases = (): Record<string, string> => JSON.parse(store("aliases") ?? "{}");
/** The header's repository name and the window title; a linked worktree names its main repository first. */
export function paintRepoName() {
  const t = tabs[active], name = tabName(t), main = refs.worktrees[0];
  $("repo-name").title = repo;
  // a worktree or a submodule: its repository's name leads back, so does the ×
  if (t.parent) {
    const back = `Back to ${repoLabel(t.parent)} (Esc, Alt+←)`;
    $("repo-name").replaceChildren(
      // in the colour of its tab badge: the repository this tab belongs to
      h("span", { className: "back", textContent: repoLabel(t.parent), title: back, onclick: stepBack, style: `color: ${badgeColor(t.parent)}` }),
      ` › ${childLabel(t)}`,
      h("button", { className: "icon sub-close", title: back, innerHTML: svg(ICONS.close), onclick: stepBack }),
    );
  } else $("repo-name").textContent = !main || main === thisWorktree() ? name : `${basename(main.path)} › ${name}`;
  getCurrentWindow().setTitle(repo ? `Git Krill · ${name}` : "Git Krill");
}

const repoLabel = (path: string) => aliases()[path] ?? basename(path);
/** "beetle › logger"; a worktree folder named after its repository, like harma-belukha-fix, shows as fix. */
function childLabel(t: Tab) {
  const name = repoLabel(t.repo), lead = `${repoLabel(t.parent)}-`;
  return name.startsWith(lead) && name.length > lead.length ? name.slice(lead.length) : name;
}
export const tabName = (t: Tab) => (t.settings ? "Settings" : !t.repo ? "Home" : t.parent ? `${repoLabel(t.parent)} › ${childLabel(t)}` : repoLabel(t.repo));
// a closed group, reopened whole: its name, its color, its tabs' repositories in tab order, the one shown last ("" for none)
type ClosedGroup = { name: string; color: number; repos: string[]; focus: string };
// a closed tab: its repository, and the group it rejoins on reopening
type ClosedTab = { repo: string; group: TabGroup | null };
// closed this session, for Ctrl+Shift+T
const closedTabs: (ClosedTab | ClosedGroup)[] = [];
// a submodule shown in its parent's tab reopens as that parent
const closedRepo = (t: Tab) => (t.worktree ? t.repo : t.parent || t.repo);
const closedTab = (t: Tab): ClosedTab => ({ repo: closedRepo(t), group: t.group });

/** Reopen the last run's tabs, then the repository krill was started on; the splash stays until `ready` too. */
export async function restoreTabs(ready: Promise<unknown>) {
  // a submodule opened in its parent's tab is saved as [parent, submodule]
  tabs = (JSON.parse(store("tabs") ?? "[]") as (string | string[])[]).map((x) => (Array.isArray(x) ? newTab(x[1], x[0]) : x === SETTINGS ? settingsTab() : newTab(x)));
  // of: each saved tab's index in groups, -1 for none; last: each group's last tab, as an index in tabs
  const saved: { groups: Omit<TabGroup, "last">[]; of: number[]; last?: number[] } = JSON.parse(store("tab-groups") ?? '{"groups":[],"of":[]}');
  const groups = saved.groups.map((g, k): TabGroup => ({ ...g, last: tabs[saved.last?.[k] ?? -1] ?? null }));
  tabs.forEach((t, i) => (t.group = groups[saved.of[i]] ?? null));
  if (!tabs.length) tabs.push(newTab(""));
  active = Math.min(Number(store("active-tab")) || 0, tabs.length - 1);
  const arg = await invoke<string>("initial_repo");
  try {
    if (!arg || !(await openRepo(arg))) await switchTab(active, false);
  } finally {
    await ready;
    // the first view is drawn: the splash fades away
    requestAnimationFrame(() => $("splash").classList.add("gone"));
    setTimeout(() => ($("splash").hidden = true), 400);
  }
}

// the Settings tab in the saved list: no folder is named so
const SETTINGS = ":settings";
const settingsTab = () => Object.assign(newTab(""), { settings: true });

function saveTabs() {
  store("tabs", JSON.stringify(tabs.map((t) => (t.settings ? SETTINGS : t.parent ? [t.parent, t.repo] : t.repo))));
  const groups = tabGroups();
  const of = tabs.map((t) => (t.group ? groups.indexOf(t.group) : -1));
  store("tab-groups", JSON.stringify({ groups: groups.map(({ name, color, folded }) => ({ name, color, folded })), of, last: groups.map((g) => tabs.findIndex((t) => t === g.last)) }));
  store("active-tab", String(active));
}

export function newTab(repo: string, parent = ""): Tab {
  const t: Tab = { repo, parent, selected: ["WIP"], msg: "", scroll: 0, undo: [], redo: [], worktree: false, limit: LOG_LIMIT, settings: false, group: null };
  // a linked worktree leads back to its main checkout, however it was opened
  if (repo)
    invoke<string>("worktree_main", { repo }).then((main) => {
      if (!main) return;
      Object.assign(t, { worktree: true, parent: main });
      renderTabs();
      if (t === tabs[active]) paintRepoName();
    });
  return t;
}
const recentRepos = (): string[] => JSON.parse(store("recent") ?? "[]");
const forgetRecent = (r: string) => store("recent", JSON.stringify(recentRepos().filter((x) => x !== r)));

const tabEls = () => $("tablist").querySelectorAll<HTMLElement>(".tab");
/** The groups, in their tabs' order. */
const tabGroups = () => [...new Set(tabs.flatMap((t) => (t.group ? [t.group] : [])))];
// the colors a tab or a group is given, by name, in the resistor code's order: teal and pink set in by hue, white as beige
const TAB_COLORS = [["Brown", "#9b5b31"], ["Red", "#e0524f"], ["Orange", "#e08a3c"], ["Yellow", "#d9ba5d"], ["Green", "#5dbf4a"], ["Teal", "#46b1ab"], ["Blue", "#5d88d9"], ["Purple", "#9c5dd9"], ["Pink", "#d95dc0"], ["Grey", "#8e96a3"], ["Beige", "#e6d8b8"]];
// krill's own: a new group takes the first color unused from it on
const TEAL = TAB_COLORS.findIndex(([name]) => name === "Teal");
// Settings' "One group open at a time", off unless turned on
export const oneGroupOpen = () => store("one-group") === "on";
// tabs Ctrl+ or Shift+clicked besides the open one, which their menu groups with it; a switch, a plain click or a fold drops them
const picked = new Set<Tab>();
/** One group open at a time, just turned on: the open tab's group stays open, else the group of the tab Settings came from, else the leftmost open one; the others fold. */
export function foldToOneGroup() {
  // the tab Settings came from, while it is still there in view
  const from = settingsFrom && tabs.includes(settingsFrom) && !settingsFrom.group?.folded ? settingsFrom.group : null;
  const keep = tabs[active].group ?? from ?? tabGroups().find((g) => !g.folded);
  for (const g of tabGroups()) if (g !== keep) g.folded = true;
  picked.clear();
  saveTabs();
  renderTabs();
}

/** The picked tabs and the open one, in tab order; none picked: none. */
const pickedTabs = () => (picked.size ? tabs.filter((t) => picked.has(t) || t === tabs[active]) : []);
const groupLabel = (g: TabGroup) => g.name || `${TAB_COLORS[g.color][0]} group`;
// a repository's tab color picked in its menu, by path: an index in TAB_COLORS
const tabColors = (): Record<string, number> => JSON.parse(store("tab-colors") ?? "{}");
// a repository's badge: its picked color, else one from its path
const badgeColor = (path: string) => TAB_COLORS[tabColors()[path]]?.[1] ?? COLORS[colorIndex(path)];

/** The palette as menu items, `current` greyed, `first` leading it. */
const paletteMenu = (current: number, pick: (c: number) => void, first: MenuItem[] = []): MenuItem[] => [
  ...first,
  ...TAB_COLORS.map(([name, color], c): MenuItem => [name, c === current ? null : () => pick(c), "", undefined, color]),
];

function renderTabs() {
  $("tablist").replaceChildren(
    ...tabs.flatMap((t, i) => {
      const g = t.group;
      const el = h(
        "div",
        {
          className: `tab${i === active ? " on" : ""}${g ? " grouped" : ""}${picked.has(t) ? " picked" : ""}`,
          title: t.repo,
          hidden: !!g?.folded,
          // its badge's colour, its open line's too; a group's line in the group's
          style: [t.repo && `--c: ${badgeColor(t.parent || t.repo)}`, g && `--g: ${TAB_COLORS[g.color][1]}`].filter(Boolean).join("; "),
          onclick: (e: MouseEvent) => pickOrSwitch(e, i),
          onpointerdown: (e: PointerEvent) => dragTabs(e, [t], null),
          onauxclick: (e: MouseEvent) => e.button === 1 && closeTab(i),
          oncontextmenu: (e: MouseEvent) => popup(e, tabMenu(i)),
        },
        // a repo's initial on a colour of its own, so tabs tell apart at a glance
        // a worktree or a submodule wears its repository's badge
        t.repo
          ? h("span", { className: "tab-badge", textContent: tabName(t)[0]?.toUpperCase() ?? "" })
          : ico(t.settings ? ICONS.settings : ICONS.home),
        h("span", { className: "tab-name", textContent: tabName(t) }),
        h("button", { className: "x", textContent: "×", title: "Close (Ctrl+W)", onclick: (e: Event) => (e.stopPropagation(), closeTab(i)) }),
      );
      // a group's chip leads its first tab
      return g && g !== tabs[i - 1]?.group ? [groupChip(g), el] : [el];
    }),
  );
  tabEls()[active]?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/** Group `g`'s chip: a click folds its tabs away or back, a drag moves them all, its menu edits the group. */
function groupChip(g: TabGroup) {
  const own = tabs.filter((t) => t.group === g);
  return h(
    "div",
    {
      className: `tab-group${g.folded ? " folded" : ""}`,
      title: own.map(tabName).join("\n"),
      style: `--g: ${TAB_COLORS[g.color][1]}`,
      onclick: () => dragged || clickGroup(g),
      onpointerdown: (e: PointerEvent) => dragTabs(e, own, g),
      oncontextmenu: (e: MouseEvent) => popup(e, groupMenu(g)),
    },
    // a click folds: the chevron of a tree's branch, before its name, pointing at it folded
    ico(ICONS.caret),
    h("span", { className: "label", textContent: g.name }),
  );
}

/** Tab `t`, shown, opens its group and is the one the group opens on next; one group open at a time, the others fold. */
function showInGroup(t: Tab) {
  if (!t.group) return;
  t.group.folded = false;
  t.group.last = t;
  if (oneGroupOpen()) for (const g of tabGroups()) if (g !== t.group) g.folded = true;
}

/** The first tab in view from index `from` on, else the last one before; group `skip`'s tabs count as folded. */
function nextShown(from: number, skip: TabGroup | null = null) {
  const shown = tabs.flatMap((t, k) => (t.group?.folded || (skip && t.group === skip) ? [] : [k]));
  return shown.find((k) => k >= from) ?? shown.pop();
}

// per group, while its fold or open runs: the state the clicks since ask for
const foldAsked = new Map<TabGroup, boolean>();

/** A click on group `g`'s chip flips the state asked for; clicks while a fold or an open runs count too, the last state asked for reached once it ends. */
function clickGroup(g: TabGroup) {
  const running = foldAsked.has(g);
  foldAsked.set(g, !(running ? foldAsked.get(g)! : g.folded));
  if (!running) settleGroup(g);
}

/** Fold or open group `g` until it is as its clicks last asked. */
async function settleGroup(g: TabGroup) {
  try {
    for (let asked = foldAsked.get(g)!; asked !== g.folded; asked = foldAsked.get(g)!) {
      const was = g.folded;
      await foldGroup(g, asked);
      // unsaved edits kept it as it was
      if (g.folded === was) break;
    }
  } finally {
    // a failed switch leaves the chip answering clicks
    foldAsked.delete(g);
  }
}

/** Fold group `g`'s tabs away (`fold`), or back; one group open at a time, it opens on its last tab, the others folding. The open tab folded away hands over to the next tab in view, else to a new tab. */
async function foldGroup(g: TabGroup, fold: boolean) {
  if (!fold && oneGroupOpen()) {
    const last = g.last && g.last.group === g ? tabs.indexOf(g.last) : -1;
    return switchTab(last >= 0 ? last : tabs.findIndex((t) => t.group === g));
  }
  if (fold && tabs[active].group === g) {
    const to = nextShown(active + 1, g);
    await (to === undefined ? addTab() : switchTab(to));
    // unsaved edits kept it open
    if (tabs[active].group === g) return;
  }
  g.folded = fold;
  // a picked tab folded away would be grouped unseen
  picked.clear();
  saveTabs();
  renderTabs();
}

function groupMenu(g: TabGroup): MenuItem[] {
  const paint = (c: number) => ((g.color = c), saveTabs(), renderTabs());
  return [
    ["Rename group", () => renameGroup(g)],
    ["New tab in group", () => newTabIn(g)],
    ["Ungroup", () => ungroup(g)],
    ["Close group", () => closeGroup(g)],
    null,
    ["Color", paletteMenu(g.color, paint)],
  ];
}

/** Ctrl+click on tab `i` picks it or drops it; Shift+click picks the tabs in view from the open one to it; a plain click drops the picks and switches to it. */
function pickOrSwitch(e: MouseEvent, i: number) {
  const t = tabs[i];
  if (e.shiftKey && i !== active) {
    picked.clear();
    for (let k = Math.min(i, active); k <= Math.max(i, active); k++) if (k !== active && !tabs[k].group?.folded) picked.add(tabs[k]);
    return renderTabs();
  }
  if (mod(e) && i !== active) {
    if (picked.has(t)) picked.delete(t);
    else picked.add(t);
    return renderTabs();
  }
  if (i !== active) return switchTab(i);
  picked.clear();
  renderTabs();
}

/** Tabs `list`, in tab order, in group `g`: side by side at its end, the first one where it is for a new group; the picks drop. */
function joinGroup(list: Tab[], g: TabGroup) {
  for (const t of list) regroup(t, g);
  picked.clear();
  renderTabs();
}

/** Tabs `list`, in tab order, in a new group of the first color no group wears, named `name`, else its name typed next. */
function newGroup(list: Tab[], name = "") {
  const worn = tabGroups().map((g) => g.color);
  const color = TAB_COLORS.map((_, c) => (TEAL + c) % TAB_COLORS.length).find((c) => !worn.includes(c)) ?? TEAL;
  // one group open at a time, a group the open tab is not in starts folded
  const g = { name, color, folded: oneGroupOpen() && !list.includes(tabs[active]), last: null };
  joinGroup(list, g);
  if (!name) renameGroup(g);
}

const chipOf = (g: TabGroup) => $("tablist").querySelectorAll<HTMLElement>(".tab-group")[tabGroups().indexOf(g)];

function renameGroup(g: TabGroup) {
  editInPlace(chipOf(g), g.name, (name) => {
    if (name !== null) g.name = name;
    saveTabs();
    renderTabs();
  });
}

// where group g's next tab goes: after its last, 0 when it has none
const groupEnd = (g: TabGroup) => tabs.map((t) => t.group).lastIndexOf(g) + 1;
/** Whether index `k` of `list` falls between two tabs of one group. */
const inGroup = (list: Tab[], k: number) => !!list[k - 1]?.group && list[k - 1].group === list[k]?.group;

/** Put tab `t` in group `g`, or in none: at the group's end, else where it is, past any group it would split. */
function regroup(t: Tab, g: TabGroup | null) {
  const on = tabs[active];
  let at = tabs.indexOf(t);
  tabs.splice(at, 1);
  t.group = g;
  // the open tab put in shows there, as switchTab shows it; another tab only with groups opening side by side
  if (t === on) showInGroup(t);
  else if (g && !oneGroupOpen()) g.folded = false;
  const end = g ? groupEnd(g) : 0;
  if (end) at = end;
  else while (inGroup(tabs, at)) at++;
  tabs.splice(at, 0, t);
  active = tabs.indexOf(on);
  saveTabs();
  renderTabs();
}

/** A new tab at the end of group `g`, opened. */
async function newTabIn(g: TabGroup) {
  // asked once, before the splice: a refused switch would leave a tab the bar does not show
  if (!(await dropEdits())) return;
  keepTab();
  const at = groupEnd(g);
  tabs.splice(at, 0, Object.assign(newTab(""), { group: g }));
  // the open tab moved right
  if (at <= active) active++;
  return switchTab(at, false);
}

function ungroup(g: TabGroup) {
  for (const t of tabs) if (t.group === g) t.group = null;
  // its closed tabs reopen ungrouped too
  for (const c of closedTabs) if ("group" in c && c.group === g) c.group = null;
  saveTabs();
  renderTabs();
}

/** Close group `g`'s tabs at once, landing outside it, unsaved edits asked about once; Ctrl+Shift+T brings it back whole. */
async function closeGroup(g: TabGroup) {
  if (tabs[active].group === g) {
    if (!(await dropEdits())) return;
    // straight out to the next tab in view, else a new one: none of the group's is loaded on the way
    const to = nextShown(active + 1, g);
    if (to === undefined) tabs.push(newTab(""));
    await switchTab(to ?? tabs.length - 1, false);
  }
  const landed = tabs[active];
  // another switch overtook this one: the tab shown is never closed
  if (landed.group === g) return;
  // read after the switch: a second Close group may have closed it meanwhile
  const own = tabs.filter((t) => t.group === g);
  if (!own.length) return;
  const focus = g.last && own.includes(g.last) && g.last.repo ? closedRepo(g.last) : "";
  for (const t of own) dropTerm(t);
  tabs = tabs.filter((t) => !own.includes(t));
  active = tabs.indexOf(landed);
  const repos = own.flatMap((t) => (t.repo ? [closedRepo(t)] : []));
  if (repos.length) closedTabs.push({ name: g.name, color: g.color, repos, focus });
  saveTabs();
  renderTabs();
}

/** Closed group `c` back in one go: its repositories still there, in tabs at the end, grouped again, then the tab shown last before, else its first; one open in another tab meanwhile stays there. Refused for unsaved edits, it stays to reopen. */
async function reopenGroup(c: ClosedGroup) {
  // every root first: the view changes once, all the tabs in
  const roots = await Promise.all(c.repos.map((r) => invoke<string>("repo_root", { path: r }).catch(() => "")));
  const missing = () => [...new Set(roots)].filter((r) => r && !tabs.some((t) => t.repo === r));
  if (!missing().length) return say(`Nothing to reopen in ${c.name || "the group"}: its repositories are already open or no longer exist`, true);
  if (!(await dropEdits())) return void closedTabs.push(c);
  // counted again: a tab may have opened during the question
  const back = missing();
  if (!back.length) return;
  keepTab();
  const g: TabGroup = { name: c.name, color: c.color, folded: false, last: null };
  tabs.push(...back.map((r) => Object.assign(newTab(r), { group: g })));
  const shown = tabs.findIndex((t) => t.group === g && t.repo === roots[c.repos.indexOf(c.focus)]);
  return switchTab(shown >= 0 ? shown : tabs.length - back.length, false);
}

/** The tab `step` (1 or -1) away from the open one, past folded tabs. */
export function nextTab(step: number) {
  const n = tabs.length;
  for (let k = 1; k < n; k++) {
    const i = (((active + step * k) % n) + n) % n;
    if (!tabs[i].group?.folded) return i;
  }
  return active;
}

// the last press on a tab or a chip dragged it: the click ending it is no click
let dragged = false;

const middle = (el: Element) => {
  const { left, width } = el.getBoundingClientRect();
  return left + width / 2;
};

/** The group a lone tab placed at index `k` among the other tabs `rest` keeps until measured there: the one it is inside, else its own while beside it or alone in it. */
function groupBeside(t: Tab, rest: Tab[], k: number) {
  if (inGroup(rest, k)) return rest[k].group;
  const g = t.group;
  const kept = rest[k - 1]?.group === g || rest[k]?.group === g || !rest.some((o) => o.group === g);
  return g && kept ? g : null;
}

/**
 * The group a lone tab at index `k` among the other tabs `rest`, laid out there, the pointer at `x`, belongs to: the one it is inside;
 * at an unfolded group's start, that group once past its chip's middle; at its end, that group within the tab's first quarter, or up to its last quarter when already in it;
 * else its own while alone in it.
 */
function groupAt(t: Tab, rest: Tab[], k: number, x: number) {
  if (inGroup(rest, k)) return rest[k].group;
  const next = rest[k]?.group, prev = rest[k - 1]?.group;
  if (next && !next.folded && x > middle(chipOf(next))) return next;
  const { left, width } = tabEls()[tabs.indexOf(t)].getBoundingClientRect();
  // a group's end is the same spot in or out of it: a margin keeps the tab as it is
  const reach = t.group === prev ? (width * 3) / 4 : width / 4;
  if (prev && !prev.folded && x < left + reach) return prev;
  return t.group && !rest.some((o) => o.group === t.group) ? t.group : null;
}

/** Drag `block`, one tab or group `g`'s tabs, sideways: it moves once the pointer passes another tab's middle. */
function dragTabs(e: PointerEvent, block: Tab[], g: TabGroup | null) {
  dragged = false;
  if (e.button !== 0 || (e.target as HTMLElement).closest(".x, input")) return;
  const x0 = e.clientX, lone = g ? null : block[0];
  const move = (m: PointerEvent) => {
    if (!dragged && Math.abs(m.clientX - x0) < 5) return;
    dragged = true;
    const els = tabEls(), rest = tabs.filter((t) => !block.includes(t));
    // a folded tab sits at its chip
    const at = (t: Tab) => {
      let el = els[tabs.indexOf(t)];
      while (el.hidden) el = el.previousElementSibling as HTMLElement;
      return middle(el);
    };
    let to = rest.filter((t) => at(t) < m.clientX).length;
    // a group lands between groups, never inside one
    while (g && inGroup(rest, to)) to--;
    if (tabs.indexOf(block[0]) !== to) {
      const on = tabs[active];
      tabs = [...rest.slice(0, to), ...block, ...rest.slice(to)];
      if (lone) lone.group = groupBeside(lone, rest, to);
      active = tabs.indexOf(on);
      renderTabs();
    }
    // measured where it now lies: the chip and the tab at their new places
    const group = lone && groupAt(lone, rest, to, m.clientX);
    if (lone && group !== lone.group) {
      lone.group = group;
      renderTabs();
    }
    const first = tabEls()[tabs.indexOf(block[0])];
    // a group's chip leads its tabs
    for (const el of [...(g ? [first.previousElementSibling!] : []), ...block.map((t) => tabEls()[tabs.indexOf(t)])]) el.classList.add("drag");
  };
  const up = () => {
    removeEventListener("pointermove", move);
    for (const el of $("tablist").querySelectorAll(".drag")) el.classList.remove("drag");
    if (!dragged) return;
    // the open tab dropped in a group shows there, as switchTab shows it
    if (lone === tabs[active]) showInGroup(lone);
    saveTabs();
    renderTabs();
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up, { once: true });
}

/** Whether the open diff's and merge's unsaved edits may go, asking first; the merge closes. */
export const dropEdits = async () => (await confirmDrop()) && (await closeMerge(true));

/** What the open tab shows, kept in it for its return; a tab left before its graph came keeps its old scroll and draft. */
export const keepTab = () => Object.assign(tabs[active], { selected: selection.hashes, msg: status ? getMsg() : tabs[active].msg, scroll: commits.length ? $("graph").scrollTop : tabs[active].scroll });

export async function switchTab(i: number, save = true) {
  if (save && !(await dropEdits())) return;
  if (save) keepTab();
  picked.clear();
  // the op that asked for it ran in the tab left
  reveal = false;
  cancelOpen();
  closeHistory();
  // its Push is for the tab it was asked in
  hideBanner();
  // the Settings tab goes back to the tab it was shown from
  if (tabs[i]?.settings && tabs[i] !== tabs[active]) settingsFrom = tabs[active];
  active = i;
  const t = tabs[active];
  showInGroup(t);
  repo = t.repo;
  selection.hashes = t.selected;
  selection.anchor = selection.hashes[0];
  selection.isRange = false;
  selection.stash = null;
  closePr(false);
  commits = [];
  status = null;
  opInfo = null;
  graphKey = sideKey = panelKey = opStep = "";
  saveTabs();
  renderTabs();
  showTerm(false);
  // the last tab stays on screen until this one's data is in, then it all changes in one frame
  landing = t;
  if (!repo) return land(), renderRecent();
  await refresh();
  if (tabs[active] !== t) return;
  // its refresh failed: show it empty rather than the last tab
  if (landing === t) land();
  autoFetch();
  loadPrs();
}

let landing: Tab | null = null;

/** Clear the last tab's view for the one switched to. */
function land() {
  const t = landing!;
  landing = null;
  setMsg(t.msg);
  resetGraph();
  $("sidebar").replaceChildren();
  document.body.classList.toggle("home", !repo);
  $("home").hidden = !!repo || t.settings;
  $("settings").hidden = !t.settings;
  if (t.settings) renderSettings();
  paintRepoName();
}

export async function closeTab(i: number) {
  if (i === active && !(await dropEdits())) return;
  dropTerm(tabs[i]);
  if (tabs[i].repo) closedTabs.push(closedTab(tabs[i]));
  const back = tabs[i].settings && settingsFrom ? tabs.indexOf(settingsFrom) : -1;
  tabs.splice(i, 1);
  if (!tabs.length) tabs.push(newTab(""));
  if (i === active) return switchTab(back >= 0 ? back - Number(back > i) : (nextShown(i) ?? Math.min(i, tabs.length - 1)), false);
  if (i < active) active--;
  saveTabs();
  renderTabs();
}

/** Close every tab `keep` refuses, from tab `i` which stays and becomes active. */
async function closeTabs(i: number, keep: (k: number) => boolean) {
  const kept = tabs[i];
  if (i !== active) await switchTab(i);
  if (tabs[active] !== kept) return;
  const gone = tabs.filter((_, k) => !keep(k));
  for (const t of gone) {
    dropTerm(t);
    if (t.repo) closedTabs.push(closedTab(t));
  }
  tabs = tabs.filter((_, k) => keep(k));
  active = tabs.indexOf(kept);
  saveTabs();
  renderTabs();
}

function tabMenu(i: number): MenuItem[] {
  const t = tabs[i];
  // a picked tab's menu groups every picked tab and the open one
  const many = pickedTabs(), these = many.length > 1 && many.includes(t) ? many : [t];
  const what = these.length > 1 ? `${these.length} tabs` : "tab";
  const others = tabGroups().filter((g) => !these.every((o) => o.group === g));
  const items: MenuItem[] = [
    others.length
      ? [`Add ${what} to group`, [["New group", () => newGroup(these)], null, ...others.map((g): MenuItem => [groupLabel(g), () => joinGroup(these, g)])]]
      : [`Add ${what} to new group`, () => newGroup(these)],
    these.length === 1 && t.group ? ["Remove from group", () => regroup(t, null)] : null,
    null,
    ["Close tab", () => closeTab(i)],
    ["Close other tabs", () => closeTabs(i, (k) => k === i)],
    ["Close tabs to the right", () => closeTabs(i, (k) => k <= i)],
  ];
  if (t.repo) items.push(["Rename tab", () => renameTab(i)]);
  items.push(reopenItem());
  if (t.repo) items.push(null, ["Color", tabColorMenu(t.parent || t.repo)]);
  return items;
}

const reopenItem = (): MenuItem => ["repos" in (closedTabs[closedTabs.length - 1] ?? {}) ? "Reopen closed group" : "Reopen closed tab", closedTabs.length ? reopenTab : null];
export const newTabMenu = (): MenuItem[] => [["New tab", addTab], reopenItem()];

/** Edit `value` in a field filling `el`: Enter or leaving the field hands `done` the trimmed text, Esc hands it null. */
function editInPlace(el: HTMLElement, value: string, done: (text: string | null) => void) {
  let over = false;
  const box = h("input", { className: "tab-alias", value, spellcheck: false, onclick: (e: Event) => e.stopPropagation() });
  const finish = (keep: boolean) => {
    if (over) return;
    over = true;
    done(keep ? box.value.trim() : null);
  };
  box.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter" || e.key === "Escape") finish(e.key === "Enter");
  };
  box.onblur = () => finish(true);
  el.replaceChildren(box);
  box.select();
}

/** A repository's tab colors: Automatic, the one from its path, or one of the palette. */
function tabColorMenu(path: string): MenuItem[] {
  const picked = tabColors()[path] ?? -1;
  const paint = (c: number) => {
    const all = tabColors();
    if (c < 0) delete all[path];
    else all[path] = c;
    store("tab-colors", JSON.stringify(all));
    renderTabs();
    paintRepoName();
  };
  return paletteMenu(picked, paint, [["Automatic", picked < 0 ? null : () => paint(-1), "Based on the repository's path", undefined, COLORS[colorIndex(path)]], null]);
}

/** Rename a tab in place: empty resets. */
function renameTab(i: number) {
  const t = tabs[i];
  editInPlace(tabEls()[i], repoLabel(t.repo), (name) => {
    const all = aliases();
    if (name && name !== basename(t.repo)) all[t.repo] = name;
    else if (name !== null) delete all[t.repo];
    store("aliases", JSON.stringify(all));
    renderTabs();
    if (t === tabs[active]) paintRepoName();
  });
}

/** Group `g` as the tab bar holds it now: closed whole and reopened since, it is another object, with its name and color. */
const liveGroup = (g: TabGroup) => tabGroups().find((x) => x === g) ?? tabGroups().find((x) => x.name === g.name && x.color === g.color) ?? g;

export async function reopenTab() {
  const r = closedTabs.pop();
  if (!r) return;
  if ("repos" in r) return reopenGroup(r);
  const before = new Set(tabs);
  const opened = await openRepo(r.repo);
  // found by its repository: another reopen may have switched tabs during the wait
  const t = tabs.find((x) => !before.has(x) && x.repo === r.repo);
  // back in its group, emptied meanwhile or not, when it opened in a tab of its own; one already open stays as it is
  if (opened && r.group && t) regroup(t, liveGroup(r.group));
}

/** The tab search's list: the tabs whose name, path or group's name hold the query, folded ones included, each with its group's chip. */
export function renderTabHits() {
  const q = input("tab-q").value.toLowerCase();
  $("tab-hits").replaceChildren(
    ...tabs.flatMap((t, i) =>
      q && !`${tabName(t)} ${t.repo} ${t.group ? groupLabel(t.group) : ""}`.toLowerCase().includes(q)
        ? []
        : [
            h(
              "div",
              { className: `tab-hit${i === active ? " on" : ""}`, onclick: () => (($("tab-search").hidden = true), i !== active && switchTab(i)) },
              h("b", { textContent: tabName(t) }),
              ...(t.group ? [h("span", { className: "tab-hit-group", textContent: t.group.name, title: groupLabel(t.group), style: `--g: ${TAB_COLORS[t.group.color][1]}` })] : []),
              h("small", { textContent: t.repo }),
              h("button", { textContent: "×", title: "Close", onclick: (e: Event) => (e.stopPropagation(), closeTab(i).then(renderTabHits)) }),
            ),
          ],
    ),
  );
}

export async function addTab() {
  // asked once, before the push: a refused switch would leave a tab the bar does not show
  if (!(await dropEdits())) return;
  keepTab();
  tabs.push(newTab(""));
  return switchTab(tabs.length - 1, false);
}

// the tab Settings was opened from: closing Settings goes back there
let settingsFrom: Tab | null = null;

/** The Settings tab, opened once. */
export function openSettings() {
  const i = tabs.findIndex((t) => t.settings);
  if (i >= 0) return switchTab(i);
  tabs.push(settingsTab());
  switchTab(tabs.length - 1);
}

/** Repositories `paths` as tabs of a new group `name`, the first one shown, a single new tab left ungrouped; already open ones stay where they are, a Home tab that led here closes. */
async function openGroup(name: string, paths: string[]) {
  if (!(await dropEdits())) return false;
  // git's own path for each, as openRepo keys its tabs: one git refuses (another user's, a broken .git) is said, not opened
  const roots = await Promise.all(paths.map((path) => invoke<string>("repo_root", { path }).catch(() => "")));
  const refused = paths.filter((_, i) => !roots[i]), opened = roots.filter(Boolean);
  if (refused.length) toast(`Could not open ${plural(refused.length, "folder")}`, `git cannot open them as repositories:\n${refused.join("\n")}`, "err");
  keepTab();
  const home = tabs[active].repo || tabs[active].settings ? null : tabs[active];
  const fresh = opened.filter((root) => !tabs.some((t) => t.repo === root)).map((root) => newTab(root));
  // all of them open already: the first shown
  if (!fresh.length) {
    if (!opened.length) return false;
    await switchTab(tabs.findIndex((t) => t.repo === opened[0]), false);
    return true;
  }
  tabs.push(...fresh);
  // one tab alone needs no group
  if (fresh.length > 1) newGroup(fresh, name);
  await switchTab(tabs.indexOf(fresh[0]), false);
  // looked up again: the switch may have moved it
  if (home && tabs.includes(home)) closeTab(tabs.indexOf(home));
  return true;
}

// repositories a folder's list picks itself, more start unpicked: a repo tool checkout of hundreds would open as many tabs
const PICK_ALL_MAX = 12;

/** Folder `top` holds repositories `found` without being one: several picked open as a tab group named after it, one alone in its own tab; false when none is. */
function pickRepos(top: string, found: [string, string][]) {
  const many = (n: number) => plural(n, "repository", "repositories");
  const boxes = found.map(() => h("input", { type: "checkbox", checked: found.length <= PICK_ALL_MAX }));
  const rows = found.map(([path], i) => h("label", { className: "pick-repo", title: found[i][1] }, boxes[i], path));
  const all = h("input", { type: "checkbox", title: "Select every repository shown" });
  const filter = h("input", { placeholder: "Filter repositories", spellcheck: false });
  const go = h("button", { className: "primary" });
  const paint = () => {
    const n = boxes.filter((b) => b.checked).length;
    go.textContent = `Open ${many(n)}`;
    go.disabled = !n;
    [all.checked, all.indeterminate] = [n === found.length, n > 0 && n < found.length];
  };
  boxes.forEach((b) => (b.onchange = paint));
  // the rows the filter shows, all of them picked or none
  all.onchange = () => {
    rows.forEach((r, i) => {
      if (!r.hidden) boxes[i].checked = all.checked;
    });
    paint();
  };
  filter.oninput = () => rows.forEach((r, i) => (r.hidden = !found[i][0].toLowerCase().includes(filter.value.trim().toLowerCase())));
  paint();
  return new Promise<boolean>((done) => {
    go.onclick = () => {
      hideDialog();
      done(openGroup(basename(top), found.filter((_, i) => boxes[i].checked).map(([, full]) => full)));
    };
    showDialog(`${basename(top)} contains ${many(found.length)}\nThe folder itself is not a repository. If you select several, they open as a tab group.`, [h("div", { className: "dlg-row" }, h("label", { className: "pick-repo" }, all, "All"), filter), h("div", { className: "pick-repos" }, ...rows)], [go], () => done(false), "pick-repos-dlg");
    filter.focus();
  });
}

/** Open `path` in its existing tab, the current Home tab, or a new tab. */
export async function openRepo(path: string): Promise<boolean> {
  let root: string;
  try {
    root = await invoke<string>("repo_root", { path });
  } catch (e) {
    // no git at all: the repository stays in the recent list
    if (noGit(String(e))) return say(String(e), true), false;
    // another user's folder (WSL, a share): git's refusal names it as safe.directory wants it
    const named = String(e).match(/safe\.directory (.+)/)?.[1].trim();
    // shell-quoted only when it needs to be
    const safe = named?.startsWith("'") ? named.slice(1, -1).split("'\\''").join("'") : named;
    if (safe) {
      // a start on that folder: the splash would cover the question
      $("splash").hidden = true;
      return (await ask(`Git refuses to open ${path} because the folder belongs to another user, which happens with WSL and network folders. Trust it from now on?`, "Trust folder")) &&
        invoke("trust_folder", { dir: safe }).then(() => openRepo(path), (e) => (say(String(e), true), false));
    }
    // a folder without a repository: one made there on demand
    // a worktree whose repository moved says "not a git repository: <its gitdir>": init cannot mend it
    if (/not a git repository \(or any/.test(String(e))) {
      $("splash").hidden = true;
      // a folder of repositories, as a repo tool or west checkout: some of them open together
      const found = await run<[string, string][]>("find_repos", { dir: path }).catch((): [string, string][] => []);
      if (found.length) return pickRepos(path, found);
      return (await ask(`${path} is not a git repository. Initialize a repository there?`, "Init repository")) &&
        invoke("init", { path }).then(() => openRepo(path), (e) => (say(String(e), true), false));
    }
    // a recent repository that moved or was deleted leaves the list
    if (!recentRepos().includes(path)) {
      say(String(e), true);
      return false;
    }
    forgetRecent(path);
    if (!repo) renderRecent();
    toast(`Removed ${basename(path)} from the recent list`, `${path} cannot be opened:\n${e}`, "info");
    return false;
  }
  // ten fit on the home screen
  store("recent", JSON.stringify([root, ...recentRepos().filter((r) => r !== root)].slice(0, 10)));
  const i = tabs.findIndex((t) => t.repo === root);
  if (i >= 0) {
    // a Home tab that only led to an already open repo has no reason to stay
    const home = tabs[active].repo || tabs[active].settings ? -1 : active;
    await switchTab(i);
    if (home >= 0) closeTab(home);
  } else if (tabs[active].repo || tabs[active].settings) {
    tabs.push(newTab(root));
    await switchTab(tabs.length - 1);
  } else {
    replaceTab(newTab(root));
    await switchTab(active, false);
  }
  return true;
}

/** Show `t` in the open tab's place: it keeps that tab's group. */
export function replaceTab(t: Tab) {
  t.group = tabs[active].group;
  tabs[active] = t;
}

function renderRecent() {
  const forget = (r: string) => (e: Event) => {
    e.stopPropagation();
    forgetRecent(r);
    renderRecent();
  };
  $("recent").replaceChildren(
    ...recentRepos().slice(0, 10).map((r) =>
      h(
        "div",
        { className: "recent", title: r, onclick: () => openRepo(r) },
        h("b", { textContent: basename(r) }),
        h("small", { textContent: r }),
        h("button", { textContent: "×", title: "Remove from the recent list", onclick: forget(r) }),
      ),
    ),
  );
}

// a repository gh's signed-in account on `host` can clone: `owner` its user or organization, `url` in the protocol gh's git operations use there, `pushed` an ISO date
type GhRepo = { host: string; owner: string; name: string; url: string; about: string; pushed: string };

/** The hosts gh knows, each with whether it is signed in there and whether its git operations use ssh; none without gh or an answer. */
async function ghHosts() {
  // gh answers from the open repository's folder: e2e/bin's gh finds its answers beside it
  const status = await run<string>("gh_auth_status", { repo: repo || "." }, true).catch(() => "");
  // one block per host: "host\n  ✓ Logged in to host account …\n  - Git operations protocol: ssh", before gh 2.40 "… as …\n  ✓ Git operations for host configured to use ssh protocol."
  // a host block's first line is the host, unindented: gh's other lines start with a mark or a space
  return status
    .split(/\n(?=\S)/)
    .filter((b) => /^[\w.-]+(:\d+)?\n/.test(b))
    .map((b) => ({ host: b.split("\n")[0].trim(), signedIn: b.includes("Logged in to"), ssh: /protocol: ssh|use ssh protocol/.test(b) }));
}

// repositories per gh API call: each page within gh's 30 s, the first shown in about a second
const GH_PAGE = 100;
// pages asked at most per host: a server that ignores the page number does not loop forever
const GH_PAGES = 100;

/** The repositories gh's account on `host` lists, handed to `got` a page at a time, their URLs over ssh when `ssh`, else https. */
async function ghHostRepos(host: string, ssh: boolean, got: (page: GhRepo[]) => void) {
  for (let page = 1; page <= GH_PAGES; page++) {
    const args = ["api", "--hostname", host, `user/repos?per_page=${GH_PAGE}&sort=pushed&page=${page}`, "--jq", ".[] | {full_name, ssh_url, clone_url, description, pushed_at}"];
    const out = await run<string>("gh", { repo: repo || ".", args }, true);
    const repos = out
      .split("\n")
      .filter(Boolean)
      .map((line): GhRepo => {
        const r = JSON.parse(line), [owner, name] = r.full_name.split("/");
        return { host, owner, name, url: ssh ? r.ssh_url : r.clone_url, about: r.description ?? "", pushed: r.pushed_at ?? "" };
      });
    got(repos);
    if (repos.length < GH_PAGE) return;
  }
}

// gh's repositories as the last clone dialog got them, kept across launches: the next dialog shows them while gh answers again
const GH_REPOS_KEY = "gh-repos";

/** Clone dialog: where to (typed or browsed, remembered), the URL, typed or picked from gh's repositories, then the folder name, from the URL until edited. */
export function cloneDialog() {
  const recent = recentRepos()[0] ?? "";
  const parent = h("input", { value: store("clone-dir") ?? recent.slice(0, recent.lastIndexOf("/")), spellcheck: false });
  const url = h("input", { spellcheck: false, placeholder: "git@host:org/repo.git or https://host/org/repo.git" });
  const name = h("input", { spellcheck: false });
  const at = h("span", { className: "clone-at" });
  const fullLabel = h("label", { textContent: "Full path" }), full = h("div", { className: "dlg-row" }, at, "/", name);
  const go = h("button", { className: "primary", textContent: "Clone" });
  const bar = h("progress", { max: 100, value: 0 }), step = h("small");
  const progress = h("div", { className: "clone-progress", hidden: true }, step, bar);
  // gh's repositories in folders per host and owner, once gh is signed in: the filter narrows them down, a click puts one's URL there
  // turning from the start: the last dialog's list shows while gh is asked again
  const spinner = h("span", { className: "spinner", title: "Loading repositories from gh" });
  const search = h("input", { className: "clone-search", placeholder: "Filter repositories", spellcheck: false });
  const listHead = h("div", { className: "clone-repos-head", hidden: true }, h("label", { textContent: "Repositories to clone" }, spinner), search);
  const list = h("div", { className: "clone-repos", hidden: true });
  // hosts in the order they answered: a folder drawn never moves down for a later one
  let hosts: string[] = [], repos: GhRepo[] = [], hits: GhRepo[] = [];
  // folders the reader opened or shut: hosts start open, owners shut, any folder with a match to the typed text open
  const flipped = new Set<string>();
  const folderRow = (key: string, depth: number, icon: string, name: string, n: number, open: boolean) => {
    const row = h("div", { className: "folder", onclick: () => (flipped.has(key) ? flipped.delete(key) : flipped.add(key), paint()) }, h("span", { className: "twisty", textContent: open ? "▾" : "▸" }), ico(icon), name, h("small", { textContent: String(n) }));
    row.style.paddingLeft = `${8 + depth * 20}px`;
    row.style.setProperty("--depth", String(depth));
    return row;
  };
  const repoRow = (r: GhRepo) => {
    const row = h("div", { className: `repo${r.url === url.value.trim() ? " on" : ""}`, title: r.url, onclick: () => ((url.value = r.url), paint()) }, h("b", { textContent: r.name }), h("small", { textContent: r.about }));
    row.style.paddingLeft = "48px";
    row.style.setProperty("--depth", "2");
    return row;
  };
  const ownerRows = (host: string, theirs: GhRepo[], typed: boolean) =>
    [...new Set(theirs.map((r) => r.owner))].flatMap((owner) => {
      const key = `${host}/${owner}`, mine = theirs.filter((r) => r.owner === owner), open = typed || flipped.has(key);
      return [folderRow(key, 1, open ? ICONS.folderOpen : ICONS.folder, owner, mine.length, open), ...(open ? mine.map(repoRow) : [])];
    });
  const paintRepos = () => {
    const q = search.value.trim().toLowerCase();
    // in the order drawn, for Enter to take the first: hosts, owners A-Z, the last pushed first
    hits = repos
      .filter((r) => `${r.owner}/${r.name}`.toLowerCase().includes(q))
      .sort((a, b) => hosts.indexOf(a.host) - hosts.indexOf(b.host) || a.owner.localeCompare(b.owner, undefined, { sensitivity: "base" }) || b.pushed.localeCompare(a.pushed));
    const rows = hosts.flatMap((host) => {
      const theirs = hits.filter((r) => r.host === host), open = !!q || !flipped.has(host);
      if (!theirs.length) return [];
      return [folderRow(host, 0, ICONS.globe, host, theirs.length, open), ...(open ? ownerRows(host, theirs, !!q) : [])];
    });
    const none = spinner.hidden ? h("div", { className: "clone-none", textContent: repos.length ? "No repository matches" : "No repositories" }) : "";
    list.replaceChildren(...(rows.length ? rows : [none]));
  };
  // a typed name sticks, an emptied one follows the URL again
  let named = false;
  const paint = () => {
    paintRepos();
    if (!named) name.value = repoName(url.value);
    at.textContent = parent.value.trim().replace(/\/+$/, "");
    at.title = at.textContent;
    fullLabel.hidden = full.hidden = !url.value.trim();
    // a gh answer repaints during a clone: Clone stays off until it ends
    go.disabled = cloning || !parent.value.trim() || !url.value.trim() || !name.value.trim();
  };
  parent.oninput = url.oninput = paint;
  name.oninput = () => ((named = !!name.value), paint());
  // Cancel stops the clone; the ×, Esc or a click beside only close the dialog, the clone goes on behind
  let cloning = false, cancelled = false;
  // a closed dialog stays in the page, hidden, until another one takes its place
  const shown = () => go.isConnected && !$("dialog").hidden;
  const submit = async () => {
    if (go.disabled) return;
    go.disabled = true;
    go.textContent = "Cloning…";
    [cloning, cancelled] = [true, false];
    // git's steps one after the other, each from 0 to 100 %
    [step.textContent, bar.value, bar.hidden, progress.hidden] = ["Connecting…", 0, false, false];
    const stop = await listen<[string, number]>("clone-progress", ({ payload: [what, pct] }) => ((step.textContent = `${what} ${pct}%`), (bar.value = pct)));
    try {
      const path = await run<string>("clone", { parent: parent.value.trim(), url: url.value.trim(), name: name.value.trim() }).finally(stop);
      store("clone-dir", parent.value.trim());
      // closed meanwhile: another dialog may be up by now
      if (shown()) hideDialog();
      if (behind) {
        behind.el.querySelector("b")!.textContent = `Cloned ${name.value.trim()}`;
        // nothing left to stop: greyed, saying why
        Object.assign(behind.el.querySelector<HTMLElement>(".clone-stop")!, { className: "clone-stop off", title: "The clone is done" });
        behind.fade();
      }
      await openRepo(path);
    } catch (e) {
      behind?.dismiss();
      // the dialog still up says it where the progress was, to try again from; closed, a toast does
      const here = shown();
      if (cancelled && !here) toast("Clone cancelled", `${name.value.trim()} was not cloned.`, "info");
      else if (!cancelled && here) say(String(e), true);
      else if (!cancelled) toast(`Clone of ${name.value.trim()} failed`, String(e), "err");
      go.textContent = "Clone";
      [step.textContent, bar.hidden, progress.hidden] = ["Clone cancelled", true, !(cancelled && here)];
      // over before the repaint: Clone on again, to try again
      cloning = false;
      paint();
    }
    [cloning, behind] = [false, null];
  };
  // the dialog closed on a clone going on: its progress carries on in a toast, which goes 10 s on, but not before the clone ends
  let behind: ReturnType<typeof toast> | null = null;
  const background = () => {
    if (!cloning) return;
    behind = toast(`Cloning ${name.value.trim()}…`, "", "info", true);
    // the dialog's Cancel, carried over too: the toast's × only puts it away
    const stop = h("button", { className: "clone-stop", textContent: "Cancel", onclick: () => ((cancelled = true), invoke("clone_cancel")) });
    behind.el.querySelector(".t-body")!.append(progress, stop);
  };
  for (const i of [parent, url, name]) i.onkeydown = (e) => void (e.key === "Enter" && submit());
  search.oninput = paint;
  // Enter in the filter takes the first repository it shows; an empty filter shows none, its folders shut
  search.onkeydown = (e) => {
    if (e.key !== "Enter" || !search.value.trim() || !hits.length) return;
    url.value = hits[0].url;
    paint();
  };
  go.onclick = submit;
  const browse = async () => {
    const p = await pickDir("Select a folder to clone into");
    if (p) (parent.value = p), paint();
  };
  showDialog(
    "Clone a repository",
    [h("label", { textContent: "Where to clone to" }), h("div", { className: "dlg-row" }, parent, h("button", { textContent: "Browse…", onclick: browse })), h("label", { textContent: "URL" }), url, listHead, list, fullLabel, full, progress],
    [go],
    background,
    "clone-dlg",
  );
  const cancel = $("dialog").querySelector<HTMLButtonElement>(".clone-dlg .dlg-actions button")!;
  // a clone going on stops and the dialog stays, to try again; else it closes
  cancel.onclick = () => (cloning ? ((cancelled = true), invoke("clone_cancel")) : hideDialog());
  paint();
  url.focus();
  // the last dialog's list at once; gh's hosts, then each host's list, replace it as they come, the spinner turning until the last
  repos = JSON.parse(store(GH_REPOS_KEY) ?? "[]") as GhRepo[];
  hosts = [...new Set(repos.map((r) => r.host))];
  listHead.hidden = list.hidden = !repos.length;
  paint();
  void ghHosts().then((known) => {
    const names = known.map((f) => f.host), found = known.filter((f) => f.signedIn);
    // a host gh no longer names drops out, from the kept list too; one it cannot reach now, offline, keeps its list
    [repos, hosts] = [repos.filter((r) => names.includes(r.host)), hosts.filter((host) => names.includes(host))];
    store(GH_REPOS_KEY, JSON.stringify(repos));
    let pending = found.length;
    listHead.hidden = list.hidden = !pending && !repos.length;
    spinner.hidden = !pending;
    paint();
    // a host's pages join its kept list, which goes once the last page is in: a repository gone since leaves then
    const loadHost = async (host: string, ssh: boolean) => {
      const kept = repos.filter((r) => r.host === host), fresh: GhRepo[] = [];
      const show = (done: boolean) => {
        const seen = new Set(fresh.map((r) => r.url));
        repos = [...repos.filter((r) => r.host !== host), ...fresh, ...(done ? [] : kept.filter((r) => !seen.has(r.url)))];
        if (!hosts.includes(host)) hosts = [...hosts, host];
        paint();
      };
      await ghHostRepos(host, ssh, (page) => (fresh.push(...page), show(false)));
      show(true);
      store(GH_REPOS_KEY, JSON.stringify(repos));
    };
    for (const { host, ssh } of found)
      loadHost(host, ssh)
        .catch(() => {})
        .finally(() => {
          pending--;
          spinner.hidden = pending === 0;
          paint();
        });
  });
}

// ssh asking for a key's passphrase, or git for https credentials, while krill runs them
listen<string>("askpass", ({ payload: prompt }) => {
  const secret = /passphrase|password/i.test(prompt);
  const reply = (answer: string | null) => invoke("askpass_reply", { answer });
  dialog(/passphrase/i.test(prompt) ? "SSH key passphrase" : "Sign in", [[prompt, "", secret ? "password" : "text"]], "OK", ([v]) => reply(v), [], () => reply(null));
});

// remotes whose branches all leave the graph, new ones included
export const hiddenRemotes = (): string[] => JSON.parse(store(`hidden-remotes:${repo}`) ?? "[]");
// refs and stash hashes flipped one by one: hidden, or for a hidden remote's branch, shown again
const flippedRefs = (): string[] => JSON.parse(store(`hidden-refs:${repo}`) ?? "[]");
// the same for every repository: a tab switch never refolds the sidebar
export const FOLDS_KEY = "sidebar-folds";
export const sideFolds = (): Record<string, boolean> => JSON.parse(store(FOLDS_KEY) ?? "{}");
/** A remote branch's "remote/branch", or an upstream's, cut at its remote: the longest configured name it starts with, a remote's name may hold a slash; none configured, at the first slash. */
export function splitRemote(full: string): [string, string] {
  const remote = refs.remotes.filter((r) => full.startsWith(`${r}/`)).reduce((a, b) => (b.length > a.length ? b : a), "") || full.slice(0, full.indexOf("/"));
  return [remote, full.slice(remote.length + 1)];
}
const remoteOf = (ref: string) => (ref.startsWith("refs/remotes/") ? splitRemote(ref.slice("refs/remotes/".length))[0] : "");

// whether the graph leaves out the remote branches no local branch has: see notLocal
const localOnlyKey = () => `remote-local-only:${repo}`;
export const isLocalOnly = () => store(localOnlyKey()) === "on";
/** The remote branches no local branch has, under the same name or as its upstream. */
function notLocal() {
  const heads = refs.refs.filter((r) => r.name.startsWith("refs/heads/"));
  const names = new Set(heads.map((r) => r.name.slice("refs/heads/".length))), upstreams = new Set(heads.map((r) => r.upstream));
  return new Set(
    refs.refs
      .filter((r) => remoteOf(r.name) && !r.name.endsWith("/HEAD"))
      .map((r) => r.name)
      .filter((k) => {
        const full = k.slice("refs/remotes/".length);
        return !names.has(splitRemote(full)[1]) && !upstreams.has(full);
      }),
  );
}

// what the graph leaves out, as of its last paint: refs, stash hashes and hidden remotes' names
export let hiddenSet = new Set<string>();
export function updateHidden() {
  const remotes = hiddenRemotes(), flipped = new Set(flippedRefs()), off = isLocalOnly() ? notLocal() : new Set<string>();
  hiddenSet = new Set([...remotes, ...[...flipped].filter((k) => !remoteOf(k))]);
  for (const r of refs.refs) if (remoteOf(r.name) && (remotes.includes(remoteOf(r.name)) || off.has(r.name)) !== flipped.has(r.name)) hiddenSet.add(r.name);
}

/** The log's ref patterns to leave out, and the remote branches shown again past them. */
function graphFilter() {
  const remotes = hiddenRemotes(), flipped = new Set(flippedRefs().filter((k) => k.startsWith("refs/")));
  const ofHidden = (k: string) => remotes.includes(remoteOf(k));
  const local = [...flipped].filter((k) => !remoteOf(k));
  // Local only: every remote branch out, the shown ones named back, as many as the local branches; one argument each for the hidden ones would outgrow Windows' command line
  if (isLocalOnly()) {
    const off = notLocal(), shown = refs.refs.map((r) => r.name).filter((k) => remoteOf(k) && !k.endsWith("/HEAD") && (ofHidden(k) || off.has(k)) === flipped.has(k));
    return { hide: ["refs/remotes/*", ...local], show: shown };
  }
  return { hide: [...remotes.map((r) => `refs/remotes/${r}/*`), ...[...flipped].filter((k) => !ofHidden(k))], show: [...flipped].filter((k) => ofHidden(k) && findRef(k)) };
}

/** Show or hide `key` in the menus that offer it. */
export const hideItem = (key: string): MenuItem => [hiddenSet.has(key) ? "Show" : "Hide", () => toggleHidden(key)];

export function toggleHidden(key: string) {
  const list = flippedRefs();
  store(`hidden-refs:${repo}`, JSON.stringify(list.includes(key) ? list.filter((x) => x !== key) : [...list, key]));
  redraw();
}

/** Hide or show the remote branches no local branch has: the ones flipped one by one follow it again. */
export function toggleLocalOnly() {
  const off = notLocal();
  store(localOnlyKey(), isLocalOnly() ? "off" : "on");
  store(`hidden-refs:${repo}`, JSON.stringify(flippedRefs().filter((k) => !off.has(k))));
  redraw();
}

/** Hide or show all of `name`'s branches: the ones flipped one by one follow it again. */
export function toggleRemote(name: string) {
  const remotes = hiddenRemotes();
  store(`hidden-remotes:${repo}`, JSON.stringify(remotes.includes(name) ? remotes.filter((r) => r !== name) : [...remotes, name]));
  store(`hidden-refs:${repo}`, JSON.stringify(flippedRefs().filter((k) => remoteOf(k) !== name)));
  redraw();
}

/** A row that is no commit of the log (WIP, a stash, uncommitted lines), shaped like one. */
export const fakeCommit = (hash: string, parents: string[], subject: string): Commit => ({ hash, parents, author: "", time: 0, refs: [], subject, body: "" });
export const findRef = (name: string) => refs.refs.find((r) => r.name === name);
// this checkout's entry, else the main one
export const thisWorktree = () => refs.worktrees.find((w) => w.path === repo) ?? refs.worktrees[0];

export const isHead = (c: Commit) => c.refs.some((r) => r === "HEAD" || r.startsWith("HEAD -> "));
// the tags on each remote, per repository, asked after each fetch and push: a remote left out is unknown
export const remoteTags = new Map<string, Record<string, string[]>>();
/** Ask the remotes which tags they have; the labels repaint when that changed. */
function loadRemoteTags() {
  const r = repo;
  run<Record<string, string[]>>("remote_tags", {}, true).then(
    (t) => {
      const was = JSON.stringify(remoteTags.get(r));
      remoteTags.set(r, t);
      if (r === repo && JSON.stringify(t) !== was) redraw();
    },
    () => {},
  );
}
// when each repository was last fetched in the background
const fetchedAt = new Map<string, number>();
// repositories whose background fetch was told to need a passphrase or password, once a run
const toldAuth = new Set<string>();
// the Settings tab's background fetch: on unless turned off, every few minutes
export const fetchMinutes = () => Number(store("fetch-minutes")) || 5;
/** A quiet fetch of the open repository, `gap` ms after its last at the soonest: ahead/behind and remote branches stay fresh; failures (offline) stay silent. */
export function autoFetch(gap = 60_000) {
  const r = repo;
  // timed from its start, a few seconds early allowed: the minute tick would otherwise just miss it
  if (!r || store("auto-fetch") === "off" || Date.now() - (fetchedAt.get(r) ?? 0) < gap - 5_000 || document.body.classList.contains("busy")) return;
  const started = Date.now();
  // never twice at once: on a dead network one can hang for minutes
  fetchedAt.set(r, Infinity);
  run<string>("git_op", { op: "auto-fetch", arg: "" }, true).then(
    (out) => {
      fetchedAt.set(r, started);
      if (r === repo) (loadRemoteTags(), loadPrs());
      // with several remotes git names each one even when nothing came
      if (r === repo && out.split("\n").some((l) => l.trim() && !l.startsWith("Fetching "))) refresh();
    },
    (e) => {
      fetchedAt.set(r, started);
      if (!String(e).includes("krill: needs a passphrase or password") || toldAuth.has(r)) return;
      toldAuth.add(r);
      toast(`Auto-fetch skipped: ${aliases()[r] ?? basename(r)}`, "The remote needs a passphrase or password, and a background fetch cannot ask for one. Use Fetch to enter it.", "info");
    },
  );
}
export const openPicked = async () => {
  // a tab each, the last one picked in front
  for (const p of await pickDirs("Select folders to open")) await openRepo(p);
};
