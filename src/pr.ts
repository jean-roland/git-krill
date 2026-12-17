// Pull requests through gh: the sidebar's list, their numbers on branch labels, a pull request's page with its files, and new ones.
import { ThreadAt, diffFile, openDiff, paintThreads, showThread } from "./diff";
import { jumpTo, openWorktree, webUrl, worktreeOf } from "./graph";
import { renderPanel } from "./panel";
import { planOpen } from "./rebase";
import { Change, Commit, busy, commits, fakeCommit, findRef, gitOp, pushBranch, redraw, refs, repo, run, runFixed, selection, splitRemote, status, thisWorktree } from "./repo";
import { applySuggestions, splitLines, suggestionIn } from "./core.js";
import { $, ICONS, MenuItem, ask as askYes, askName, copy, dateTimeText, dialog, esc, guideCodeBlocks, h, ico, keepingFocus, label, lineCounts, mod, openUrl, pickName, pickNames, plural, popup, sanitize, say, store, svg, toast } from "./ui";

type Check = { name?: string; context?: string; workflowName?: string; status?: string; conclusion?: string; state?: string; detailsUrl?: string; targetUrl?: string; startedAt?: string; completedAt?: string };
export type Pr = {
  number: number; title: string; body: string; author: User; createdAt: string; url: string; isDraft: boolean; isCrossRepository: boolean;
  headRefName: string; headRefOid: string; baseRefName: string; statusCheckRollup: Check[];
  // a team asked for review has no login, its name instead
  assignees?: User[]; reviewRequests?: { login?: string; name?: string }[];
};
type User = { login: string; id?: number } | null;
// the REST answers: their ids tie review comments to their review
type Review = { id: number; user: User; body: string; state: string; submitted_at?: string };
type Note = { id: number; user: User; body: string; created_at: string };
// GitHub's stacked pull requests: a stack's entries, position 1 on its base branch
type Stacked = { number: number; title: string; url: string; headRefName: string; state: string; mergeStateStatus: string; reviewDecision: string | null };
type Stack = { number: number; baseRefName: string; entries: { nodes: { position: number; pullRequest: Stacked }[] } };
// line: null once outdated, or on a file's thread; start_line: a range's first line, null for one line, on start_side; side: LEFT for the old side's line
type Inline = Note & { in_reply_to_id?: number; pull_request_review_id: number; path: string; line: number | null; original_line: number | null; start_line?: number | null; start_side?: "LEFT" | "RIGHT" | null; side?: "LEFT" | "RIGHT"; subject_type?: "line" | "file"; diff_hunk: string };

const FIELDS = "number,title,body,author,createdAt,url,isDraft,isCrossRepository,headRefName,headRefOid,baseRefName,statusCheckRollup,assignees,reviewRequests";
const HELP: Record<string, string> = {
  "gh-missing": "Install the GitHub CLI (gh) to use pull requests",
  "gh-auth": "Sign in to the GitHub CLI (gh auth login) to use pull requests",
  "no-remote": "No remote to get pull requests from",
  "no-github": "Pull requests need a GitHub remote",
  loading: "Asking gh for pull requests",
};

// per repository: the remote pull requests go to, as host/owner/name for gh, its open ones, or why gh could not list them
type Pulls = { remote: string; slug: string; list: Pr[]; why: string };
const pulls = new Map<string, Pulls>();
export const pullsHere = () => pulls.get(repo);
// gh's answer for each GitHub repository and when: worktrees and tabs of one share it for a minute
const asked = new Map<string, { at: number; got: Pr[] | string }>();
// each one's asks, numbered: an older answer landing after a newer one is dropped
const asking = new Map<string, number>();

/** The open pull requests of upstream in a fork, else origin, else the first remote: gh's last answer for it, unless `fresh` or a minute old; the sidebar and labels repaint when they changed. */
export async function loadPrs(fresh = false) {
  const r = repo, remote = ["upstream", "origin"].find((x) => refs.remotes.includes(x)) ?? refs.remotes[0] ?? "";
  const m = remote ? (await webUrl(remote).catch(() => "")).match(/^https:\/\/([^/]+)\/(.+)$/) : null;
  if (r !== repo) return;
  const slug = m ? `${m[1]}/${m[2]}` : "";
  // a sign-in or an install takes effect at the next look, not a minute later
  const hit = asked.get(slug), cached = !fresh && !!hit && hit.got !== "gh-auth" && hit.got !== "gh-missing" && Date.now() - hit.at < 60_000, ask = (asking.get(slug) ?? 0) + 1;
  if (m && !cached) asking.set(slug, ask);
  const got = !m
    ? remote ? "no-github" : "no-remote"
    : cached
      ? hit!.got
      : await run<string>("gh", { args: ["pr", "list", "-R", slug, "--limit", "100", "--json", FIELDS] }, true).then((out) => JSON.parse(out) as Pr[], (e) => String(e));
  if (m && !cached) {
    if (asking.get(slug) !== ask) return;
    asked.set(slug, { at: Date.now(), got });
  }
  const was = pulls.get(r);
  // offline: the last list stays; a server that is no GitHub says so plainly
  if (r !== repo || (typeof got === "string" && !HELP[got] && was?.list.length)) return;
  const why = typeof got !== "string" ? "" : HELP[got] ? got : /github|ghe\./i.test(slug) ? got.split("\n")[0] : "no-github";
  const now: Pulls = { remote, slug, list: typeof got === "string" ? [] : got, why };
  // known before Mine is first clicked: its filter shows at once
  if (!why) myLogin(slug.split("/")[0]);
  if (JSON.stringify(now) === JSON.stringify(was)) return;
  pulls.set(r, now);
  redraw();
  // the page on show follows its pull request: a push moved its head, an action changed it (the last answer wins over one an action's refresh raced), or only its checks ran
  const open = onShow && now.list.find((x) => x.number === onShow!.number);
  const but = (x: Pr) => JSON.stringify({ ...x, statusCheckRollup: [] });
  if (open && but(open) !== but(onShow!)) openPr(open, true);
  else if (open && JSON.stringify(open.statusCheckRollup) !== JSON.stringify(onShow!.statusCheckRollup)) paintChecks(open.statusCheckRollup);
}

/** The head commits of this repository's last 100 merged pull requests, as gh lists them; none without gh. */
export async function mergedHeads() {
  await loadPrs();
  const slug = pullsHere()?.slug;
  if (!slug) return new Set<string>();
  const out = await run<string>("gh", { args: ["pr", "list", "-R", slug, "--state", "merged", "--limit", "100", "--json", "headRefOid"] }, true).catch(() => "[]");
  return new Set((JSON.parse(out) as { headRefOid: string }[]).map((p) => p.headRefOid));
}

// checks running, beside a failed one too, or not listed yet: asked again while their page shows, their times moving on meanwhile
setInterval(() => {
  const checks = onShow?.statusCheckRollup ?? [];
  if (!onShow || $("pr").hidden || document.hidden || (checks.length > 0 && !checks.some((c) => outcomeClass(outcome(c)) === "wait"))) return;
  paintChecks(checks);
  loadPrs(true);
}, 30_000);

const FAILED = /FAILURE|ERROR|CANCELLED|TIMED_OUT|ACTION_REQUIRED|STARTUP_FAILURE/;
/** A check's outcome: a status's state, else a run's conclusion once it completed. */
const outcome = (c: Check) => c.state ?? (c.status === "COMPLETED" ? (c.conclusion ?? "") : "PENDING");
const outcomeClass = (o: string) => (FAILED.test(o) ? "fail" : /PENDING|EXPECTED/.test(o) ? "wait" : o === "SUCCESS" ? "pass" : "skip");

/** The checks of `pr` in one word, icon and line: any failed, else any running, else passed. */
function checksSum(pr: Pr): [string, string, string] {
  const all = pr.statusCheckRollup ?? [], out = all.map(outcome);
  const failed = out.filter((o) => FAILED.test(o)).length, waiting = out.filter((o) => /PENDING|EXPECTED/.test(o)).length;
  if (!all.length) return ["", "", "No checks"];
  if (failed) return ["fail", ICONS.close, `${failed} of ${all.length} checks failed`];
  if (waiting) return ["wait", ICONS.dot, `${waiting} of ${all.length} checks running`];
  return ["pass", ICONS.check, `${all.length} checks passed`];
}

// the signed-in gh account per host, asked once its pull requests are listed: gh's answer, and the ask for a page to wait on
const logins = new Map<string, string>();
const loginAsks = new Map<string, Promise<string>>();

/** The signed-in gh account on `host`, once gh answers; asked again after a failure. */
function loginOf(host: string) {
  const asked = loginAsks.get(host);
  if (asked) return asked;
  const ask = run<string>("gh", { args: ["api", "--hostname", host, "user", "--jq", ".login"] }, true).then(
    (out) => {
      logins.set(host, out.trim());
      if (isMineOnly()) redraw();
      return out.trim();
    },
    () => (loginAsks.delete(host), ""),
  );
  loginAsks.set(host, ask);
  return ask;
}

/** The signed-in gh account on `host`, "" until gh answers. */
function myLogin(host: string) {
  loginOf(host);
  return logins.get(host) ?? "";
}

// per GitHub repository: its worktrees and clones share the filters
const mineKey = () => `pr-mine:${pulls.get(repo)?.slug}`;
/** Whether the sidebar lists only the signed-in account's pull requests in this repository. */
export const isMineOnly = () => store(mineKey()) === "1";
export const toggleMineOnly = () => store(mineKey(), isMineOnly() ? "0" : "1");

/** Whether `me` opened `pr`, is assigned to it or is asked to review it. */
const isMine = (pr: Pr, me: string) => pr.author?.login === me || !!pr.assignees?.some((u) => u?.login === me) || !!pr.reviewRequests?.some((u) => u.login === me);

/** `p`'s pull requests, with Mine on the signed-in account's only: all until its login is known. */
function mineOf(p: Pulls) {
  const me = isMineOnly() ? myLogin(p.slug.split("/")[0]) : "";
  return me ? p.list.filter((pr) => isMine(pr, me)) : p.list;
}

const baseKey = () => `pr-base:${pulls.get(repo)?.slug}`;
/** The target branch the sidebar lists the pull requests into, "" for every one. */
export const prBase = () => store(baseKey()) ?? "";
export const setPrBase = (base: string) => store(baseKey(), base);

/** The pull requests of `list` into target branch `base`, all for "". */
const intoBase = (list: Pr[], base: string) => (base ? list.filter((pr) => pr.baseRefName === base) : list);

/** The pull requests the sidebar lists: the Mine filter's, into the filtered target branch. */
const shownPrs = (p: Pulls) => intoBase(mineOf(p), prBase());

/** How many pull requests the sidebar lists with Mine off. */
export const everyonesCount = () => intoBase(pulls.get(repo)?.list ?? [], prBase()).length;

/** The target branch menu: every target branch of this repository's pull requests, with as many as the sidebar would list, the filtered one ticked. */
export function baseItems(pick: (base: string) => void): MenuItem[] {
  const p = pulls.get(repo);
  if (!p) return [];
  const mine = mineOf(p), now = prBase();
  const item = (label: string, base: string): MenuItem => [`${label} (${intoBase(mine, base).length})${base === now ? "  ✓" : ""}`, () => pick(base)];
  // the filtered branch listed even once its last pull request is gone, ticked
  const bases = [...new Set(p.list.map((pr) => pr.baseRefName)).add(now)].filter(Boolean).sort();
  return [{ title: "Target branch", icon: ICONS.branch }, item("All branches", ""), null, ...bases.map((b) => item(b, b))];
}

/** The count on the sidebar's Pull requests header, of the ones it lists; null while gh is asked. */
export function prCount() {
  const p = pulls.get(repo);
  if (!p) return null;
  return p.why ? 0 : shownPrs(p).length;
}

/** The sidebar's pull requests, or why there are none. */
export function prRows() {
  const p = pulls.get(repo);
  if (!p) return [];
  if (p.why) return [h("div", { className: "item off", title: HELP[p.why] ?? p.why }, ico(ICONS.info), h("span", { className: "label", textContent: HELP[p.why] ?? p.why }))];
  return shownPrs(p).map((pr) => {
    const [cls, icon, checks] = checksSum(pr);
    return h(
      "div",
      {
        className: `item pr${pr.isDraft ? " draft" : ""}`,
        title: `#${pr.number} ${pr.title}${pr.isDraft ? " (draft)" : ""}\n${pr.author?.login}: ${pr.headRefName} → ${pr.baseRefName}\n${checks}`,
        onclick: () => openPr(pr),
        ondblclick: () => checkoutPr(pr),
        oncontextmenu: (e: MouseEvent) => popup(e, prMenu(pr)),
      },
      ...(cls ? [h("span", { className: `ico checks ${cls}`, innerHTML: svg(icon) })] : []),
      ico(ICONS.pr),
      h("span", { className: "label", textContent: pr.title }),
      h("small", { textContent: `#${pr.number}` }),
    );
  });
}

// git checks a branch out in one worktree only: the one that has it opens instead
/** Whether local branch `pr.headRefName` is the pull request's: a fork's only on its head commit, its name being anyone's. */
const ownBranch = (pr: Pr) => !pr.isCrossRepository || findRef(`refs/heads/${pr.headRefName}`)?.hash === pr.headRefOid;

async function checkoutPr(pr: Pr) {
  const own = ownBranch(pr), wt = own ? worktreeOf(pr.headRefName) : undefined, p = pulls.get(repo);
  if (!wt) return (own && pr.headRefName === status?.branch) || gitOp("pr-checkout", [String(pr.number), p!.slug]);
  // the page stays, as over a checkout here: the worktree shares the remotes, so their list too until its own comes
  if (p && !pulls.has(wt.path)) pulls.set(wt.path, p);
  carried = true;
  try {
    await openWorktree(wt.path);
  } finally {
    carried = false;
  }
}
// a checkout moving the page to another worktree's tab: the tab switch leaves it open
let carried = false;
/** Why `pr`'s checkout is greyed, or where it goes: its branch checked out here, in another worktree, or not yet. */
function checkoutWhy(pr: Pr): [boolean, string, string | undefined] {
  const own = ownBranch(pr), wt = own && worktreeOf(pr.headRefName);
  // checked out in a linked worktree: still worth its icon
  if (own && pr.headRefName === status?.branch) return refs.worktrees.indexOf(thisWorktree()) > 0 ? [true, `${pr.headRefName} is already checked out in this worktree`, ICONS.worktree] : [true, `${pr.headRefName} is already checked out`, undefined];
  return wt ? [false, `Open the worktree ${wt.path}, where ${pr.headRefName} is checked out`, ICONS.worktree] : [false, `Check out ${pr.headRefName}`, undefined];
}

function prMenu(pr: Pr): MenuItem[] {
  const [here, why, icon] = checkoutWhy(pr);
  return [
    { title: `#${pr.number} ${pr.title}`, icon: ICONS.pr },
    ["Open", () => openPr(pr)],
    ["Checkout branch", here ? null : () => checkoutPr(pr), why, icon],
    ["Open in browser", () => openUrl(pr.url)],
    null,
    ["Copy link", () => copy(pr.url)],
    ["Copy branch name", () => copy(pr.headRefName)],
  ];
}

/** The open pull request from branch `name` at commit `hash`: a fork's only on its own commit, its branch name being anyone's. */
export const prOf = (name: string, hash: string) => pulls.get(repo)?.list.find((p) => p.headRefName === name && (!p.isCrossRepository || p.headRefOid === hash));

export const prChip = (pr: Pr) =>
  h("span", {
    className: "pr-n",
    textContent: `#${pr.number}`,
    title: `Pull request #${pr.number}: ${pr.title}`,
    onclick: (e: MouseEvent) => (e.stopPropagation(), openPr(pr)),
    ondblclick: (e: MouseEvent) => e.stopPropagation(),
  });

/** A branch menu's pull request item: its open one, else a new one, greyed with the reason it cannot be. */
export function prItems(name: string, remote: boolean, hash: string): MenuItem[] {
  const p = pulls.get(repo), pr = prOf(remote ? splitRemote(name)[1] : name, hash);
  if (pr) return [[`Open pull request #${pr.number}`, () => openPr(pr)]];
  const repoWhy = !p ? HELP.loading : p.why ? (HELP[p.why] ?? p.why) : "";
  if (remote) return [["Create pull request…", repoWhy ? null : () => createPr(`refs/remotes/${name}`), repoWhy]];
  // the current branch is pushed on the way: another one would need its own checkout
  const why = repoWhy || (pushed(name) || name === status?.branch ? "" : "Check out and push this branch first");
  return [["Create pull request…", why ? null : () => createPr(`refs/heads/${name}`), why]];
}

/** The section's +: a pull request from the checked out branch, its open one if any, else why not. */
export function newPr() {
  const b = status?.branch, item = b ? prItems(b, false, findRef(`refs/heads/${b}`)?.hash ?? "")[0] : null;
  if (Array.isArray(item) && typeof item[1] === "function") return item[1]();
  toast("Cannot create a pull request", Array.isArray(item) ? (item[2] ?? "") : "Check out a branch first.", "info");
}

/** Whether local `branch` is where it pushes, all of it: on its upstream, or on its push destination where that is another, as for a repo tool's branch following main. */
const pushed = (branch: string) => {
  const r = findRef(`refs/heads/${branch}`);
  if (r?.push && r.push !== r.upstream) return findRef(`refs/remotes/${r.push}`)?.hash === r.hash;
  return !!r?.upstream && !/ahead|gone/.test(r.track);
};

/** Where local branch `ref` is on the server, "<remote>/<name>": its push destination, as a repo tool's branch following main has, else its upstream; "" for none. */
const serverOf = (ref: string) => findRef(ref)?.push || findRef(ref)?.upstream || "";

/** `gh pr create` from branch `ref`, a local one pushed first when the server lacks it; title and description from its last commit. */
/** The branches of `p`'s remote, the pull requests' repository, as last fetched, but HEAD and `except` (remote/branch). */
function serverBranches(p: Pulls, except: string) {
  const prefix = `refs/remotes/${p.remote}/`;
  return refs.refs
    .filter((r) => r.name.startsWith(prefix))
    .map((r) => r.name.slice(prefix.length))
    .filter((b) => b !== "HEAD" && `${p.remote}/${b}` !== except);
}

function createPr(ref: string) {
  const p = pulls.get(repo)!, tip = commits.find((c) => c.hash === findRef(ref)?.hash);
  const local = ref.startsWith("refs/heads/"), name = ref.replace(/^refs\/(heads|remotes)\//, "");
  const branch = local ? name : splitRemote(name)[1], onServer = local ? serverOf(ref) : name;
  const bases = serverBranches(p, onServer).map((b): [string, string] => [b, b]);
  const make = async ([title, body, base]: string[], draft: boolean) => {
    if (!title) return;
    if (local && !pushed(branch)) {
      const r = findRef(ref);
      const ok = r?.upstream && r.track !== "[gone]" ? await pushBranch(branch) : await gitOp("push-upstream", [refs.remotes.includes("origin") ? "origin" : p.remote, branch]);
      if (!ok) return;
    }
    const [remote, upBranch] = splitRemote(local ? serverOf(ref) : name);
    try {
      // from a fork: its owner names the branch
      const owner = remote === p.remote ? "" : `${(await webUrl(remote)).split("/").slice(-2)[0]}:`;
      const args = ["pr", "create", "-R", p.slug, `--head=${owner}${upBranch}`, `--title=${title}`, `--body=${body}`, ...(base ? [`--base=${base}`] : []), ...(draft ? ["--draft"] : [])];
      const url = (await run<string>("gh", { args })).trim();
      toast(`Created pull request #${url.match(/\/pull\/(\d+)/)?.[1] ?? ""}`, url, "info");
      loadPrs(true);
    } catch (e) {
      toast("Could not create the pull request", HELP[String(e)] ?? String(e), "err");
    }
  };
  dialog(
    `Create a pull request from ${name}`,
    [["Title", tip?.subject ?? branch], ["Description", tip?.body ?? "", "textarea"], ["Base branch", "", "select", [["", "Default branch"], ...bases]]],
    "Create",
    (v) => make(v, false),
    [["Create draft", (v) => make(v, true)]],
  );
  addPreview($("dialog").querySelector("textarea")!, p.remote);
  showPrLines(ref, `refs/remotes/${p.remote}/`);
}

/** The lines a pull request from `ref` adds and deletes, from where it left the base branch picked in the open dialog, beside that branch's label; none when git does not know the base, as a default branch no fetch named. */
function showPrLines(ref: string, prefix: string) {
  const base = $("dialog").querySelector("select")!, counts = h("span", { className: "dlg-lines" });
  (base.previousElementSibling as HTMLElement).append(counts);
  const count = async () => {
    // by name: the default branch is the remote's HEAD, a ref the sidebar's list leaves out
    const picked = base.value, from = `${prefix}${picked || "HEAD"}`;
    counts.replaceChildren();
    const lines = await run<string>("merge_base", { a: from, b: ref }, true)
      .then((since) => run<[number, number]>("line_stats", { hash: ref, parent: since }, true))
      .catch(() => null);
    // another base picked meanwhile
    if (lines && base.value === picked) counts.replaceChildren(lineCounts(lines));
  };
  base.onchange = count;
  count();
}

/** A Preview button on `text`'s label: the description as the server will show it, Write back to the text. */
function addPreview(text: HTMLTextAreaElement, remote: string) {
  // the label names the text: a click on it would otherwise press the button inside it
  const label = text.previousElementSibling as HTMLLabelElement;
  text.id = "dlg-text";
  label.htmlFor = text.id;
  label.append(previewButton(text, remote));
}

/** The Preview button of `text`, which has its place on the page: the text as the server will show it, in a view put after it; Write goes back to the text. */
function previewButton(text: HTMLTextAreaElement, remote: string) {
  const view = h("div", { className: "dlg-preview", hidden: true, onclick: followPrLink, onauxclick: followPrLink });
  const toggle = h("button", { className: "dlg-tab", textContent: "Preview" });
  toggle.onclick = async () => {
    const toPreview = view.hidden;
    if (toPreview) {
      try {
        const md = await markdown(await webUrl(remote));
        view.innerHTML = md(text.value || "*Nothing to preview*");
      } catch (e) {
        return say(String(e), true);
      }
      // the text's height kept: the dialog does not jump
      view.style.minHeight = `${text.offsetHeight}px`;
    }
    view.hidden = !toPreview;
    text.hidden = toPreview;
    toggle.textContent = toPreview ? "Write" : "Preview";
    if (!toPreview) text.focus();
  };
  text.after(view);
  return toggle;
}

// the pull request on show
let onShow: Pr | null = null;
// how long a page ready waits for its files before it shows, they following: fetching commits not here yet takes the remote's time; TODO: bench
const FILES_WAIT_MS = 2000;
// each pull request's page and files as last drawn, by repository and number: opened again on the same commit, they show at once while it is asked again
const drawn = new Map<string, { head: string; base: string; title: string; html: string }>();

/** A pull request's page in the middle, its changed files in the panel: from where it left its base branch to its head. */
export async function openPr(pr: Pr, again = false) {
  const p = pulls.get(repo);
  if (!p || (onShow?.number === pr.number && !again && !$("pr").hidden)) return;
  // the plan's rows own the panel until it closes
  if (planOpen()) return say("Close the interactive rebase first", true);
  // its own answers only, wherever the page goes: a worktree's tab takes it along
  onShow = pr;
  // drawn before on this commit: shown at once, then asked again as a refresh is
  const key = `${p.slug}#${pr.number}`, seen = drawn.get(key);
  const early = !again && seen?.head === pr.headRefOid ? seen : null;
  if (early) selection.pr = { number: pr.number, hash: pr.headRefOid, base: early.base, title: early.title };
  // the last one's files go now, not once this one's come; asked again on the same commit, they stay
  const kept = (again || !!early) && selection.pr?.number === pr.number && selection.pr.hash === pr.headRefOid;
  if (selection.pr && !kept) (selection.pr = null), renderPanel();
  else if (early) renderPanel();
  $("pr").hidden = false;
  $("pr-title").replaceChildren(ico(ICONS.pr), `Pull request #${pr.number}`);
  $("pr-checkout").onclick = () => checkoutPr(pr);
  $("pr-web").onclick = () => openUrl(pr.url);
  $("pr-comment").onclick = goToNewComment;
  $("pr-graph").onclick = () => jumpTo(pr.headRefOid);
  $("pr-refresh").onclick = () => refreshPr(pr.number);
  paintPrBar();
  // asked again: the page stays, scrolled where it is, until the new one comes
  if (early) showPage(pr, early.html);
  else if (!again) showPage(pr, `<p class="dim">Loading…</p>`);
  const slash = p.slug.indexOf("/");
  // read ahead: the reviewers' picker opens at once
  void assignableOf(p.slug);
  const api = <T>(path: string) => run<string>("gh", { args: ["api", "--hostname", p.slug.slice(0, slash), `repos/${p.slug.slice(slash + 1)}/${path}?per_page=100`] }, true).then((o) => JSON.parse(o) as T);
  // the server's view of it: where it last saw the base branch (the local one may be behind), whether it merges
  const info = api<{ base?: { sha?: string }; mergeable_state?: string }>(`pulls/${pr.number}`).catch(() => null);
  const files = info
    .then((info) => run<string>("pr_base", { remote: p.remote, number: pr.number, head: pr.headRefOid, base: pr.baseRefName, baseSha: info?.base?.sha ?? null }))
    .catch((e) => {
      if (onShow === pr) toast(`Could not find the files of #${pr.number}`, String(e), "err");
      return null;
    });
  // a page that failed is not kept for the next open
  let failed = false;
  // ponytail: the first 100 of each, --paginate's pages would need --slurp, newer than some distributions' gh
  const page = Promise.all([api<Review[]>(`pulls/${pr.number}/reviews`), api<Note[]>(`issues/${pr.number}/comments`), api<Inline[]>(`pulls/${pr.number}/comments`), stackOf(p.slug, pr.number), loginOf(p.slug.slice(0, slash)), underOf(pr, p), threadStatesOf(p.slug, pr.number), info, askedBotsOf(p.slug, pr.number)])
    .then(([reviews, notes, inline, stack, me, under, threads, got, bots]) => pageOf(pr, { slug: p.slug, reviews, notes, inline, stack, me, under, threads, mergeState: got?.mergeable_state ?? "", bots }))
    .catch((e) => {
      failed = true;
      return `<p>${esc(HELP[String(e)] ?? String(e))}</p>`;
    });
  const html = await busy(page);
  // the panel's files from `base`, the page kept with them; asked again on the same commit and title, they stay
  const paintFiles = async (base: string | null) => {
    if (!failed && base !== null) drawn.set(key, { head: pr.headRefOid, base, title: pr.title, html });
    const same = kept && selection.pr?.base === base && selection.pr.title === pr.title;
    if (onShow !== pr || base === null || same) return;
    selection.pr = { number: pr.number, hash: pr.headRefOid, base, title: pr.title };
    await renderPanel();
  };
  // the files and the page drawn together, unless the files come FILES_WAIT_MS past the page
  const base = await Promise.race([files, new Promise<undefined>((r) => setTimeout(r, FILES_WAIT_MS))]);
  if (onShow !== pr) return;
  if (base === undefined) files.then(paintFiles);
  else await paintFiles(base);
  if (onShow === pr) showPage(pr, html);
}

/** Pull request `n` asked again: the list for its title and checks, then its page. */
async function refreshPr(n: number) {
  const was = onShow;
  await loadPrs(true);
  const pr = pulls.get(repo)?.list.find((x) => x.number === n);
  // a moved head reopened it already
  if (pr && onShow === was && onShow?.number === n) openPr(pr, true);
}

/** The page's buttons as the checkout stands: after any refresh, a checkout's own among them. */
export function paintPrBar() {
  const pr = onShow;
  if (!pr || $("pr").hidden) return;
  const [here, why, icon] = checkoutWhy(pr), b = $("pr-checkout") as HTMLButtonElement;
  label(b, ICONS.check, "Checkout");
  if (icon) b.append(" (", ico(icon), ")");
  Object.assign(b, { disabled: here, title: why });
  // a fork's head may be in no loaded branch
  const shown = commits.some((c) => c.hash === pr.headRefOid);
  Object.assign($("pr-graph"), { disabled: !shown, title: shown ? "Show the pull request's last commit in the graph" : "The pull request's last commit is not on any branch here. Check it out first." });
}

/** Back to the graph; `paint` the panel's own pick again. */
export function closePr(paint = true) {
  if ($("pr").hidden || carried) return;
  $("pr").hidden = true;
  onShow = null;
  selection.pr = null;
  if (paint) renderPanel();
}

const VERBS: Record<string, [string, string]> = { APPROVED: ["approved", "good"], CHANGES_REQUESTED: ["requested changes", "bad"], DISMISSED: ["reviewed (dismissed)", ""], PENDING: ["started a review but has not submitted it yet", ""] };
const MARKS: Record<string, string> = { pass: "✓", fail: "✗", wait: "●", skip: "–" };
const STACK_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { stack { number baseRefName entries(first: 50) { nodes { position pullRequest { number title url headRefName state mergeStateStatus reviewDecision } } } } } } }`;
// what a blocked pull request still waits for, when its review says
const REVIEW_WAITS: Record<string, string> = { REVIEW_REQUIRED: "review required", CHANGES_REQUESTED: "changes requested" };

/** The stack pull request `number` of `slug` (host/owner/name) is in; null for none, or a server without stacks. */
const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { nodes { id isResolved comments(first: 1) { nodes { databaseId } } } } } } }`;
// a review thread as GraphQL names it, for Resolve: its id, whether it is resolved
type ThreadState = { id: string; resolved: boolean };
const THREAD_MUTATIONS: Record<string, string> = {
  resolve: `mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }`,
  unresolve: `mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }`,
};

/** The review threads of pull request `number` of `slug` (host/owner/name), by the REST id of their first comment; none when gh cannot say. */
function threadStatesOf(slug: string, number: number) {
  const [host, owner, name] = slug.split("/");
  type Nodes = { id: string; isResolved: boolean; comments: { nodes: { databaseId: number }[] } }[];
  return run<string>("gh", { args: ["api", "graphql", "--hostname", host, "-f", `query=${THREADS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`] }, true)
    .then((out) => (JSON.parse(out) as { data: { repository: { pullRequest: { reviewThreads: { nodes: Nodes } } } } }).data.repository.pullRequest.reviewThreads.nodes)
    .then((nodes) => new Map(nodes.filter((t) => t.comments.nodes[0]).map((t): [number, ThreadState] => [t.comments.nodes[0].databaseId, { id: t.id, resolved: t.isResolved }])))
    .catch(() => new Map<number, ThreadState>());
}

function stackOf(slug: string, number: number) {
  const [host, owner, name] = slug.split("/");
  return run<string>("gh", { args: ["api", "graphql", "--hostname", host, "-f", `query=${STACK_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`] }, true)
    .then((out) => (JSON.parse(out) as { data: { repository: { pullRequest: { stack: Stack | null } } } }).data.repository.pullRequest.stack)
    .catch(() => null);
}

/** Stacked pull request `p`'s readiness as GitHub's stack box words it, and its outcome class. */
function readiness(p: Stacked): [string, "pass" | "wait" | "fail" | "merged"] {
  if (p.state === "MERGED") return ["Merged", "merged"];
  if (p.state === "CLOSED") return ["Closed", "fail"];
  switch (p.mergeStateStatus) {
    case "CLEAN":
    case "HAS_HOOKS":
    case "UNSTABLE":
      return ["Ready", "pass"];
    case "BLOCKED":
      return ["Not ready", "wait"];
    case "BEHIND":
      return ["Behind", "wait"];
    case "DIRTY":
      return ["Conflicts", "fail"];
    case "DRAFT":
      return ["Draft", "wait"];
    // UNKNOWN: the server still computing it
    default:
      return ["Checking", "wait"];
  }
}

// a stack row's mark, by outcome class: drawn in a disc
// wait: an en dash, which the UI font has (lineCounts)
const STACK_MARKS: Record<string, string> = { pass: "✓", wait: "–", fail: "✗", merged: "✓" };

/** The card of the stack `pr` is in, as GitHub's stack box: whether it merges as a stack, then its pull requests top first down to its base branch, each one's readiness. */
function stackCard(pr: Pr, stack: Stack | null) {
  if (!stack) return "";
  const entries = [...stack.entries.nodes].sort((a, b) => b.position - a.position).map(({ pullRequest: p }) => ({ p, ready: readiness(p) }));
  const rows = entries.map(({ p, ready: [words, cls] }) => {
    const title = p.number === pr.number ? esc(p.title) : `<a data-pr="${p.number}" href="${esc(p.url)}">${esc(p.title)}</a>`;
    // what a blocked one waits for, when its review says
    const waits = p.state === "OPEN" ? REVIEW_WAITS[p.reviewDecision ?? ""] : undefined;
    const where = [`#${p.number}`, esc(p.headRefName), ...(waits ? [waits] : [])].join(" · ");
    return `<li class="${cls}${p.number === pr.number ? " on" : ""}"><span class="mark">${STACK_MARKS[cls]}</span><div class="st-pr"><div class="st-title">${title}</div><div class="dim">${where}</div></div><span class="pill">${words}</span></li>`;
  });
  const waiting = entries.filter(({ p, ready }) => p.state === "OPEN" && ready[1] !== "pass").map(({ p }) => `#${p.number}`);
  const sum = waiting.length
    ? `<div class="st-sum fail"><span class="mark"></span><div><b>Unable to merge as a stack</b><div class="dim">${waiting.join(", ")} not ready</div></div></div>`
    : `<div class="st-sum pass"><span class="mark"></span><div><b>Ready to merge as a stack</b><div class="dim">Every pull request in the stack can be merged</div></div></div>`;
  const unstack = `<a class="act" data-act="unstack" data-arg="${stack.number}" title="Removes every unmerged pull request from the stack">Unstack all</a>`;
  const merge = `<a class="act" data-act="merge" data-arg="${stackUpTo(stack, 0).join(",")}" title="Merges every pull request in the stack, starting from the bottom">Merge stack…</a>`;
  return `<div class="card stack">${sum}<div class="st-head">Stack #${stack.number} ${merge} ${unstack}</div><ul>${rows.join("")}<li class="base"><span class="mark">○</span><code>${esc(stack.baseRefName)}</code></li></ul></div>`;
}

// the server's mergeable_state, said, and its outcome class; another one (unknown: still computed) says nothing
const MERGE_STATES: Record<string, [string, string]> = {
  clean: ["Ready to merge", "pass"],
  has_hooks: ["Ready to merge", "pass"],
  unstable: ["Some checks failed or are still running", "wait"],
  behind: ["This branch is behind the base branch", "wait"],
  blocked: ["Merging is blocked: a required review or check is missing", "fail"],
  dirty: ["This branch has conflicts with the base branch", "fail"],
};

/** The open pull requests of `stack`, bottom first, up to `number` (all of them for 0): the ones merging `number` merges too. */
function stackUpTo(stack: Stack, number: number) {
  const open = [...stack.entries.nodes].sort((a, b) => a.position - b.position).filter((e) => e.pullRequest.state === "OPEN").map((e) => e.pullRequest.number);
  return number ? open.slice(0, open.indexOf(number) + 1) : open;
}

/** The card that merges or closes `pr`, under what the server says of its `mergeState`; a draft merges once ready, a stacked one with the ones under it. */
function mergeCard(pr: Pr, mergeState: string, stack: Stack | null) {
  const [words, cls] = pr.isDraft ? ["This pull request is a draft. Mark it ready for review to merge it.", "wait"] : (MERGE_STATES[mergeState] ?? ["", ""]);
  let merge = `<a class="act button primary" data-act="merge" data-arg="${stack ? stackUpTo(stack, pr.number).join(",") : ""}">Merge…</a>`;
  if (pr.isDraft) merge = "";
  // GitHub refuses it: greyed, the reason as its tooltip too
  else if (cls === "fail") merge = `<a class="button primary off" title="${esc(words)}">Merge…</a>`;
  return `<div class="card merge-box">${words ? `<div class="who ${cls}">${words}</div>` : ""}<div class="merge-btns">${merge}<a class="act button" data-act="close">Close pull request</a></div></div>`;
}

// the ways GitHub merges, in its own words, in its order
const MERGE_METHODS: [string, string][] = [["merge", "Create a merge commit"], ["squash", "Squash and merge"], ["rebase", "Rebase and merge"]];
// each GitHub repository's merge methods, read once a session
const mergeMethods = new Map<string, Promise<string[]>>();

/** The merge methods GitHub repository `slug` (host/owner/name) allows; asked again after a failure. */
function mergeMethodsOf(slug: string) {
  const asked = mergeMethods.get(slug);
  if (asked) return asked;
  const [host, owner, name] = slug.split("/");
  type Settings = { allow_merge_commit?: boolean; allow_squash_merge?: boolean; allow_rebase_merge?: boolean };
  const ask = run<string>("gh", { args: ["api", "--hostname", host, `repos/${owner}/${name}`] }, true).then((out) => {
    const s = JSON.parse(out) as Settings;
    return MERGE_METHODS.map(([m]) => m).filter((m) => s[`allow_${m === "merge" ? "merge_commit" : `${m}_merge`}` as keyof Settings]);
  });
  ask.catch(() => mergeMethods.delete(slug));
  mergeMethods.set(slug, ask);
  return ask;
}

// how long a stack's merge is waited for before krill says it is still running; TODO: bench on a real stack
const MERGE_WAIT_MS = 120_000;

/** `pr` of GitHub repository `slug` merged once said how, the way and the button picked last in this repository first, with `stacked`, the open pull requests of its stack up to it (bottom first; none for a pull request in no stack); their branches on the server deleted too if asked, not a fork's. */
async function mergePr(slug: string, pr: Pr, stacked: number[]) {
  const allowed = await busy(mergeMethodsOf(slug));
  if (!allowed.length) return say("This repository does not allow any merge method", true);
  const last = store(`merge-method:${slug}`) ?? "", pick = allowed.includes(last) ? last : allowed[0];
  const list = pulls.get(repo)?.list ?? [];
  const merging = stacked.length ? stacked.map((n) => list.find((p) => p.number === n)).filter((p): p is Pr => !!p) : [pr];
  const names = merging.map((p) => `#${p.number}`).join(", "), into = merging[0].baseRefName;
  const merge = async ([method]: string[], dropBranches: boolean) => {
    store(`merge-method:${slug}`, method);
    // a fork's has no branch to delete: it says nothing of the others
    if (!pr.isCrossRepository) store(`merge-drop:${slug}`, dropBranches ? "1" : "");
    let status = "merged";
    try {
      if (stacked.length) status = await busy(mergeStack(slug, pr.number, method));
      else await ghApi(slug, "PUT", `pulls/${pr.number}/merge`, ["-f", `merge_method=${method}`]);
    } catch (e) {
      return toast(`Could not merge ${names}`, HELP[String(e)] ?? String(e), "err");
    }
    // a merge queue merges them later: their branches stay until then
    if (status === "enqueued") return toast(`Added ${names} to the merge queue`, "", "info"), leaveMerged(slug, merging);
    const kept = dropBranches ? await dropMergedBranches(slug, merging.filter((p) => !p.isCrossRepository).reverse(), list.filter((p) => !merging.includes(p)), into) : [];
    toast(`Merged ${names}`, kept.length ? `These branches are still on the server:\n${kept.join("\n")}` : "", kept.length ? "err" : "info");
    leaveMerged(slug, merging);
    // the merge commit and the deleted branches are on the server only: fetched, the graph shows them, unless the tab shows another repository now
    const shown = pulls.get(repo);
    if (shown?.slug === slug) await gitOp("fetch-remote", shown.remote, false, "");
  };
  const ways = MERGE_METHODS.filter(([m]) => allowed.includes(m)), several = merging.length > 1;
  const title = `Merge ${names} into ${into}${several ? `\nThis merges the whole stack up to #${pr.number}` : ""}`;
  type Button = [string, (v: string[]) => unknown];
  const keep: Button = ["Merge", (v) => merge(v, false)], drop: Button = [several ? "Merge and delete branches" : "Merge and delete branch", (v) => merge(v, true)];
  // the button picked last is Enter's
  const [main, ...others] = pr.isCrossRepository ? [keep] : store(`merge-drop:${slug}`) ? [drop, keep] : [keep, drop];
  dialog(title, [["Method", pick, "select", ways]], main[0], main[1], others);
}

/** The branches of the `merged` pull requests (top first) deleted on the server, each once the `open` pull requests on it go into `into`:
 * GitHub moves them itself only when its own button deletes the branch, and closes them otherwise. Gives the branches kept, and why. */
async function dropMergedBranches(slug: string, merged: Pr[], open: Pr[], into: string) {
  const kept: string[] = [];
  for (const p of merged) {
    const on = open.filter((x) => x.baseRefName === p.headRefName);
    const moved = await Promise.all(on.map((x) => ghApi(slug, "PATCH", `pulls/${x.number}`, ["-f", `base=${into}`]).then(() => true, () => false)));
    if (moved.includes(false)) {
      kept.push(`${p.headRefName}: a pull request based on it could not be moved to ${into}`);
      continue;
    }
    // each part on its own in the path: a # or a ? in a branch name would cut it
    const gone = await ghApi(slug, "DELETE", `git/refs/heads/${p.headRefName.split("/").map(encodeURIComponent).join("/")}`).then(() => "", (e) => String(e));
    // the repository deletes merged branches itself: gone already
    if (gone && !/Reference does not exist/i.test(gone)) kept.push(`${p.headRefName}: ${gone}`);
  }
  return kept;
}

/** Pull request `top` of GitHub repository `slug` merged with the ones under it in its stack through GitHub's asynchronous merge, the only one stacks take, waited for: "merged", or "enqueued" in a merge queue; throws why it failed or still runs. */
async function mergeStack(slug: string, top: number, method: string) {
  type Merge = { status: string; details?: { uuid?: string; message?: string } };
  let got = JSON.parse(await ghApi(slug, "PUT", `pulls/${top}/merge-async`, ["-f", `merge_method=${method}`, ...STACKS_API])) as Merge;
  const uuid = got.details?.uuid;
  for (const end = Date.now() + MERGE_WAIT_MS; got.status === "pending" && uuid && Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, 2000));
    got = JSON.parse(await ghApi(slug, "GET", `pulls/${top}/merge-async/${uuid}`, STACKS_API)) as Merge;
  }
  if (got.status === "failed") throw new Error(got.details?.message ?? "GitHub could not merge it");
  if (got.status === "pending") throw new Error("GitHub is still merging it. Refresh the page in a moment.");
  return got.status;
}

/** `pr` of GitHub repository `slug` closed without merging, once said. */
async function closePrOnServer(slug: string, pr: Pr) {
  if (!(await askYes(`Close #${pr.number} without merging?`, "Close"))) return;
  try {
    await ghApi(slug, "PATCH", `pulls/${pr.number}`, ["-f", "state=closed"]);
  } catch (e) {
    return toast(`Could not close #${pr.number}`, HELP[String(e)] ?? String(e), "err");
  }
  toast(`Closed #${pr.number}`, "", "info");
  leaveMerged(slug, [pr]);
}

/** The list of GitHub repository `slug` asked again without `gone`, now merged or closed, the page of any of them left, if this tab still shows that repository. */
function leaveMerged(slug: string, gone: Pr[]) {
  if (pulls.get(repo)?.slug !== slug) return;
  if (gone.some((p) => p.number === onShow?.number)) closePr();
  loadPrs(true);
}

/** The card offering to stack the pull request, in no `stack` yet, on the open pull requests `under` it in the graph, bottom first. */
function stackOnCard(stack: Stack | null, under: Pr[]) {
  if (stack || !under.length) return "";
  const top = under[under.length - 1], names = under.map((p) => `#${p.number}`).join(", ");
  return `<div class="card stack-on"><div class="who">This branch is based on ${names} <a class="act" data-act="stack" data-arg="${under.map((p) => p.number).join(",")}">Stack it on #${top.number}</a></div></div>`;
}

/** The open pull requests of this repository whose branch `pr`'s is built on, bottom first, but those the default branch has: a stack of it would sit on them. */
async function underOf(pr: Pr, p: Pulls) {
  if (pr.isCrossRepository) return [];
  const others = p.list.filter((o) => o.number !== pr.number && !o.isCrossRepository);
  const args = { head: pr.headRefOid, under: others.map((o) => o.headRefOid), trunk: `refs/remotes/${p.remote}/HEAD` };
  const shas = await run<string[]>("commits_under", args, true).catch((): string[] => []);
  return shas.map((sha) => others.find((o) => o.headRefOid === sha)!);
}

// a review's word on the reviewers card, and its class
const SAID: Record<string, [string, string]> = { APPROVED: ["approved", "good"], CHANGES_REQUESTED: ["requested changes", "bad"], COMMENTED: ["commented", "dim"], DISMISSED: ["dismissed", "dim"] };

/** Each reviewer's last review state on `pr`, its author's left out. */
function lastReviews(pr: Pr, reviews: Review[]) {
  const last = new Map<string, string>();
  // a reply is a COMMENTED review: it keeps the approval or change request before it, as on the server
  for (const rv of reviews) {
    const login = rv.user?.login;
    if (!login || login === pr.author?.login || rv.state === "PENDING" || (rv.state === "COMMENTED" && last.has(login))) continue;
    last.set(login, rv.state);
  }
  return last;
}

/** Whether account `me` may approve `pr`: GitHub refuses its author's approval and one on a draft; an approval standing needs none, unless they were asked again since. */
function isApprovableBy(pr: Pr, reviews: Review[], me: string) {
  if (!me || me === pr.author?.login || pr.isDraft) return false;
  return !!pr.reviewRequests?.some((r) => r.login === me) || lastReviews(pr, reviews).get(me) !== "APPROVED";
}

/** The × taking back account `me`'s approval among `reviews`: GitHub keeps every review, so it dismisses each of their approvals, an older one under a newer included. */
function withdrawLink(reviews: Review[], me: string) {
  const ids = reviews.filter((rv) => rv.user?.login === me && rv.state === "APPROVED").map((rv) => rv.id);
  return `<a class="act" data-act="withdraw" data-arg="${ids.join(",")}" title="Withdraw your approval">×</a>`;
}

/** The reviewers card of `pr`: the ones still asked, a user's request removable, the `bots` asked, then the others' last review, each one askable again, account `me`'s approval withdrawn instead; Add asks one more. */
function reviewersCard(pr: Pr, reviews: Review[], bots: string[], me: string) {
  // gh lists an asked bot with no name, or as its app: the bots' own rows say it
  const asked = (pr.reviewRequests ?? []).filter((r) => (r.login || r.name) && !isCopilot(r.login ?? "")), last = lastReviews(pr, reviews);
  // the reviews of those not asked again: their rows, and Add greys them
  const askedAgain = (login: string) => asked.some((r) => r.login === login) || (isCopilot(login) && bots.some(isCopilot));
  const reviewed = [...last].filter(([login]) => !askedAgain(login));
  const rows = [
    ...asked.map((r) =>
      r.login
        ? `<li><b>${esc(r.login)}</b> <span class="dim">review requested</span> <a class="act" data-act="unrequest" data-arg="${esc(r.login)}" title="Remove the review request for ${esc(r.login)}">×</a></li>`
        : `<li><b>${esc(r.name ?? "")}</b> <span class="dim">team, review requested</span></li>`,
    ),
    // GitHub takes no request off a bot: no ×
    ...bots.map((b) => `<li><b>${esc(nameOf(b))}</b> <span class="dim">review requested</span></li>`),
    ...reviewed.map(([login, state]) => `<li><b>${esc(nameOf(login))}</b> <span class="${SAID[state]?.[1] ?? ""}">${SAID[state]?.[0] ?? ""}</span> ${login === me && state === "APPROVED" ? withdrawLink(reviews, me) : `<a class="act" data-act="rerequest" data-arg="${esc(login)}" title="Ask ${esc(nameOf(login))} for a review again">↻</a>`}</li>`),
  ];
  // Add's argument: the reviews shown, [login, state], and the bots asked
  const arg = JSON.stringify({ reviewed, bots });
  return `<div class="card reviewers"><div class="who">Reviewers <a class="act" data-act="add-reviewer" data-arg="${esc(arg)}">Add</a></div>${rows.length ? `<ul>${rows.join("")}</ul>` : ""}</div>`;
}

/** A Markdown renderer as the server's, its links made absolute from `base`. */
async function markdown(base: string) {
  const { lexer, parser } = await import("monaco-editor/esm/vs/base/common/marked/marked.js");
  // a line break is one, as on the server
  // cleaned alone, closed: a stray end tag cannot leave its box
  return (text: string) => {
    const body = clean(parser(lexer(text ?? "", { gfm: true, breaks: true }), { gfm: true, breaks: true }), base, false);
    guideCodeBlocks(body);
    return `<div class="md">${body.innerHTML}</div>`;
  };
}

// the text of each comment drawn, by repository and API path ("<slug> issues/comments/<id>", pulls/comments/<id>, pulls/<n> for a description): what Edit starts from
const commentTexts = new Map<string, string>();

// what a pull request's page is made of, but the pull request itself: its reviews, comments, threads on the code and their states, stack, the pull requests under it, the signed-in account, the server's mergeable_state ("" unknown)
// bots: the bots asked for a review, as Copilot, see askedBotsOf
type PageParts = { slug: string; reviews: Review[]; notes: Note[]; inline: Inline[]; threads: Map<number, ThreadState>; stack: Stack | null; under: Pr[]; me: string; mergeState: string; bots: string[] };

/** The page of `pr`: its checks, its stack, description, then its comments and reviews by time, each review with its threads on the code; account `me`'s comments with an Edit link. */
async function pageOf(pr: Pr, { slug, reviews, notes, inline, threads, stack, under, me, mergeState, bots }: PageParts) {
  const md = await markdown(pr.url);
  const when = (iso: string) => dateTimeText(Date.parse(iso) / 1000);
  const who = (u: User) => `<b>${esc(u?.login ?? "ghost")}</b>`;
  // the Edit of a text `user` wrote, at its API `path`
  const edit = (user: User, text: string, path: string) => {
    if (!me || user?.login !== me) return "";
    commentTexts.set(`${slug} ${path}`, text);
    return ` <a class="edit" data-edit="${path}">Edit</a>`;
  };
  const roots = inline.filter((c) => !c.in_reply_to_id);
  const host = slug.slice(0, slug.indexOf("/"));
  // a comment's text; a suggestion's lines under the ones they replace, which GitHub's button applies on the head, its thread `root`'s
  const bodyHtml = (x: Inline, root: Inline) => {
    const s = suggestionIn(x.body ?? "");
    if (!s) return md(x.body);
    const right = x.line !== null && (x.side ?? "RIGHT") === "RIGHT" && (x.start_side ?? "RIGHT") === "RIGHT" && x.subject_type !== "file", start = x.start_line ?? x.line ?? 0;
    // the lines replaced: the hunk's last ones, of the new side
    const old = right ? x.diff_hunk.split("\n").slice(1).filter((l) => l[0] !== "-").slice(-(x.line! - start + 1)) : [];
    const lines = [...old.map((l) => `<span class="del">${esc(l.slice(1).replace(/\r$/, ""))}</span>`), ...s.lines.map((l: string) => `<span class="add">${esc(l) || " "}</span>`)];
    // a pull request from a fork: its branch is another repository's
    const applies = right && !pr.isCrossRepository;
    if (applies) {
      const coAuthor = x.user && x.user.login !== me ? `Co-authored-by: ${x.user.login} <${x.user.id}+${x.user.login}@users.noreply.${host}>` : "";
      const state = threads.get(root.id);
      suggestions.set(x.id, { head: pr.headRefOid, path: x.path, start, end: x.line!, lines: s.lines, coAuthor, thread: state && !state.resolved ? state.id : "" });
    }
    return `${s.before.trim() ? md(s.before) : ""}<pre class="suggestion">${lines.join("")}</pre>${applies ? `<a class="sugg" data-arg="${x.id}"></a>` : ""}${s.after.trim() ? md(s.after) : ""}`;
  };
  const thread = (c: Inline) => {
    const file = c.subject_type === "file", replies = [c, ...inline.filter((x) => x.in_reply_to_id === c.id)];
    // the lines above the comment, as the server shows them; a file's thread has none
    // a CR left on a line breaks it again in the <pre>: a CRLF file's lines
    const hunk = file ? "" : c.diff_hunk.split("\n").slice(-4).map((l) => `<span class="${l[0] === "+" ? "add" : l[0] === "-" ? "del" : ""}">${esc(l.replace(/\r$/, ""))}</span>`).join("\n");
    const line = file ? null : (c.line ?? c.original_line), outdated = !file && c.line === null;
    // a file's thread shows at the top of its text
    let at = "";
    if (file) at = ' data-line="0" data-side="RIGHT"';
    else if (!outdated) at = ` data-line="${c.line}" data-side="${c.side ?? "RIGHT"}"`;
    // resolved: folded, as on the server
    const state = threads.get(c.id), resolve = state ? ` <a class="act" data-act="${state.resolved ? "unresolve" : "resolve"}" data-arg="${esc(state.id)}">${state.resolved ? "Unresolve" : "Resolve"}</a>` : "";
    const body = `${hunk ? `<pre class="hunk">${hunk}</pre>` : ""}${replies.map((x) => `<div class="reply"><div class="who">${who(x.user)} · ${when(x.created_at)}${edit(x.user, x.body, `pulls/comments/${x.id}`)}</div>${bodyHtml(x, c)}</div>`).join("")}`;
    return `<div class="thread${state?.resolved ? " resolved" : ""}"><div class="where"><a data-file="${esc(c.path)}"${at}>${esc(c.path)}${line ? `:${line}` : ""}</a>${outdated ? ' <span class="dim">outdated</span>' : ""}${resolve}</div>${state?.resolved ? `<details><summary>Resolved</summary>${body}</details>` : body}</div>`;
  };
  const items: [string, string][] = [
    ...notes.map((n): [string, string] => [n.created_at, `<div class="card"><div class="who">${who(n.user)} commented · ${when(n.created_at)}${edit(n.user, n.body, `issues/comments/${n.id}`)}</div>${md(n.body)}</div>`]),
    ...reviews.flatMap((rv): [string, string][] => {
      const threads = roots.filter((c) => c.pull_request_review_id === rv.id);
      // a reply's own review: the reply shows in its thread
      if (!rv.body && !threads.length && rv.state === "COMMENTED") return [];
      const [verb, cls] = VERBS[rv.state] ?? ["reviewed", ""];
      // one's own pending review has no date yet: last
      return [[rv.submitted_at ?? "~", `<div class="card"><div class="who">${who(rv.user)} <span class="${cls}">${verb}</span>${rv.submitted_at ? ` · ${when(rv.submitted_at)}` : ""}</div>${rv.body ? md(rv.body) : ""}${threads.map(thread).join("")}</div>`]];
    }),
    // threads whose review is not listed
    ...roots.filter((c) => !reviews.some((rv) => rv.id === c.pull_request_review_id)).map((c): [string, string] => [c.created_at, `<div class="card">${thread(c)}</div>`]),
  ];
  // by code unit: ISO times in order, the undated "~" after them, whatever the locale's collation
  items.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return [
    `<h1>${esc(pr.title)} <span class="dim">#${pr.number}</span></h1>`,
    `<p><span class="state${pr.isDraft ? " draft" : ""}">${pr.isDraft ? "Draft" : "Open"}</span> ${who(pr.author)} wants to merge into <code>${esc(pr.baseRefName)}</code> <a class="act" data-act="base" title="Change the branch to merge into">Edit</a> from <code>${esc(pr.headRefName)}</code> · ${pr.isDraft ? '<a class="act" data-act="ready">Ready for review</a>' : '<a class="act" data-act="draft">Convert to draft</a>'}</p>`,
    checksCard(pr),
    stackCard(pr, stack),
    stackOnCard(stack, under),
    reviewersCard(pr, reviews, bots, me),
    `<div class="card"><div class="who">${who(pr.author)} opened · ${when(pr.createdAt)}${edit(pr.author, pr.body, `pulls/${pr.number}`)}</div>${md(pr.body || "*No description provided.*")}</div>`,
    ...items.map(([, x]) => x),
    mergeCard(pr, mergeState, stack),
    // the comment box's place: a page loading or failed has none; approvable, it gets Approve
    `<div class="card new-comment${isApprovableBy(pr, reviews, me) ? " approvable" : ""}"></div>`,
  ].join("");
}

/** `html` down to formatting, its links made absolute from `base`: comments are anyone's, so no script, style, form, id or remote load gets through. */
function clean(html: string, base: string, classes: boolean) {
  const body = sanitize(html, classes);
  // only pictures carried in the text: a remote one would tell its server who reads, its alt text stands in
  body.querySelectorAll("img").forEach((i) => /^data:image\//.test(i.getAttribute("src") ?? "") || i.replaceWith(i.alt ? h("span", { className: "alt", textContent: i.alt }) : ""));
  body.querySelectorAll("a[href]").forEach((a) => {
    let url = "";
    try {
      url = new URL(a.getAttribute("href")!, `${base}/`).href;
    } catch {}
    if (/^https?:/.test(url)) a.setAttribute("href", url);
    else a.removeAttribute("href");
  });
  return body;
}

// a GitHub Actions job's address, its workflow run's id in it
const JOB_URL = /\/actions\/runs\/(\d+)\/job\/\d+/;

/** The workflow runs of `pr`'s GitHub Actions jobs whose outcome class is `cls` ("fail", "wait"), each once: a check from another service has none. */
function runsOf(pr: Pr, cls: string) {
  const ids = (pr.statusCheckRollup ?? []).filter((c) => outcomeClass(outcome(c)) === cls).map((c) => JOB_URL.exec(c.detailsUrl ?? "")?.[1] ?? "");
  return [...new Set(ids.filter(Boolean))];
}

/** Time `iso` of a check in ms; 0 for none, which GitHub sends as year 1. */
function checkTime(iso?: string) {
  const t = Date.parse(iso ?? "");
  return t > 0 ? t : 0;
}

/** Span `ms` in its largest units: "40 s", "5 min", "1 h 5 min". */
function spanText(ms: number) {
  const s = Math.round(ms / 1000), m = Math.round(s / 60);
  if (s < 60) return `${s} s`;
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

/** Check `c`'s word for its outcome `o`, with its time: how long a finished one took, when a running one started. */
function checkText(c: Check, o: string) {
  const word = o.toLowerCase().replace(/_/g, " "), start = checkTime(c.startedAt), end = checkTime(c.completedAt);
  if (start && end) return `${word} in ${spanText(end - start)}`;
  // a status from another service has a start and no end, done or not; the clock here may be behind GitHub's
  if (start && c.status === "IN_PROGRESS") return `in progress, started ${spanText(Math.max(0, Date.now() - start))} ago`;
  return word;
}

/** The card of `pr`'s checks, open when one failed; none without checks. */
function checksCard(pr: Pr) {
  // GitHub re-runs a workflow run's failed jobs only once the whole run is over
  const [cls, , sum] = checksSum(pr), running = runsOf(pr, "wait"), failed = runsOf(pr, "fail").filter((id) => !running.includes(id));
  const checks = (pr.statusCheckRollup ?? []).map((c) => {
    const o = outcome(c), name = esc([c.workflowName, c.name ?? c.context].filter(Boolean).join(" / ")), url = c.detailsUrl ?? c.targetUrl;
    return `<li class="${outcomeClass(o)}"><span class="mark">${MARKS[outcomeClass(o)]}</span>${url ? `<a href="${esc(url)}">${name}</a>` : name} <span class="dim">${esc(checkText(c, o))}</span></li>`;
  });
  // in the header: the page's link click keeps the card as it is
  const rerun = failed.length ? `<a class="act" data-act="rerun" data-arg="${failed.join(",")}">Re-run failed jobs</a>` : "";
  const cancel = running.length ? `<a class="act" data-act="cancel-runs" data-arg="${running.join(",")}">${running.length > 1 ? "Cancel workflows" : "Cancel workflow"}</a>` : "";
  return checks.length ? `<details class="card checks"${cls === "fail" ? " open" : ""}><summary class="who ${cls}">${sum}${rerun}${cancel}</summary><ul>${checks.join("")}</ul></details>` : "";
}

/** The page's checks card drawn again from `checks`, unfolded if it was; the page loading meanwhile draws them itself. */
function paintChecks(checks: Check[]) {
  const pr = onShow!, at = $("pr-page").querySelector(".pr-in > h1 + p"), was = $("pr-page").querySelector<HTMLDetailsElement>("details.checks");
  // the same object: the page's own answers, still on their way, check it by identity
  pr.statusCheckRollup = checks;
  if (!at) return;
  const card = clean(checksCard(pr), pr.url, true).firstElementChild as HTMLDetailsElement | null;
  if (card && was?.open) card.open = true;
  was?.remove();
  if (card) at.after(card);
}

// the page on show and its markup: the diff's threads are read from it, a draft's end draws it again
let shownPage: { pr: Pr; html: string } | null = null;
// that markup cleaned once for the diff's threads, which every diff redraw reads
let parsedPage: { html: string; body: HTMLElement } | null = null;

/** `html`, the page's own markup around comments cleaned on their own, on the page. */
function showPage(pr: Pr, html: string) {
  shownPage = { pr, html };
  keepingFocus(() => {
    $("pr-page").replaceChildren(h("div", { className: "pr-in" }, ...clean(html, pr.url, true).childNodes));
    const slot = $("pr-page").querySelector(".new-comment");
    slot?.append(newCommentBox(pr, slot.classList.contains("approvable")));
    placeDrafts($("pr-page"), "page");
    paintSuggestions($("pr-page"));
    // an open file of it gets its threads
    paintThreads();
  });
  // the stack summary's icon: an svg, which the cleaning drops
  const sum = $("pr-page").querySelector(".st-sum .mark");
  if (sum) sum.innerHTML = svg(sum.parentElement!.classList.contains("pass") ? ICONS.ok : ICONS.error);
}

/** A click on the page: a link opens in the browser, never in the window; a thread's file in the diff, a stacked pull request here. */
export function followPrLink(e: MouseEvent) {
  const a = (e.target as Element).closest("a");
  if (!a) return;
  e.preventDefault();
  const listed = a.dataset.pr ? pulls.get(repo)?.list.find((p) => String(p.number) === a.dataset.pr) : undefined;
  if (a.dataset.act && e.type === "click") prAction(a.dataset.act, a.dataset.arg ?? "", e);
  else if (a.dataset.edit && e.type === "click") editComment(a.dataset.edit, a.closest("#pr-page") ? "page" : "diff");
  else if (a.dataset.file) openPrFile(a.dataset.file, a.dataset.line ? { line: +a.dataset.line, old: a.dataset.side === "LEFT" } : undefined);
  // a pull request of the stack still open opens here; merged or closed, in the browser
  else if (listed && e.type === "click") openPr(listed);
  else if (a.href && e.type === "click") openUrl(a.href);
}

/** The diff of `path` as the pull request changes it, a thread's line `at` in sight. */
async function openPrFile(path: string, at?: ThreadAt) {
  const s = selection.pr;
  if (!s) return say("The pull request's files are still loading", true);
  const info = await runFixed<{ files: Change[] }>("commit_info", { hash: s.hash, parent: s.base });
  const f = info.files.find((x) => x.path === path);
  if (!f) return say(`The pull request no longer changes ${path}`, true);
  // the open file again would close it
  if (diffFile?.f.path !== path || diffFile.c?.hash !== s.hash) await openDiff("commit", f, fakeCommit(s.hash, [s.base], s.title));
  if (at) showThread(path, at);
}

/** The shown pull request when commit `c` is its diff, as its files open it; else null. */
export function diffPr(c?: Commit) {
  const s = selection.pr;
  return s && c?.hash === s.hash && c.parents[0] === s.base ? s : null;
}

// where a comment is written in place: on the page, or in a thread under its line in the diff
type Place = "page" | "diff";
// a comment being written: its text box; an edit's API path, or a new thread's file, line and side
type Draft = { pr: string; place: Place; box: HTMLElement; edit?: string; at?: ThreadAt & { path: string } };
// drafts by pull request and what they write, kept across redraws of the page and the diff until sent or cancelled
const drafts = new Map<string, Draft>();
// the shown pull request, as drafts name theirs: numbers repeat across repositories
const prKey = () => `${pulls.get(repo)?.slug}#${onShow?.number}`;

/** A new thread on line `at` of `path` in the shown pull request's diff, written under that line and sent as a single comment; `quote`, that line's text, for a line away from the changes: GitHub's API takes no line comment there, so it goes on the file, quoting the line. */
export function startThread(path: string, at: ThreadAt, quote?: string) {
  const s = selection.pr, slug = pulls.get(repo)?.slug;
  if (!s || !onShow || !slug) return;
  const side = at.old ? "LEFT" : "RIGHT", key = `${prKey()} ${path} ${side} ${at.line}`;
  const where = quote === undefined ? ["-F", `line=${at.line}`, "-f", `side=${side}`] : ["-f", "subject_type=file"];
  const lead = quote === undefined ? "" : `Line ${at.line}${at.old ? " (old side)" : ""}:\n\`\`\`\n${quote}\n\`\`\`\n\n`;
  const comments = `pulls/${onShow.number}/comments`, fields = ["-f", `commit_id=${s.hash}`, "-f", `path=${path}`, ...where];
  if (!drafts.has(key)) {
    const box = composer(slug, key, "", "Comment", (body) => sendComment(slug, "POST", comments, lead + body, fields));
    // a line of the new side in GitHub's diff: GitHub applies a suggestion there
    if (quote === undefined && !at.old) box.querySelector(".composer-head")!.prepend(h("button", { className: "dlg-tab", textContent: "Suggest", title: "Suggest a change to this line, then edit it in the suggestion block", onclick: () => suggestLine(box, s.hash, path, at.line) }));
    drafts.set(key, { pr: prKey(), place: "diff", at: { path, ...at }, box });
  }
  focusDraft(key);
}

/** A suggestion block holding line `line` of `path` at commit `at` put in draft box `box`'s text at its caret, for its new text to be typed. */
async function suggestLine(box: HTMLElement, at: string, path: string, line: number) {
  const area = box.querySelector("textarea")!;
  try {
    const old = splitLines((await textAt(at, path)).replace(/^\uFEFF/, ""))[line - 1]?.replace(/\r?\n$|\r$/, "") ?? "";
    // a fence opens a line: typed text before the caret keeps its own
    const fence = `${area.selectionStart && area.value[area.selectionStart - 1] !== "\n" ? "\n" : ""}\`\`\`suggestion\n`, caret = area.selectionStart + fence.length + old.length;
    area.setRangeText(`${fence}${old}\n\`\`\`\n`, area.selectionStart, area.selectionEnd);
    area.dispatchEvent(new Event("input"));
    // at the line's end, as GitHub's: its new text is typed there
    area.focus();
    area.setSelectionRange(caret, caret);
  } catch (e) {
    say(String(e), true);
  }
}

/** File `path` at commit `at` as text, its byte order mark kept; an error for one that is not UTF-8, which a suggestion would garble. */
async function textAt(at: string, path: string) {
  const bytes = await run<ArrayBuffer>("file_bytes", { at, path });
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw `${path} is not UTF-8 text`;
  }
}

// a suggestion GitHub's button applies, by its comment's id: the head its page was drawn on, its file and lines in that head, their new text, its author's Co-authored-by ("" for the signed-in account), its thread's id while unresolved ("" else)
type Suggestion = { head: string; path: string; start: number; end: number; lines: string[]; coAuthor: string; thread: string };
const suggestions = new Map<number, Suggestion>();
// the suggestions added to the batch, by comment id, of the pull request `pr` names as prKey does
let batch = { pr: "", ids: [] as number[] };
// only the ones the shown head still has: one outdated since drops out
const batched = () => (batch.pr === prKey() ? batch.ids.filter((id) => suggestions.get(id)?.head === onShow?.headRefOid) : []);

/** Each suggestion's links in `root`: commit it or add it to the batch; once the batch has some, commit the batch from one of them or take it out, add the others. */
function paintSuggestions(root: Element) {
  const ids = batched();
  root.querySelectorAll<HTMLElement>("a.sugg").forEach((slot) => {
    const id = +slot.dataset.arg!;
    const link = (act: string, text: string) => {
      const a = h("a", { className: "act", textContent: text });
      Object.assign(a.dataset, { act, arg: String(id) });
      return a;
    };
    let links = [link("sugg-commit", "Commit suggestion"), link("sugg-add", "Add to batch")];
    if (ids.includes(id)) links = [link("sugg-commit", `Commit ${plural(ids.length, "suggestion")}`), link("sugg-drop", "Remove from batch")];
    else if (ids.length) links = [link("sugg-add", "Add to batch")];
    slot.replaceWith(h("div", { className: "sugg-acts" }, ...links.flatMap((a, i) => (i ? [" · ", a] : [a]))));
  });
}

const COMMIT_MUTATION = `mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }`;

/** Suggestions `ids` of `pr`, of GitHub repository `slug`, committed on its branch by the server in one commit titled `headline`, as GitHub's button does: refused when the branch moved past the head shown; their threads then resolved. */
async function commitSuggestions(slug: string, pr: Pr, ids: number[], headline: string) {
  const [host, owner, name] = slug.split("/"), picked = ids.map((id) => suggestions.get(id)).filter((x): x is Suggestion => x?.head === pr.headRefOid);
  // lines read on another head would land on the wrong ones: a commit just made moves it
  if (picked.length < ids.length) throw "The pull request changed since its page was drawn. Wait for the page to reload, then try again.";
  const additions = [];
  for (const path of new Set(picked.map((x) => x.path))) {
    // a byte order mark kept: GitHub writes the file as sent
    const text = await textAt(pr.headRefOid, path), bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
    const out = applySuggestions(text.slice(bom.length), picked.filter((x) => x.path === path));
    if (out === null) throw `Two suggestions change the same lines of ${path}. Commit one, then the other.`;
    additions.push({ path, contents: base64(new TextEncoder().encode(bom + out)) });
  }
  const message = { headline, body: [...new Set(picked.map((x) => x.coAuthor).filter(Boolean))].join("\n") };
  const input = { branch: { repositoryNameWithOwner: `${owner}/${name}`, branchName: pr.headRefName }, expectedHeadOid: pr.headRefOid, message, fileChanges: { additions } };
  // on standard input: a file's text would outgrow a command line
  await run("gh", { args: ["api", "graphql", "--hostname", host, "--input", "-"], input: JSON.stringify({ query: COMMIT_MUTATION, variables: { input } }) });
  // the commit is in: a thread left open says so on the page, not as a failed commit
  for (const id of new Set(picked.map((x) => x.thread).filter(Boolean))) await run("gh", { args: ["api", "graphql", "--hostname", host, "-f", `query=${THREAD_MUTATIONS.resolve}`, "-f", `id=${id}`] }).catch(() => undefined);
}

/** `bytes` in base64, a part at a time: one call with them all overflows the stack. */
function base64(bytes: Uint8Array) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** The signed-in account's comment at API `path` (issues/comments/<id>, pulls/comments/<id>), its text edited in place where its Edit was clicked. */
function editComment(path: string, place: Place) {
  const slug = pulls.get(repo)!.slug, key = `${prKey()} ${path}`, open = drafts.get(key);
  // already open elsewhere, the page or the diff: it comes where Edit was clicked
  if (open) open.place = place;
  else drafts.set(key, { pr: prKey(), place, edit: path, box: composer(slug, key, commentTexts.get(`${slug} ${path}`) ?? "", "Save", (body) => sendComment(slug, "PATCH", path, body, [])) });
  focusDraft(key);
}

/** The page and the diff drawn again with draft `key` in place, its text box focused once Monaco has shown it. */
function focusDraft(key: string) {
  if (shownPage) showPage(shownPage.pr, shownPage.html);
  requestAnimationFrame(() => drafts.get(key)?.box.querySelector("textarea")?.focus());
}

/** Draft `key`'s text box for a pull request of GitHub repository `slug`, with Cancel and `action`: `send` its text, the box gone once it is in, kept with the text when not. */
function composer(slug: string, key: string, text: string, action: string, send: (body: string) => Promise<unknown>, approve?: (body: string) => Promise<unknown>) {
  const area = h("textarea", { className: "msg-in", value: text, placeholder: "Leave a comment" });
  const go = h("button", { className: "primary", textContent: action });
  // as tall as its text, from its least height up: a long description is edited without growing the box by hand
  const fit = () => {
    area.style.height = "";
    if (area.scrollHeight > area.clientHeight) area.style.height = `${area.scrollHeight + area.offsetHeight - area.clientHeight}px`;
  };
  area.addEventListener("input", fit);
  const done = () => {
    drafts.delete(key);
    if (shownPage) showPage(shownPage.pr, shownPage.html);
  };
  // the text sent by `fn`: the box gone once it is in, kept with its text when not
  const submit = async (fn: (body: string) => Promise<unknown>, failed: string) => {
    const body = area.value.trim(), pr = onShow;
    if (!pr) return;
    // every button off meanwhile: a second send would post the text twice, Cancel would drop it while it goes
    const buttons = [...box.querySelectorAll("button")];
    buttons.forEach((b) => (b.disabled = true));
    try {
      await fn(body);
    } catch (e) {
      buttons.forEach((b) => (b.disabled = false));
      return toast(failed, HELP[String(e)] ?? String(e), "err");
    }
    done();
    refreshIfShown(slug, pr.number);
  };
  go.onclick = () => (area.value.trim() ? submit(send, "Could not send the comment") : say("The comment is empty", true));
  // its keys stay in the box: Monaco's and the window's shortcuts would act on the diff behind it; Ctrl+Enter sends
  area.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && mod(e)) go.click();
  };
  const box = h("div", { className: "composer" }, area);
  // laid out: shown, moved by a redraw, or of a new width; a hidden box has no height to read
  new ResizeObserver(fit).observe(box);
  box.prepend(h("div", { className: "composer-head" }, previewButton(area, pulls.get(repo)!.remote)));
  const btns = h("div", { className: "composer-btns" }, h("button", { textContent: "Cancel", onclick: done }), go);
  if (approve) {
    // empty, an approval alone; with text, the text and the approval as one review
    const ok = h("button", { className: "approve good" });
    const label = () => (ok.textContent = area.value.trim() ? "Comment and approve" : "Approve");
    label();
    area.addEventListener("input", label);
    ok.onclick = () => submit(approve, "Could not approve the pull request");
    go.before(ok);
  }
  box.append(btns);
  return box;
}

/** The shown pull request's edits opened in `place`, each in `root` in place of the comment text it edits. */
function placeDrafts(root: Element, place: Place) {
  for (const d of drafts.values()) {
    if (d.pr !== prKey() || d.place !== place || !d.edit) continue;
    const link = [...root.querySelectorAll<HTMLElement>("[data-edit]")].find((x) => x.dataset.edit === d.edit);
    link?.closest(".who")?.nextElementSibling?.replaceWith(d.box);
    // a resolved thread's fold: open on the box
    if (link) d.box.closest("details")?.setAttribute("open", "");
  }
}

/** `method` on `path` under GitHub repository `slug`'s API (host/owner/name) through gh, its -f/-F `fields` (and -H headers) with it: gh's answer.
 * An action takes `slug` once, as it starts: a tab switch while it runs must not send its next calls to another repository. */
function ghApi(slug: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, fields: string[] = []) {
  const slash = slug.indexOf("/");
  return run<string>("gh", { args: ["api", "--hostname", slug.slice(0, slash), "-X", method, `repos/${slug.slice(slash + 1)}/${path}`, ...fields] });
}

/** Comment `body` sent with gh: `method` to `path` under GitHub repository `slug`, gh's -f/-F `fields` with it. */
function sendComment(slug: string, method: "POST" | "PATCH", path: string, body: string, fields: string[]) {
  // -f: the body as typed, never read as a number or an @file
  return ghApi(slug, method, path, ["-f", `body=${body}`, ...fields]);
}

/** Pull request `n` of GitHub repository `slug` asked again at an action's end, if this tab still shows that repository. */
function refreshIfShown(slug: string, n: number) {
  if (pulls.get(repo)?.slug === slug) refreshPr(n);
}

// GitHub's stack endpoints are in this API version, not the default one
const STACKS_API = ["-H", "X-GitHub-Api-Version: 2026-03-10"];
const ASSIGNABLE_QUERY = `query($owner: String!, $name: String!, $endCursor: String) { repository(owner: $owner, name: $name) { assignableUsers(first: 100, after: $endCursor) { nodes { login } pageInfo { hasNextPage endCursor } } } }`;
// each GitHub repository's users a review can be asked of, gh's pages read once a session: an organization's are hundreds
const assignable = new Map<string, Promise<string[]>>();

/** The users a review can be asked of in GitHub repository `slug` (host/owner/name): read once, again after a failure. */
function assignableOf(slug: string) {
  const asked = assignable.get(slug);
  if (asked) return asked;
  const [host, owner, name] = slug.split("/");
  const args = ["api", "graphql", "--paginate", "--hostname", host, "-f", `query=${ASSIGNABLE_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "--jq", ".data.repository.assignableUsers.nodes[].login"];
  const ask = run<string>("gh", { args }, true).then((out) => out.split("\n").filter(Boolean));
  ask.catch(() => assignable.delete(slug));
  assignable.set(slug, ask);
  return ask;
}

/** Page action `act` on the shown pull request, with its `arg`, from the click `e`: through gh, the page asked again once done. */
async function prAction(act: string, arg: string, e: MouseEvent) {
  const p = pulls.get(repo), pr = onShow;
  if (!p || !pr) return;
  const n = String(pr.number), slug = p.slug;
  try {
    switch (act) {
      case "ready":
        await run("gh", { args: ["pr", "ready", n, "-R", slug] });
        break;
      case "draft":
        await run("gh", { args: ["pr", "ready", n, "--undo", "-R", slug] });
        break;
      case "unrequest":
        await ghApi(slug, "DELETE", `pulls/${n}/requested_reviewers`, ["-f", `reviewers[]=${arg}`]);
        break;
      // each workflow run's failed jobs, cancelled ones included, as GitHub's own button
      case "rerun":
        for (const id of arg.split(",")) await run("gh", { args: ["run", "rerun", id, "--failed", "-R", slug] });
        break;
      case "cancel-runs":
        for (const id of arg.split(",")) await run("gh", { args: ["run", "cancel", id, "-R", slug] });
        break;
      // GitHub asks a message of a dismissal: it shows on the pull request's page
      case "withdraw":
        for (const id of arg.split(",")) await ghApi(slug, "PUT", `pulls/${n}/reviews/${id}/dismissals`, ["-f", "message=Approval withdrawn", "-f", "event=DISMISS"]);
        break;
      // their review stays on the server; the card shows them asked again
      case "rerequest":
        await (isCopilot(arg) ? askCopilot(slug, n) : ghApi(slug, "POST", `pulls/${n}/requested_reviewers`, ["-f", `reviewers[]=${arg}`]));
        break;
      case "add-reviewer": {
        // the window's click closes menus: this one may open before the click gets there
        e.stopPropagation();
        const { reviewed, bots } = JSON.parse(arg) as { reviewed: [string, string][]; bots: string[] };
        return await pickReviewer(slug, pr, new Map(reviewed), bots, e);
      }
      case "stack":
        await stackOn(slug, arg.split(",").map(Number), pr);
        break;
      case "unstack":
        if (!(await askYes(`Remove every unmerged pull request from stack #${arg}?`, "Unstack"))) return;
        await ghApi(slug, "POST", `stacks/${arg}/unstack`, STACKS_API);
        break;
      case "base":
        e.stopPropagation();
        return pickBase(slug, pr, e);
      case "merge": {
        // a stack's numbers, bottom first: merged up to the last one, which may be another than the one shown
        const stacked = arg ? arg.split(",").map(Number) : [];
        const target = stacked.length ? p.list.find((x) => x.number === stacked[stacked.length - 1]) : pr;
        return target ? await mergePr(slug, target, stacked) : say("The stack's top pull request is no longer open", true);
      }
      case "close":
        return await closePrOnServer(slug, pr);
      case "sugg-add":
      case "sugg-drop":
        batch = { pr: prKey(), ids: act === "sugg-add" ? [...batched(), +arg] : batched().filter((id) => id !== +arg) };
        return shownPage && showPage(shownPage.pr, shownPage.html);
      // the batch when it has some, this suggestion alone else
      // the message asked first, its rules may ask for a form of message: GitHub's under the pull request title's "type(scope): ", else this repository's last one
      case "sugg-commit": {
        const ids = batched().length ? batched() : [+arg], key = `suggestion-message:${slug}`;
        const plain = ids.length > 1 ? "Apply suggestions from code review" : "Apply suggestion from code review";
        const prefix = /^\w+(\([^)]*\))?!?: /.exec(pr.title)?.[0];
        const offered = prefix ? `${prefix}${plain[0].toLowerCase()}${plain.slice(1)}` : (store(key) ?? plain);
        return dialog(`Commit ${plural(ids.length, "suggestion")}`, [["Commit message", offered]], "Commit", async ([headline]) => {
          if (!headline) return say("The commit message is empty", true);
          store(key, headline);
          try {
            await commitSuggestions(slug, pr, ids, headline);
            batch = { pr: "", ids: [] };
            // the commit is on the server only: fetched, the graph shows it on the branch; the page asked again after
            await gitOp("fetch-remote", p.remote, false, "");
          } catch (err) {
            // gh's own line, after the server's JSON
            toast("Could not commit the suggestions", HELP[String(err)] ?? String(err).split("gh: ").pop()!, "err");
          }
          refreshIfShown(slug, pr.number);
        });
      }
      case "resolve":
      case "unresolve":
        await run("gh", { args: ["api", "graphql", "--hostname", slug.slice(0, slug.indexOf("/")), "-f", `query=${THREAD_MUTATIONS[act]}`, "-f", `id=${arg}`] });
        break;
      default:
        return;
    }
  } catch (err) {
    toast("Action failed", HELP[String(err)] ?? String(err), "err");
  }
  // done or not: a part may be (a stack's bases changed before the stack failed)
  refreshIfShown(slug, pr.number);
}

const BOTS_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewRequests(first: 100) { nodes { requestedReviewer { __typename ... on Bot { login } } } } } } }`;

/** The bots asked for a review of pull request `number` of `slug` (host/owner/name), as Copilot: gh's pull request lists leave them out; none when gh cannot say. */
function askedBotsOf(slug: string, number: number) {
  const [host, owner, name] = slug.split("/");
  const jq = '.data.repository.pullRequest.reviewRequests.nodes[].requestedReviewer | select(.__typename == "Bot") | .login';
  const args = ["api", "graphql", "--hostname", host, "-f", `query=${BOTS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`, "--jq", jq];
  return run<string>("gh", { args }, true).then((out) => out.split("\n").filter(Boolean), (): string[] => []);
}

const SUGGESTED_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { suggestedReviewers { reviewer { login } } } } }`;

/** The reviewers GitHub suggests for pull request `number` of `slug` (host/owner/name), from who wrote the lines it changes; none when gh cannot say. */
function suggestedOf(slug: string, number: number) {
  const [host, owner, name] = slug.split("/");
  const args = ["api", "graphql", "--hostname", host, "-f", `query=${SUGGESTED_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`, "--jq", ".data.repository.pullRequest.suggestedReviewers[].reviewer.login"];
  return run<string>("gh", { args }, true).then((out) => out.split("\n").filter(Boolean), (): string[] => []);
}

// a reviewer list: the logins one pick asks for a review on the repositories of GitHub owner `owner` (an organization or a user) on server `host`
export type ReviewerList = { host: string; owner: string; name: string; logins: string[] };
// the reviewer lists, a JSON array of ReviewerList
const REVIEWER_LISTS = "reviewer-lists";

/** The reviewer lists, made in Settings or saved from the reviewer picker; none when the store holds something else. */
export function reviewerLists(): ReviewerList[] {
  try {
    const lists = JSON.parse(store(REVIEWER_LISTS) ?? "[]");
    return Array.isArray(lists) ? lists : [];
  } catch {
    return [];
  }
}

export const setReviewerLists = (lists: ReviewerList[]) => store(REVIEWER_LISTS, JSON.stringify(lists));

// Copilot as the reviewer pickers and lists name it; its reviews may come as its app's bot
export const COPILOT = "Copilot";
const isCopilot = (login: string) => login === COPILOT || login.startsWith("copilot-pull-request-reviewer");
// a reviewer's name on the card and in the pickers: Copilot's app as Copilot
const nameOf = (login: string) => (isCopilot(login) ? COPILOT : login);

/** Copilot asked for a code review of pull request `n` of GitHub repository `slug`: its own endpoint, not a review request. */
const askCopilot = (slug: string, n: number | string) => ghApi(slug, "POST", `pulls/${n}/copilot-code-review`);

// GitHub's owner names ignore case
export const sameOwner = (l: ReviewerList, host: string, owner: string) => l.host === host && l.owner.toLowerCase() === owner.toLowerCase();

/** Reviewer list `name` of `owner` on `host` made of `logins`, in place of the one of that name. */
function saveList(host: string, owner: string, name: string, logins: string[]) {
  const lists = reviewerLists(), at = lists.findIndex((l) => sameOwner(l, host, owner) && l.name === name);
  lists.splice(at < 0 ? lists.length : at, at < 0 ? 0 : 1, { host, owner, name, logins });
  setReviewerLists(lists);
  toast(`Reviewer list ${owner}/${name} ${at < 0 ? "saved" : "updated"}`, logins.join(", "), "info");
}

/** The logins kept under `key` across runs, at once, while `ask` asks gh again: `fresh` gets its answer when it differs from them; with none kept, its answer. A failed ask leaves the kept ones. */
function keptLogins(key: string, ask: () => Promise<string[]>, fresh: (logins: string[]) => void): Promise<string[]> {
  const kept = keptAt(key);
  const asking = ask().then(
    (logins) => {
      if (JSON.stringify(logins) === JSON.stringify(kept)) return logins;
      store(`gh-logins:${key}`, JSON.stringify(logins));
      if (kept) fresh(logins);
      return logins;
    },
    (): string[] => kept ?? [],
  );
  return kept ? Promise.resolve(kept) : asking;
}

/** The logins kept under `key`; none when the store holds something else. */
function keptAt(key: string): string[] | null {
  try {
    const kept = JSON.parse(store(`gh-logins:${key}`) ?? "null");
    return Array.isArray(kept) ? kept : null;
  } catch {
    return null;
  }
}

// gh's answer at `path` on `host`, one login a line as `jq` prints them
const loginsAt = (host: string, path: string, jq: string, more: string[] = []) => run<string>("gh", { args: ["api", ...more, "--hostname", host, path, "--jq", jq] }, true).then((out) => out.split("\n").filter(Boolean));

/** The owners a reviewer list can serve on `host`: the organizations of the account gh is signed in with, the ones kept at once, `fresh` getting gh's new answer. The account itself has no members to list. */
export function ownersOf(host: string, fresh: (owners: string[]) => void) {
  return keptLogins(`orgs:${host}`, () => loginsAt(host, "user/orgs?per_page=100", ".[].login", ["--paginate"]), fresh);
}

/** The members of organization `owner` on `host`, the ones kept at once, `fresh` getting gh's new answer; none for a user. */
export function membersOf(host: string, owner: string, fresh: (members: string[]) => void) {
  return keptLogins(`members:${host}/${owner}`, () => loginsAt(host, `orgs/${owner}/members?per_page=100`, ".[].login", ["--paginate"]), fresh);
}

/** The picker of who `pr`'s repository `slug` lets be asked for a review, but its author and those asked already, at click `e`: the reviewer lists first, then GitHub's suggestions, filtered as typed; each one picked asked, the picker kept open for more, under them an item saving the reviewers on the card as a list. The `reviewed`, login to review state, are greyed and skipped by the lists. */
async function pickReviewer(slug: string, pr: Pr, reviewed: Map<string, string>, bots: string[], e: MouseEvent) {
  const [assignable, suggested] = await busy(Promise.all([assignableOf(slug), suggestedOf(slug, pr.number)]));
  // Copilot is no user of the repository: asked through its own endpoint
  const logins = [...assignable, COPILOT];
  // asked once the picker asks them, not when GitHub answers: never asked twice
  const asked = new Set([pr.author?.login ?? "", ...(pr.reviewRequests ?? []).map((r) => r.login ?? ""), ...bots.map(nameOf)]);
  // asked again, a person's approval or change request shows as a request only; Copilot only comments
  const hasReviewed = (l: string) => reviewed.has(l) && !isCopilot(l);
  const askable = (l: string) => !asked.has(l) && !hasReviewed(l);
  const first = suggested.filter((l) => logins.includes(l));
  const people = [...first, ...logins.filter((l) => !first.includes(l)).sort((a, b) => a.localeCompare(b))];
  // a list's row by owner/name, which no login can be: its members are its tooltip
  const [host, owner] = slug.split("/");
  const lists = new Map(reviewerLists().filter((l) => sameOwner(l, host, owner)).map((l): [string, string[]] => [`${l.owner}/${l.name}`, l.logins.filter((x) => logins.includes(x))]));
  // people and Copilot under their organization's name: whose members they are
  const group = (name: string) => (lists.has(name) ? "Lists" : owner);
  const why = (name: string) => {
    const members = lists.get(name);
    if (members) return members.some(askable) ? "" : "Everyone on this list has already been asked or has reviewed";
    return hasReviewed(name) ? `Already reviewed: ${SAID[reviewed.get(name)!]?.[0] ?? "commented"}` : "";
  };
  const left = () => [...lists.keys(), ...people.filter((l) => !asked.has(l))];
  // the card's reviewers a list can ask, the author aside: asked, or reviewed and not asked again; Copilot's app as Copilot
  const onCard = () => [...new Set([...asked, ...reviewed.keys()].map(nameOf))].filter((l) => l !== pr.author?.login && logins.includes(l));
  const foot = (): MenuItem[] => {
    // the card as it is when saved: a pick just made included
    const n = onCard().length, save = (name: string) => saveList(host, owner, name, onCard());
    return n ? [[`Save the ${plural(n, "reviewer")} as a list…`, () => askName("List name (an existing list with this name is updated)", "", save), "Next time, one click asks all of them for a review"]] : [];
  };
  if (left().every(why) && !foot().length) return say("No one else to ask for a review", true);
  // `logins` asked by `request`: taken back if it fails, as the one request they rode in
  const send = (logins: string[], request: Promise<unknown>) => {
    logins.forEach((l) => asked.add(l));
    request.then(
      () => refreshIfShown(slug, pr.number),
      (err) => (logins.forEach((l) => asked.delete(l)), toast("Could not request a review", HELP[String(err)] ?? String(err), "err")),
    );
  };
  const ask = (name: string) => {
    const who = (lists.get(name) ?? [name]).filter(askable), users = who.filter((l) => !isCopilot(l));
    if (users.length) send(users, ghApi(slug, "POST", `pulls/${pr.number}/requested_reviewers`, users.flatMap((l) => ["-f", `reviewers[]=${l}`])));
    if (who.some(isCopilot)) send([COPILOT], askCopilot(slug, pr.number));
  };
  pickNames({ title: "Ask for a review", icon: ICONS.user }, { names: left, why, foot, pick: ask, group, tip: (name) => lists.get(name)?.join(", ") ?? "" }, e.clientX, e.clientY);
}

/** The picker of the branches `pr` could merge into instead, at click `e`, filtered as typed: the one picked made its base. */
function pickBase(slug: string, pr: Pr, e: MouseEvent) {
  const p = pulls.get(repo)!, branches = serverBranches(p, `${p.remote}/${pr.headRefName}`).filter((b) => b !== pr.baseRefName);
  if (!branches.length) return say("There is no other branch to merge into. Fetch first, then try again.", true);
  const move = (base: string) =>
    ghApi(slug, "PATCH", `pulls/${pr.number}`, ["-f", `base=${base}`]).then(
      () => refreshIfShown(slug, pr.number),
      (err) => toast("Could not change the base branch", HELP[String(err)] ?? String(err), "err"),
    );
  pickName({ title: "Merge into", icon: ICONS.branch }, branches, e.clientX, e.clientY, move);
}

/** `pr` stacked on pull requests `under` (numbers, bottom first), each one's base made the branch under it as GitHub stacks them, once said: on top of the highest one's stack, else in a new stack of them all. */
async function stackOn(slug: string, under: number[], pr: Pr) {
  const list = pulls.get(repo)?.list ?? [];
  const chain = [...under.map((n) => list.find((p) => p.number === n)).filter((p): p is Pr => !!p), pr];
  const moves = chain.slice(1).flatMap((p, i) => (p.baseRefName === chain[i].headRefName ? [] : [[p, chain[i].headRefName] as const]));
  if (moves.length && !(await askYes(`Stack #${pr.number}?\n${moves.map(([p, base]) => `#${p.number} will then merge into ${base}`).join("\n")}`, "Stack"))) return;
  for (const [p, base] of moves) await ghApi(slug, "PATCH", `pulls/${p.number}`, ["-f", `base=${base}`]);
  const numbers = (from: number) => chain.slice(from).flatMap((p) => ["-F", `pull_requests[]=${p.number}`]);
  for (let i = chain.length - 2; i >= 0; i--) {
    const [s] = JSON.parse(await ghApi(slug, "GET", `stacks?pull_request=${chain[i].number}`, STACKS_API)) as { number: number }[];
    if (s) return ghApi(slug, "POST", `stacks/${s.number}/add`, [...numbers(i + 1), ...STACKS_API]);
  }
  return ghApi(slug, "POST", "stacks", [...numbers(0), ...STACKS_API]);
}

/** The text box for a comment on the whole of `pr`, at its page's end as on the server: a draft like the others, a new one once it is sent or cancelled. With `isApprovable`, its Approve shows: the text, if any, goes as the approval's comment. */
function newCommentBox(pr: Pr, isApprovable: boolean) {
  const slug = pulls.get(repo)!.slug, key = `${prKey()} comment`, n = String(pr.number);
  const approve = async (body: string) => {
    await run("gh", { args: ["pr", "review", n, "--approve", ...(body ? ["--body", body] : []), "-R", slug] });
    // the page drawn again before the refresh answers: no Approve on it meanwhile
    if (shownPage) shownPage.html = shownPage.html.replace("new-comment approvable", "new-comment");
  };
  if (!drafts.has(key)) drafts.set(key, { pr: prKey(), place: "page", box: composer(slug, key, "", "Comment", (body) => sendComment(slug, "POST", `issues/${pr.number}/comments`, body, []), approve) });
  const box = drafts.get(key)!.box;
  // kept across redraws: an approval sent or asked again shows on the next one
  box.querySelector<HTMLElement>(".approve")!.hidden = !isApprovable;
  return box;
}

/** The page scrolled to its comment box, focused. */
function goToNewComment() {
  const box = $("pr-page").querySelector<HTMLElement>(".new-comment textarea");
  box?.focus({ preventScroll: true });
  box?.scrollIntoView({ block: "center", behavior: "smooth" });
}

/** The shown pull request's threads still on a line of `path`, as its page draws them, when commit `c` is its diff, then the new ones being written there: each one's line, side and content, its edits in place. */
export function threadsOn(path: string, c?: Commit) {
  if (!diffPr(c) || !shownPage) return [];
  if (parsedPage?.html !== shownPage.html) parsedPage = { html: shownPage.html, body: clean(shownPage.html, shownPage.pr.url, true) };
  const threads = [...parsedPage.body.querySelectorAll<HTMLAnchorElement>(".thread .where a[data-line]")]
    .filter((a) => a.dataset.file === path)
    .map((a) => {
      // a copy: its file, line and excerpt left out, the zone being where they say
      const box = a.closest(".thread")!.cloneNode(true) as HTMLElement;
      box.querySelectorAll("pre.hunk, .where a[data-file]").forEach((x) => x.remove());
      // open, its Resolve goes right of the first author line, beside Edit: the file line has nothing else left here
      const resolve = box.querySelector(".where .act"), who = box.querySelector(":scope > .reply .who");
      if (resolve && who) (who.prepend(resolve), box.querySelector(".where")!.remove());
      placeDrafts(box, "diff");
      paintSuggestions(box);
      return { line: +a.dataset.line!, old: a.dataset.side === "LEFT", content: [box] };
    });
  const fresh = [...drafts.values()].filter((d) => d.pr === prKey() && d.at?.path === path).map((d) => ({ line: d.at!.line, old: d.at!.old, content: [d.box] }));
  return [...threads, ...fresh];
}
