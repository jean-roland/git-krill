// The commit graph, the sidebar of refs, their menus and the find bar.
import { invoke } from "@tauri-apps/api/core";
import { layoutGraph } from "./core.js";
import { closeRebase, ontoRange, openRebase, rebaseRange } from "./rebase";
import { Change, Commit, LOG_LIMIT, Stash, Status, Submodule, Worktree, active, closeTab, commits, dropEdits, fakeCommit, findRef, FOLDS_KEY, gitOp, headHash, hiddenRemotes, hiddenSet, hideItem, isHead, isRepo, keepTab, newTab, onWorkingSet, opInfo, WORKING_SET, SET_BRANCH, openRepo, paintRepoName, pull, push, pushBranch, pushTo, redraw, refresh, refs, replaceTab, remoteTags, repo, run, selection, sideFolds, splitRemote, stashAsking, status, switchTab, tabs, thisWorktree, toggleHidden, toggleRemote, updateHidden } from "./repo";
import { $, COLORS, ICONS, MenuItem, ask, askName, basename, copy, dateTimeText, dialog, h, hideBanner, ico, input, mod, pickName, plural, popup, say, short, showBanner, showMenu, spriteId, store, svg, toast } from "./ui";
import { dropTerm } from "./terminal";
import { baseItems, closePr, everyonesCount, isMineOnly, mergedHeads, newPr, prBase, prChip, prCount, prItems, prOf, prRows, pullsHere, setPrBase, toggleMineOnly } from "./pr";
import { conflictCount, conflictLine, fileCounts, opLine, renderPanel, setMsg, wipFiles } from "./panel";

type Label = { name: string; tag: boolean; head: boolean; local: boolean; remotes: string[] };
// lib.rs Project: a repo tool checkout's project, path under its top, branch empty when detached
type Project = { path: string; branch: string; head: string; ahead: number | null; behind: number | null; changed: number; untracked: number; worktrees: [string, string][]; error: string };
// the projects beside this one in its repo tool checkout, and when they were asked
let projects: { top: string; list: Project[] | null; at: number } = { top: "", list: null, at: 0 };
// the ask a refresh within 5 s of the last one put off
let projectsLater = 0;
// the newest ask of this tab's project alone: an older answer landing later is dropped
let ownAsks = 0;
// the last read of this tab's project alone applied, and when it began: a full ask begun before it keeps that row
let ownRead = { path: "", at: 0 };
// the checkouts whose Fetch every project runs: their button spins, sidebar repaints included
const fetchingAll = new Set<string>();

/** The repo tool checkout's projects, asked at most every 5 s: a refresh sooner asks this tab's project alone at once, the others at the 5 s mark; the sidebar repaints when they changed. */
export async function loadProjects() {
  const top = refs.repoTop;
  clearTimeout(projectsLater);
  if (!top) return;
  const wait = top === projects.top ? projects.at + 5000 - Date.now() : 0;
  if (wait > 0) {
    projectsLater = setTimeout(loadProjects, wait);
    return loadOwnProject(top);
  }
  // another checkout's: asked now, the refreshes meanwhile wait for it
  if (top !== projects.top) projects = { top, list: null, at: 0 };
  projects.at = Date.now();
  const r = repo, asked = projects.at, answer = await invoke<Project[]>("repo_projects", { top }).catch(() => []);
  if (r !== repo || top !== refs.repoTop) return;
  // this tab's project read alone since this ask began: that read is the newer
  const own = ownRead.at > asked ? projects.list?.find((p) => p.path === ownRead.path) : undefined;
  const list = own ? answer.map((p) => (p.path === own.path ? own : p)) : answer;
  if (top === projects.top && JSON.stringify(list) === JSON.stringify(projects.list)) return;
  projects = { top, list, at: projects.at };
  renderSide();
}

/** This tab's own project, asked at once while the others wait for their 5 s mark: a checkout here shows on its row without delay. */
async function loadOwnProject(top: string) {
  const path = projects.list?.find(isThisTab)?.path;
  if (path === undefined) return;
  const r = repo, ask = ++ownAsks, at = Date.now();
  const p = await invoke<Project>("repo_project", { top, path }).catch(() => null);
  // into the list as it is now: a full ask may have replaced it meanwhile
  const list = projects.list, i = list?.findIndex((q) => q.path === path) ?? -1;
  if (!p || !list || i < 0 || r !== repo || ask !== ownAsks || top !== projects.top) return;
  ownRead = { path, at };
  if (JSON.stringify(p) === JSON.stringify(list[i])) return;
  projects.list = list.map((q, k) => (k === i ? p : q));
  renderSide();
}

/** A Workspace project's menu: open it, fetch it, find its folder. */
function projectMenu(p: Project, path: string, here: boolean): MenuItem[] {
  return [
    { title: p.path, icon: ICONS.repo },
    ...(here ? [] : ([["Open", () => openRepo(path)]] as MenuItem[])),
    // this tab's own: the graph follows
    ["Fetch", () => (here ? gitOp("fetch") : fetchProject(p, path))],
    null,
    ["Show in folder", () => run("open_default", { repo: projects.top, path: p.path, folder: false }).catch((e) => say(String(e), true))],
    ["Copy path", () => copy(path)],
  ];
}

// fetches at once: a server takes so many new connections at a time (sshd's MaxStartups starts refusing past 10)
const FETCHES_AT_ONCE = 6;

/** `git fetch --all --prune` in every project of the workspace, a few at a time; their rows then asked again, this tab refreshed. */
async function fetchAll() {
  const list = projects.list ?? [], top = projects.top, answers: string[] = [];
  if (!list.length || fetchingAll.has(top)) return;
  fetchingAll.add(top);
  renderSide();
  say(`Fetching ${plural(list.length, "project")}…`, false, true);
  let next = 0;
  const fetchNext = async () => {
    for (let i = next++; i < list.length; i = next++) {
      const p = list[i];
      answers[i] = await run<string>("git_op", { repo: `${top}/${p.path}`, op: "fetch", arg: "" }, true).then(() => "", (e) => `${p.path}: ${String(e).split("\n")[0]}`);
    }
  };
  // a second's turn at least: a quick fetch is seen to happen
  await Promise.all([...Array.from({ length: Math.min(FETCHES_AT_ONCE, list.length) }, fetchNext), new Promise((r) => setTimeout(r, 1000))]);
  const failed = answers.filter(Boolean);
  fetchingAll.delete(top);
  renderSide();
  if (failed.length) toast(`Fetch failed in ${plural(failed.length, "project")}`, failed.join("\n"), "err");
  say(`Fetched ${plural(list.length - failed.length, "project")}`);
  projects.at = 0;
  loadProjects();
  refresh();
}

/** `git fetch --all --prune` in another project of the workspace, its row then asked again. */
async function fetchProject(p: Project, path: string) {
  const name = projectName(p);
  say(`Fetching ${name}…`, false, true);
  const ok = await run<string>("git_op", { repo: path, op: "fetch", arg: "" }).then(
    () => true,
    (e) => (say(String(e), true), false),
  );
  if (ok) say(`Fetched ${name}`);
  projects.at = 0;
  loadProjects();
}

/** A project's branch against its upstream, in words. */
function projectBranch(p: Project) {
  if (!p.branch) return `Detached at ${p.head}`;
  if (p.ahead === null) return `${p.branch}, no upstream`;
  if (p.ahead || p.behind) return `${p.branch}, ${p.ahead} ahead, ${p.behind} behind its upstream`;
  return `${p.branch}, in step with its upstream`;
}

// the manifest's checkout, that repo_projects lists first
const MANIFEST = ".repo/manifests";
/** A project's name on its row: its folder's, or "manifest". */
const projectName = (p: Project) => (p.path === MANIFEST ? "manifest" : basename(p.path));
/** Whether `p` is the project open in this tab. */
const isThisTab = (p: Project) => `${projects.top}/${p.path}` === (refs.worktrees[0]?.path ?? repo);
/** A project's uncommitted changes, in words. */
const projectChanges = (p: Project) => (p.changed || p.untracked ? `Uncommitted changes: ${p.changed} changed, ${p.untracked} untracked` : "No uncommitted changes");

const ROW = 26, LANE = 22;
// rows per chunk; the chunks within two of the view are drawn, a fast scroll fills one at a time
const CHUNK = 40;
let findHits: string[] = [];
let findAt = -1;
// the graph rows and their lane colors, drawn by chunks: only those near the view are in the DOM
export let shown: Commit[] = [];
let rowColors: string[] = [];
export let chunks: HTMLElement[] = [];
let laneW = 0;
// how far the lanes are scrolled sideways, when wider than their column
let gx = 0;
// the graph column's widest by default, in px: ten lanes; past it the lanes scroll
const GRAPH_MAX = 10 * LANE + 10;
let graphLayout: { width: number; nodes: number[]; edges: { row: number; lane: number; toRow: number; toLane: number; via: number }[] } = { width: 0, nodes: [], edges: [] };

/* branches sidebar */

// each remote's tag list as a set, made once per answer: thousands of tag rows look into it
const tagSets = new WeakMap<string[], Set<string>>();
const hasTag = (tags: string[] | undefined, name: string) => !!tags && (tagSets.get(tags) ?? tagSets.set(tags, new Set(tags)).get(tags)!).has(name);

/** The cloud on a tag the remotes have, none when no remote has it or none answered. */
function tagCloud(name: string) {
  const on = refs.remotes.filter((r) => hasTag(remoteTags.get(repo)?.[r], name));
  return on.length ? [ico(ICONS.remote, on.map((r) => `${name} on ${r} (remote tag)`).join("\n"))] : [];
}

function trackLabel(track: string) {
  const ahead = track.match(/ahead (\d+)/)?.[1], behind = track.match(/behind (\d+)/)?.[1];
  return [ahead && `↑${ahead}`, behind && `↓${behind}`].filter(Boolean).join(" ");
}

/** The eye at a sidebar row's left edge: hides `key` (a ref, or a stash's hash) from the graph, or shows it again. */
function eye(key: string, hidden: boolean, toggle = () => toggleHidden(key)) {
  return h("button", {
    className: `eye${hidden ? " on" : ""}`,
    title: hidden ? "Show in the graph" : "Hide from the graph",
    innerHTML: svg(hidden ? ICONS.eyeOff : ICONS.eye),
    // the row under it would jump, fold or check out
    onclick: (e: Event) => (e.preventDefault(), e.stopPropagation(), toggle()),
    ondblclick: (e: Event) => e.stopPropagation(),
  });
}

/** The chip of the pull request open from branch `name` at `hash`, if any; on `remote`'s copy, only the pull requests' own remote's or one at its commit. */
function prChips(name: string, hash: string, remote = "") {
  const pr = prOf(name, hash);
  const ours = !remote || remote === pullsHere()?.remote || pr?.headRefOid === hash;
  return pr && ours ? [prChip(pr)] : [];
}

/** A sidebar row; `hide` is what its eye keeps out of the graph, none on the checked out branch. */
function sideItem(label: string, icon: string, hash: string, extra: string, cls: string, menu: () => MenuItem[], dbl?: () => unknown, hide?: string) {
  const hidden = !!hide && hiddenSet.has(hide);
  return h(
    "div",
    // the menu is made on right-click: thousands of branches each looking themselves up cost seconds
    { className: `item ${cls}${hidden ? " hidden-ref" : ""}`, title: label, onclick: () => jumpTo(hash), ondblclick: dbl ?? null, oncontextmenu: (e: MouseEvent) => popup(e, menu()) },
    ...(cls === "current" ? [h("span", { className: "ico check", innerHTML: svg(ICONS.check) })] : hide ? [eye(hide, hidden)] : []),
    ico(ICONS[icon]),
    h("span", { className: "label", textContent: label }),
    h("small", { textContent: extra }),
  );
}

export function renderSide() {
  // what the user folded stays folded, the same in every repository
  const r = repo, folds = sideFolds();
  updateHidden();
  // a null count: still being asked, a spinner in its place
  const section = (key: string, title: string, count: number | null, rows: () => HTMLElement[], open: boolean, icon: string, tip: string) => {
    // the count first: floated right, it keeps its line however narrow the title gets
    const n = h("span", { className: "n" }, count === null ? h("span", { className: "spinner", title: "Loading" }) : String(count));
    const d = h("details", { open: folds[key] ?? open }, h("summary", { title: tip }, n, ico(ICONS[icon]), title));
    // a folded section's rows are made when it first opens
    let filled = false;
    const fill = () => !filled && d.open && ((filled = true), d.append(...rows()));
    fill();
    // a section made open fires toggle too: stored only when it changes what is kept, hundreds of folders otherwise write on every repaint
    d.ontoggle = () => {
      fill();
      if (r === repo && (sideFolds()[key] ?? open) !== d.open) store(FOLDS_KEY, JSON.stringify({ ...sideFolds(), [key]: d.open }));
    };
    d.dataset.key = key;
    return d;
  };
  // every configured remote, one without branches yet too: its menu edits a mistyped URL
  const local: string[][] = [], tags: string[][] = [], remotes = new Map<string, string[][]>(refs.remotes.map((r) => [r, []]));
  for (const r of refs.refs) {
    if (r.name.startsWith("refs/heads/")) local.push([r.name.slice("refs/heads/".length), r.hash, r.track, r.name]);
    else if (r.name.startsWith("refs/remotes/")) {
      const full = r.name.slice("refs/remotes/".length), [remote] = splitRemote(full);
      if (!remotes.has(remote)) remotes.set(remote, []);
      remotes.get(remote)!.push([full, r.hash, r.name]);
    } else tags.push([r.name.slice("refs/tags/".length), r.hash, r.name]);
  }
  const localRow = ([name, hash, track, ref]: string[]) => {
    const current = name === status?.branch;
    const row = sideItem(name, "branch", hash, trackLabel(track), current ? "current" : "", () => branchMenu(name, false), () => current || checkoutBranch(name, false), current ? undefined : ref);
    // with two remotes or more, the one it pushes to, else its upstream's, after its counts; a local upstream names none
    const r = findRef(ref), [goesTo] = splitRemote(r?.push || r?.upstream || "");
    if (refs.remotes.length > 1 && refs.remotes.includes(goesTo)) {
      row.append(h("small", { className: "push-to", textContent: `→ ${goesTo}` }));
      row.title = `${name}\nPulls from ${r?.upstream || "nowhere"}\nPushes to ${r?.push || "nowhere set"}`;
    }
    // its upstream was deleted on the remote, like a merged pull request's branch
    if (track === "[gone]") row.append(ico(ICONS.gone, `${findRef(ref)?.upstream || "Its upstream"} was deleted on the remote`));
    row.append(...prChips(name, hash));
    return row;
  };
  // Local only: a remote's branches that a local branch has, under the same name or as its upstream
  const localNames = new Set(local.map(([name]) => name)), upstreams = new Set(local.map(([, , , ref]) => findRef(ref)?.upstream));
  const kept = (rows: string[][]) => (isLocalOnly() ? rows.filter(([full]) => localNames.has(splitRemote(full)[1]) || upstreams.has(full)) : rows);
  const remoteRow = ([full, hash, ref]: string[]) => {
    const [remote, name] = splitRemote(full);
    const row = sideItem(name, "branch", hash, "", "", () => branchMenu(full, true), () => checkoutBranch(full, true), ref);
    row.append(...prChips(name, hash, remote));
    return row;
  };
  const tagRow = ([name, hash, ref]: string[]) => {
    const row = sideItem(name, "tag", hash, "", "", () => tagMenu(name), undefined, ref);
    // an unpushed tag keeps the cloud's place: the laptops stay in one column
    const cloud = tagCloud(name)[0] ?? Object.assign(ico(ICONS.remote), { style: "visibility: hidden" });
    row.append(ico(ICONS.local, `${name} (local tag)`), cloud);
    return row;
  };
  const stashRow = (s: Stash) =>
    h(
      "div",
      {
        className: `item${hiddenSet.has(s.hash) ? " hidden-ref" : ""}`,
        title: `${s.name}: ${s.subject}`,
        onclick: () => showStash(s, true),
        oncontextmenu: (e: MouseEvent) => popup(e, stashMenu(s)),
      },
      eye(s.hash, hiddenSet.has(s.hash)),
      ico(ICONS.stash),
      h("span", { className: "label", textContent: s.subject }),
    );
  const worktreeRow = (w: Worktree, k: number) => {
    const here = w === thisWorktree();
    const extra = w.locked ? "locked" : "";
    // its eye is its branch's
    const el = sideItem(w.branch || `detached at ${short(w.head)}`, "worktree", w.head, extra, here ? "current" : "", () => worktreeMenu(w, k === 0), () => here || openWorktree(w.path), here || !w.branch ? undefined : `refs/heads/${w.branch}`);
    el.title = w.path;
    // the main checkout: a house, not a word that reads like its branch
    if (!k) el.append(ico(ICONS.home, "Main checkout"));
    return el;
  };
  // a worktree whose folder is gone is being pruned
  const live = refs.worktrees.filter((w) => !w.prunable);
  // the folder every submodule shares, like submodules/, says nothing on each row
  const dirs = refs.submodules.map((s) => s.path.slice(0, s.path.lastIndexOf("/") + 1));
  const shared = dirs.every((d) => d === dirs[0]) ? (dirs[0] ?? "") : "";
  const submoduleRow = (s: Submodule) => {
    const [icon, cls, state] = submoduleState(s);
    return h(
      "div",
      { className: "item", title: `${s.path}\n${s.url}\n${state}`, ondblclick: () => (s.head ? openSubmodule(s.path) : gitOp("submodule-update", s.path)), oncontextmenu: (e: MouseEvent) => popup(e, submoduleMenu(s)) },
      h("span", { className: `ico sub-state ${cls}`, innerHTML: svg(ICONS[icon]) }),
      ico(ICONS.submodule),
      h("span", { className: "label", textContent: s.path.slice(shared.length) }),
      h("small", { textContent: [s.ahead && `↑${s.ahead}`, s.behind && `↓${s.behind}`].filter(Boolean).join(" ") }),
    );
  };
  const projectRow = (p: Project) => {
    const path = `${projects.top}/${p.path}`, here = isThisTab(p);
    // listed by the manifest, not readable here: its folder gone, or not a repository
    if (p.error)
      return h(
        "div",
        { className: "item project off", title: `${path}\nNot readable: ${p.error}`, oncontextmenu: (e: MouseEvent) => popup(e, [["Copy path", () => copy(path)]]) },
        h("span", { className: "ico sub-state out", innerHTML: svg(ICONS.warn) }),
        ico(ICONS.repo),
        h("span", { className: "label", textContent: projectName(p) }),
        h("small", { textContent: "not readable" }),
      );
    // out of step: changes here, or commits on one side only
    const out = !!(p.changed || p.untracked || p.ahead || p.behind);
    const where = [p.branch || `detached at ${p.head}`, p.ahead && `↑${p.ahead}`, p.behind && `↓${p.behind}`].filter(Boolean).join(" ");
    const linked = p.worktrees.length ? `Linked worktrees:\n${p.worktrees.map(([folder, branch]) => `${folder}: ${branch || "detached"}`).join("\n")}` : "";
    // its folder's name: the path is in the tooltip, the row stays readable in a narrow sidebar
    return h(
      "div",
      {
        className: `item project${here ? " current" : ""}`,
        title: [path, projectBranch(p), projectChanges(p), linked].filter(Boolean).join("\n"),
        ondblclick: () => here || openRepo(path),
        oncontextmenu: (e: MouseEvent) => popup(e, projectMenu(p, path, here)),
      },
      h("span", { className: `ico sub-state ${out ? "out" : "ok"}`, innerHTML: svg(ICONS[out ? "sync" : "check"]) }),
      ico(ICONS.repo),
      h("span", { className: "label", textContent: projectName(p) }),
      h("small", { textContent: where }),
      ...(p.worktrees.length ? [ico(ICONS.worktree, linked)] : []),
    );
  };
  // a repo tool checkout: its projects, one repository each, null until asked; none elsewhere
  let listed: Project[] | null = [];
  if (refs.repoTop) listed = projects.top === refs.repoTop ? projects.list : null;
  // a sub-section per parent folder, like packages and products: a project's folder name may be under both; the manifest and top-level projects first
  const workspaceRows = () => {
    const folders = new Map<string, Project[]>();
    for (const p of listed ?? []) {
      const dir = p.path === MANIFEST ? "" : p.path.slice(0, Math.max(0, p.path.lastIndexOf("/")));
      if (!folders.has(dir)) folders.set(dir, []);
      folders.get(dir)!.push(p);
    }
    const top = folders.get("") ?? [];
    folders.delete("");
    return [...top.map(projectRow), ...[...folders].map(([dir, ps]) => section(`workspace/${dir}`, dir, ps.length, () => ps.map(projectRow), true, "projects", `Projects in ${dir}`))];
  };
  const workspace = addButton(section("workspace", "Workspace", listed?.length ?? null, workspaceRows, !!refs.repoTop, "repo", "Repositories checked out together by the repo tool, with the branch and changes of each"), "Fetch every project", fetchAll, "sync");
  // turning while Fetch every project runs; greyed outside a repo tool checkout
  const fetchButton = workspace.querySelector<HTMLElement>(".add")!;
  fetchButton.classList.toggle("busy", fetchingAll.has(refs.repoTop));
  if (!refs.repoTop) Object.assign(fetchButton, { title: "Nothing to fetch: not a repo tool checkout" }).classList.add("off");
  paintRepoName();
  // a branch or a tag on the checked out commit, named in a dialog
  const createHere = (title: string, op: string) => () =>
    headHash() ? dialog(title, [["Name", ""]], "Create", ([n]) => n && gitOp(op, [n, headHash()])) : say("No commit yet: commit first", true);
  $("sidebar").replaceChildren(
    addButton(section("local", "Local", local.length, () => local.map(localRow), true, "local", "Branches of the repository present on this computer"), "Create a branch on the checked out commit and check it out", createHere("Create a branch", "branch-create")),
    addButton(remoteFilter(section("remote", "Remote", remotes.size, () => [...remotes].map(([name, rows]) => remoteSection(section(`remote/${name}`, name, kept(rows).length, () => kept(rows).map(remoteRow), false, "globe", `Branches on ${name}, as the last fetch saw them`), name)), true, "remote", "Remotes of the repository and their branches")), "Add a remote", addRemote),
    addButton(section("tags", "Tags", tags.length, () => tags.map(tagRow), false, "tag", "Tags of the repository"), "Create a tag on the checked out commit", createHere("Create a tag", "tag-create")),
    addButton(section("stashes", "Stashes", refs.stashes.length, () => refs.stashes.map(stashRow), false, "stash", "Changes put aside with Stash, newest first"), "Stash all changes under a message", stashAsking),
    // shown even empty, for their +: folded until opened
    addButton(section("worktrees", "Worktrees", live.length, () => live.map(worktreeRow), false, "worktree", "Folders checked out from this repository, each on its own branch"), "Create a worktree", () => createWorktree("", headHash(), status?.branch ?? "")),
    addButton(section("submodules", "Submodules", refs.submodules.length, () => refs.submodules.map(submoduleRow), false, "submodule", "Repositories nested in this one, each pinned to a commit"), "Add a submodule", addSubmodule),
    prSection(section("pulls", "Pull requests", prCount(), prRows, true, "pr", "Pull requests opened for this repository")),
    workspace,
  );
  trimReach();
}

// how far down the sidebar scrolls at least, in px, blank past its last section: a fold or a filter that took rows away keeps its header in place with it
let reach = 0;
const setReach = (px: number) => ((reach = px), $("sidebar").style.setProperty("--reach", `${px}px`));

/** Run `change`, then scroll the sidebar so section `key`'s header shows where it did, blank space past the last section making up for rows gone. */
export function keepHeader(key: string, change: () => void) {
  const side = $("sidebar"), header = () => side.querySelector(`details[data-key="${CSS.escape(key)}"] > summary`);
  const was = header()?.getBoundingClientRect().top;
  change();
  const now = header()?.getBoundingClientRect().top;
  if (was === undefined || now === undefined) return;
  const to = side.scrollTop + now - was;
  if (to + side.clientHeight > side.scrollHeight) setReach(to + side.clientHeight);
  side.scrollTop = to;
}

/** Cut the blank space past the sidebar's last section down to what shows of it: nothing moves. */
export function trimReach() {
  const side = $("sidebar"), shown = side.scrollTop + side.clientHeight;
  if (reach > shown) setReach(side.scrollTop ? shown : 0);
}

/** A button on a section's header, shown on hover: by default its +, adding one more of what it lists; `icon` an ICONS key, its class too. */
function addButton(d: HTMLElement, title: string, add: (b: HTMLElement) => unknown, icon = "a") {
  // the fold stays as it is
  d.querySelector("summary .n")!.after(h("button", { className: `add ${icon}`, title, innerHTML: svg(ICONS[icon]), onclick: (e: Event) => (e.preventDefault(), e.stopPropagation(), add(e.currentTarget as HTMLElement)) }));
  return d;
}

// whether the Remote section lists only the branches a local branch has, the same in every repository
const LOCAL_ONLY_KEY = "remote-local-only";
const isLocalOnly = () => store(LOCAL_ONLY_KEY) === "on";

/** The Local only button on the Remote section `d`'s header: shown while on, as the branch counts are then a part. */
function remoteFilter(d: HTMLElement) {
  const on = isLocalOnly(), tip = on ? "Show every remote branch" : "Show only the remote branches you have locally: under the same name, or as a branch's upstream";
  addButton(d, tip, () => keepHeader("remote", () => (store(LOCAL_ONLY_KEY, on ? "off" : "on"), renderSide())), "local").querySelector(".add.local")!.classList.toggle("on", on);
  return d;
}

/** The Pull requests section `d` with its + and, left of it, its filters once the GitHub repository they are kept for listed its pull requests. */
function prSection(d: HTMLElement) {
  const p = pullsHere();
  if (p?.slug && !p.why) prFilters(d);
  return addButton(d, "Create a pull request from the checked out branch", newPr);
}

/** The Mine and target branch buttons on `d`'s header: shown while on, as its count is then a part. */
function prFilters(d: HTMLElement) {
  const mine = isMineOnly(), base = prBase();
  // the target branch menu closed too: its counts follow Mine
  const filter = (change: () => unknown) => (($("menu").hidden = true), keepHeader("pulls", () => (change(), renderSide())));
  const baseTip = base ? `Only the pull requests into ${base}: pick another target branch` : "Show only the pull requests into one target branch";
  const pickBase = (b: HTMLElement) => {
    const r = b.getBoundingClientRect(), items = baseItems((to) => filter(() => setPrBase(to)));
    if (items.length) showMenu(items, r.left, r.bottom, b);
  };
  addButton(d, baseTip, pickBase, "branch").querySelector(".add.branch")!.classList.toggle("on", !!base);
  const mineTip = mine ? `Show everyone's pull requests (${everyonesCount()})` : "Show only mine: opened by me, assigned to me or waiting for my review";
  addButton(d, mineTip, () => filter(toggleMineOnly), "user").querySelector(".add.user")!.classList.toggle("on", mine);
}

/** `git submodule add`, by default in a folder named after the repository it clones. */
function addSubmodule() {
  dialog("Add a submodule", [["URL", ""], ["Folder (empty: named after the repository)", ""]], "Add", ([url, path]) =>
    url && gitOp("submodule-add", [url, path || url.replace(/(\.git)?\/*$/, "").split(/[/:]/).pop()!]),
  );
}

/** `git remote add`, fetched at once; the first one named origin by default. */
function addRemote() {
  dialog("Add a remote", [["Name", refs.remotes.length ? "" : "origin"], ["URL", ""]], "Add", ([name, url]) => name && url && gitOp("remote-add", [name, url]));
}

/** A submodule's state icon, its class and what it means. */
function submoduleState(s: Submodule): [string, string, string] {
  const here = basename(repo);
  if (!s.head) return ["warn", "out", "Not initialized: double-click to check it out"];
  if (!s.recorded) return ["sync", "out", `Added, not in a commit of ${here} yet`];
  if (s.head !== s.recorded) return ["sync", "out", `Out of sync: checked out on another commit than ${here} records`];
  if (s.modified || s.untracked) return ["sync", "out", "Uncommitted changes in it"];
  return ["check", "ok", `In sync with ${here}`];
}

// in this tab, one level deep: a submodule's own submodules open in a tab of their own
export const openSubmodule = (path: string) =>
  tabs[active].parent
    ? (toast(`Opened ${basename(path)} in a new tab`, "A tab steps into one submodule level only.", "info"), openRepo(`${repo}/${path}`))
    : openWorktree(`${repo}/${path}`, repo);

/** Back on the recorded commit, its changed and untracked files dropped, after asking. */
export const discardSubmodule = (path: string) =>
  ask(`Discard every change in submodule ${path}? Its changed and untracked files are lost, and it goes back to the commit ${basename(repo)} records.`, "Discard").then(
    (ok) => ok && gitOp("submodule-discard", path),
  );

function submoduleMenu(s: Submodule): MenuItem[] {
  const out = s.head !== s.recorded, dirty = out || s.modified || s.untracked;
  return [
    { title: s.path, icon: ICONS.submodule },
    ...(s.head
      ? ([
          ...(tabs[active].parent ? [] : [["Open", () => openSubmodule(s.path)]]),
          ["Open in a new tab", () => openRepo(`${repo}/${s.path}`)],
          ...(out ? [["Update to the recorded commit", () => gitOp("submodule-update", s.path)]] : []),
        ] as MenuItem[])
      : ([["Initialize", () => gitOp("submodule-update", s.path)]] as MenuItem[])),
    ...(s.head && dirty ? ([["Discard changes", () => discardSubmodule(s.path)]] as MenuItem[]) : []),
    null,
    ["Edit URL", () => dialog("Edit submodule URL", [["URL", s.url]], "Save", ([url]) => url && url !== s.url && gitOp("submodule-set-url", [s.path, url]))],
    [
      "Delete",
      () =>
        ask(`Delete submodule ${s.path}? Its folder and its clone are removed; the removal is staged, to commit.`, "Delete").then((ok) => ok && gitOp("submodule-delete", [s.path, s.name])),
    ],
    null,
    ["Copy path", () => copy(s.path)],
  ];
}

/** The worktree other than this one that has `branch` checked out, its folder still there. */
export const worktreeOf = (branch: string) => refs.worktrees.find((w) => w.branch === branch && w !== thisWorktree() && !w.prunable);

function worktreeMenu(w: Worktree, main: boolean): MenuItem[] {
  const here = w.path === repo;
  return [
    { title: w.branch || basename(w.path), icon: ICONS.worktree },
    ...(here ? [] : ([["Open worktree", () => openWorktree(w.path)]] as MenuItem[])),
    ...(main || here ? [] : ([["Remove worktree", () => removeWorktree(w)]] as MenuItem[])),
    ...(here || !w.branch ? [] : [hideItem(`refs/heads/${w.branch}`)]),
    null,
    ["Copy path", () => copy(w.path)],
  ];
}

/** Show worktree `path` in this tab, or switch to the tab that has it; a submodule opened from `parent` too. */
export async function openWorktree(path: string, parent = "") {
  const i = tabs.findIndex((t) => t.repo === path);
  if (i >= 0) return switchTab(i);
  if (!(await isRepo(path))) return say(`${path} no longer exists`, true);
  if (!(await dropEdits())) return;
  // the shell ran in the old folder
  dropTerm(tabs[active]);
  // the sidebar stays where it was: a worktree lists the same rows, the one just opened among them; a submodule's are its own
  const sideAt = parent ? 0 : $("sidebar").scrollTop;
  // the tab as it was comes back on the way out: its draft, undo steps, selection
  // newTab's own object: its worktree check fills it in later
  replaceTab(Object.assign(newTab(path, parent), { back: keepTab() }));
  await switchTab(active, false);
  $("sidebar").scrollTop = sideAt;
}

/** `git worktree add` of `branch`, or of a new branch from commit `from`, by default in a folder beside the repository's; this tab then shows it. */
async function createWorktree(branch: string, from = "", busy = "") {
  if (branch && !(await pruneHolder(branch, "go on"))) return;
  // a repo tool checkout keeps them out of its tree, where its build would find them: <top>/../wt
  const main = refs.worktrees[0]?.path ?? repo, top = refs.repoTop;
  const beside = (b: string) => `${top ? `${top.slice(0, top.lastIndexOf("/"))}/wt/${basename(main)}` : main}-${b.replace(/\//g, "-")}`;
  if (!from) return dialog(`Create a worktree from ${branch}`, [["Folder", beside(branch)]], "Create", ([path]) => path && addWorktree("worktree-add", [path, branch]));
  const name = busy ? `New branch name (${busy} is checked out already, a branch goes in one worktree only)` : "New branch name";
  dialog(`Create a worktree from ${busy || short(from)}`, [[name, ""], ["Folder (empty: beside the repository, named after the branch)", ""]], "Create", ([b, path]) =>
    b && addWorktree("worktree-add-new", [path || beside(b), JSON.stringify([b, from])]),
  );
}

async function addWorktree(op: string, args: [string, string]) {
  const r = repo, known = new Set(refs.worktrees.map((w) => w.path));
  // git's own path for it: a typed folder may be relative or unnormalized; another tab's refs would not have it
  const added = (await gitOp(op, args)) && repo === r && refs.worktrees.find((w) => !known.has(w.path));
  if (added) openWorktree(added.path);
}

/** Back from a worktree or a submodule to its repository, in this tab. */
export async function stepBack() {
  const t = tabs[active], parent = t.parent;
  if (!parent || !(await dropEdits())) return;
  // already open in a tab of its own: that one, this one closing
  const open = tabs.find((o) => o !== t && o.repo === parent);
  if (open) return closeTab(active).then(() => switchTab(tabs.indexOf(open)));
  dropTerm(t);
  replaceTab(t.back?.repo === parent ? t.back : newTab(parent));
  await switchTab(active, false);
}

/** `git worktree remove`, forced after a warning when it has changes; its branch can go too. */
async function removeWorktree(w: Worktree, branchToo = false) {
  const [s, merged, losses] = await Promise.all([
    invoke<Status>("status", { repo: w.path }).catch(() => null),
    !w.branch || run<boolean>("is_merged", { branch: w.branch }).catch(() => false),
    // not read: said, and only a forced removal goes past it
    invoke<string>("worktree_losses", { path: w.path }).then((l) => l.trim(), (e) => `Not read: ${e}`),
  ]);
  const changed = !!s && s.staged.length + s.unstaged.length > 0;
  // git removes a worktree with checked out submodules only by force, their own repositories with it: what they hold is listed, a long list cut
  const force = changed || !!losses;
  const lost = [changed && "its uncommitted changes", losses && "what its submodules hold"].filter(Boolean).join(" and ");
  const lines = losses.split("\n"), held = lines.length > 12 ? [...lines.slice(0, 12), `… ${lines.length - 12} more lines`] : lines;
  // this one question covers the branch too: unmerged commits are named in it
  const unmerged = merged ? "" : ` (not merged into ${findRef(`refs/heads/${w.branch}`)?.upstream || status?.branch || "HEAD"})`;
  const r = repo;
  const removed = `Removed worktree ${basename(w.path)}`;
  const remove = (andBranch: boolean) => async () => {
    // the refresh between the two ops finds the branch free of its worktree: not offered as gone on its remote, it is deleted next
    // the mark set here only: one left by an earlier offer stays
    const seen = `${r}\0${w.branch}`, marked = andBranch && !goneSeen.has(seen);
    if (marked) goneSeen.add(seen);
    // one toast for both, the branch's: git's line there has its last commit
    const isRemoved = await gitOp(force ? "worktree-force-remove" : "worktree-remove", w.path, true, andBranch ? "" : undefined);
    // the worktree kept: its branch is offered again once free
    if (!isRemoved && marked) goneSeen.delete(seen);
    if (!isRemoved || !andBranch) return;
    // still in the tab it was asked from; else, or the branch kept, the removal is told alone
    if (repo !== r || !(await gitOp(merged ? "branch-delete" : "branch-force-delete", w.branch, true, `${removed} and deleted branch ${w.branch}`))) toast(removed, "", "info");
  };
  const branch = `${merged ? "delete" : "force delete"} branch`;
  // the question bold, what goes with it under it
  const question = `Remove worktree ${basename(w.path)}${lost ? ` and lose ${lost}` : ""}?\n`;
  const inSubmodules = losses ? `\n\nIn its submodules:\n${held.join("\n")}` : "";
  // asked from the branch: git deletes none a worktree has checked out
  if (branchToo) return dialog(`${question}${w.branch} is checked out there: its folder is deleted, the branch with it${unmerged}.${inSubmodules}`, [], `Remove and ${branch}`, remove(true));
  dialog(`${question}Its folder is deleted${w.branch ? `, its branch ${w.branch} stays${unmerged}` : ""}.${inSubmodules}`, [], force ? "Force remove" : "Remove", remove(false), w.branch ? [[`Remove and ${branch}`, remove(true)]] : []);
}

/** Eye toggle and menu on a remote's folder in the sidebar. */
function remoteSection(d: HTMLElement, name: string) {
  const hidden = hiddenRemotes().includes(name);
  const sum = d.querySelector("summary")!;
  sum.prepend(eye(name, hidden, () => toggleRemote(name)));
  sum.oncontextmenu = (e) =>
    popup(e, [
      { title: name, icon: ICONS.globe },
      ["Fetch", () => gitOp("fetch-remote", name)],
      ["Edit", () => editRemote(name)],
      [hidden ? "Show" : "Hide", () => toggleRemote(name)],
      ["Remove", () => removeRemote(name)],
      null,
      ["Copy link", async () => copy(await webUrl(name))],
    ]);
  d.classList.toggle("hidden-remote", hidden);
  return d;
}

async function removeRemote(name: string) {
  const ok = await ask(`Remove remote ${name}? Its branches as last fetched go from this computer, and the branches following them lose their upstream. Nothing changes on ${name} itself.`, "Remove");
  // the repository asked from, another tab perhaps open once the op ends
  const key = `hidden-remotes:${repo}`;
  if (!ok || !(await gitOp("remote-remove", name))) return;
  // one added again under this name shows
  store(key, JSON.stringify((JSON.parse(store(key) ?? "[]") as string[]).filter((r) => r !== name)));
}

async function editRemote(name: string) {
  const urls = await run<{ fetch: string; push: string }>("remote_urls", { name }).catch((e) => (say(String(e), true), null));
  if (!urls) return;
  const fields: [string, string][] = [["Name", name], ["Pull URL", urls.fetch], ["Push URL", urls.push]];
  dialog("Edit remote", fields, "Save", async ([newName, fetch, push]) => {
    try {
      await run("edit_remote", { name, newName, fetch, push });
      say(`remote ${newName} saved`);
      // a hidden remote stays hidden under its new name
      if (newName !== name) store(`hidden-remotes:${repo}`, JSON.stringify(hiddenRemotes().map((r) => (r === name ? newName : r))));
    } catch (e) {
      say(String(e), true);
    }
    await redraw();
  });
}

/** Browser URL of a remote: git@host:org/repo.git, ssh://git@host:22/org/repo, https://user@host/org/repo.git. */
export async function webUrl(remote: string) {
  const url = (await run<{ fetch: string }>("remote_urls", { name: remote })).fetch;
  const m = url.match(/^(?:\w+:\/\/)?(?:[^@/]+@)?([^:/]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/);
  return m ? `https://${m[1]}/${m[2]}` : url;
}

/** The remote links point at: the current branch's upstream, else the first remote. */
export function linkRemote() {
  const up = findRef(`refs/heads/${status?.branch}`)?.upstream;
  const names = refs.refs.filter((r) => r.name.startsWith("refs/remotes/")).map((r) => splitRemote(r.name.slice("refs/remotes/".length))[0]);
  return up ? splitRemote(up)[0] : (names[0] ?? "");
}

export function jumpTo(hash: string) {
  if (!commits.some((c) => c.hash === hash)) return say(`${short(hash)} is older than the last ${tabs[active].limit} commits`, true);
  closePr(false);
  selection.stash = null;
  selection.hashes = [hash];
  selection.anchor = hash;
  selection.isRange = false;
  paintSelection();
  showRow(hash, "center");
  renderPanel();
}

function showStash(s: Stash, scroll = false) {
  closePr(false);
  selection.stash = s;
  selection.hashes = [];
  selection.anchor = s.hash;
  paintSelection();
  if (scroll) showRow(s.hash, "center");
  renderPanel();
}

const stashOf = (hash: string) => refs.stashes.find((s) => s.hash === hash);

function stashMenu(s: Stash): MenuItem[] {
  return [
    { title: s.subject, icon: ICONS.stash },
    ["Apply", () => gitOp("stash-apply", s.name)],
    ["Pop", () => gitOp("stash-pop", s.name)],
    ["Drop", () => ask(`Drop stash "${s.subject}"? It cannot be undone.`, "Drop").then((ok) => ok && gitOp("stash-drop", s.name))],
    null,
    ["Edit message", () => dialog("Edit stash message", [["Message", s.subject]], "Save", ([m]) => m && gitOp("stash-message", [s.name, m]))],
    hideItem(s.hash),
  ];
}

/** Empty the graph, for another tab. */
export function resetGraph() {
  closeRebase();
  // another tab's graph starts at its first lane
  gx = 0;
  shown = [];
  chunks = [];
  $("rows").replaceChildren();
  // the blank space the sidebar held for the last tab
  setReach(0);
}

/** Draw the graph from `commits`, at `scroll` when given, before its rows draw: no frame at the old place. */
export function renderGraph(scroll?: number) {
  updateHidden();
  const head = commits.find(isHead);
  const wip = fakeCommit("WIP", head ? [head.hash] : [], "// WIP");
  // always there: an empty WIP still opens the work tree's files (All files)
  const list = [wip, ...commits];
  // a stash hangs off its base commit
  for (const s of refs.stashes) {
    if (hiddenSet.has(s.hash)) continue;
    const at = list.findIndex((c) => c.hash === s.parents[0]);
    if (at >= 0) list.splice(at, 0, fakeCommit(s.hash, [s.parents[0]], s.subject));
  }
  graphLayout = layoutGraph(list);
  // wide enough for its column title
  laneW = Math.max(graphLayout.width * LANE + 10, 64);
  $("graph").style.setProperty("--lane-w", `${laneW}px`);
  shown = list;
  rowColors = list.map((_, i) => laneColor(graphLayout.nodes[i]));
  chunks = Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, k) =>
    h("div", { className: "chunk", style: `height: ${Math.min(CHUNK, list.length - k * CHUNK) * ROW}px` }),
  );
  const tab = tabs[active], more = commits.length >= tab.limit;
  const loadMore = h("button", { className: "load-more", innerHTML: svg(ICONS.down), onclick: () => ((tab.limit += LOG_LIMIT), (loadMore.disabled = true), redraw()) }, "Load more commits");
  $("rows").replaceChildren(...chunks, ...(more ? [loadMore] : []));
  if (scroll !== undefined) $("graph").scrollTop = scroll;
  scrollLanes();
  drawRows();
  if (!$("find").hidden) markHits();
}

/** The graph column's width: the lanes', up to the one dragged (or GRAPH_MAX). */
const graphW = () => Math.min(laneW, parseFloat($("graph").style.getPropertyValue("--graph-max")) || GRAPH_MAX);

/** The lanes scrolled `by` px sideways, kept within them; a cut edge fades. */
export function scrollLanes(by = 0) {
  const g = $("graph"), w = graphW();
  gx = Math.max(0, Math.min(laneW - w, gx + by));
  g.style.setProperty("--gx", `${gx}px`);
  g.classList.toggle("cut-left", gx > 0);
  g.classList.toggle("cut-right", gx + w < laneW);
  // its scrollbar along, once shown: an equal value fires no scroll back
  $("lane-bar").scrollLeft = gx;
}

/** The lanes' scrollbar dragged. */
export const laneBarScrolled = () => scrollLanes($("lane-bar").scrollLeft - gx);

/** A sideways wheel, or Shift with the wheel, scrolls the lanes when they are wider than their column. */
export function wheelLanes(e: WheelEvent) {
  // a touchpad's vertical swipe drifts sideways a little: the larger delta wins
  const dx = e.shiftKey ? e.deltaX || e.deltaY : Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : 0;
  if (!dx || laneW <= graphW()) return;
  e.preventDefault();
  // a mouse notch is ~100 px, most of the column: two lanes at most a step
  scrollLanes(Math.sign(dx) * Math.min(Math.abs(dx), 2 * LANE));
}

const laneX = (l: number) => l * LANE + LANE / 2 + 4;
const rowY = (r: number) => r * ROW + ROW / 2;
const laneColor = (l: number) => COLORS[l % COLORS.length];

/** The lanes of rows `from` to `to`: the edges crossing them, their dots and label links. */
function lanesSvg(from: number, to: number) {
  const X = laneX, Y = rowY, color = laneColor, list = shown;
  let svg = "";
  for (const e of graphLayout.edges) {
    if (e.toRow < from || e.row >= to) continue;
    const pts = [[e.lane, e.row]];
    if (e.toRow - e.row > 1) {
      if (e.via !== e.lane) pts.push([e.via, e.row + 1]);
      if (e.via !== e.toLane) pts.push([e.via, e.toRow - 1]);
    }
    pts.push([e.toLane, e.toRow]);
    let d = `M${X(pts[0][0])} ${Y(pts[0][1])}`;
    for (let k = 1; k < pts.length; k++) {
      const [l0, r0] = pts[k - 1], [l1, r1] = pts[k];
      const ym = (Y(r0) + Y(r1)) / 2;
      d += l0 === l1 ? `L${X(l1)} ${Y(r1)}` : `C${X(l0)} ${ym} ${X(l1)} ${ym} ${X(l1)} ${Y(r1)}`;
    }
    const dash = list[e.row].hash === "WIP" || stashOf(list[e.row].hash) ? ' stroke-dasharray="3 3"' : "";
    // the hollow WIP ring: its line leaves from the rim
    if (list[e.row].hash === "WIP") d = d.replace(/^M([\d.]+) ([\d.]+)/, (_, x, y) => `M${x} ${+y + 9}`);
    svg += `<path d="${d}" stroke="${color(e.via)}"${dash}/>`;
  }
  // commits show their author, merges stay a small dot
  for (let i = from; i < to; i++) {
    const c = list[i], l = graphLayout.nodes[i], at = `cx="${X(l)}" cy="${Y(i)}"`;
    // the size of an author's ring, dashed in its lane's colour like the line it starts
    if (c.hash === "WIP") svg += `<circle ${at} r="9" style="stroke:${color(l)}" class="wip"/>`;
    // a stash: the same ring squared, its icon in the lane's colour too
    else if (stashOf(c.hash))
      svg +=
        `<rect x="${X(l) - 10}" y="${Y(i) - 10}" width="20" height="20" style="stroke:${color(l)}" class="stash"/>` +
        `<svg x="${X(l) - 6}" y="${Y(i) - 6}" width="12" height="12" viewBox="0 0 24 24" style="color:${color(l)}"><path d="${ICONS.stash}"/></svg>`;
    else if (c.parents.length > 1) svg += `<circle ${at} r="4" fill="${color(l)}"/>`;
    else
      svg +=
        `<use href="#${spriteId(c.author)}" x="${X(l) - 9}" y="${Y(i) - 9}" width="18" height="18"/>` +
        `<circle ${at} r="9" style="stroke:${color(l)}" class="av"/>`;
    // labelled commits get a line from their label column to the dot, under it
    if (labels(c).length) svg = `<path d="M0 ${Y(i) + 0.5}H${X(l)}" stroke="${color(l)}" class="link"/>` + svg;
  }
  // the view box keeps whole-graph coordinates, the svg clips the edges at the chunk ends
  return `<svg class="lanes" width="${laneW}" height="${(to - from) * ROW}" viewBox="0 ${from * ROW} ${laneW} ${(to - from) * ROW}">${svg}</svg>`;
}

/** Redraw the WIP row alone, if drawn: its counts change far more often than the graph. */
export function paintWipRow() {
  const row = $("rows").querySelector(".row.wip");
  if (row && shown[0]?.hash === "WIP") row.replaceWith(graphRow(shown[0], rowColors[0], laneX(graphLayout.nodes[0])));
}
function fillChunk(k: number) {
  const from = k * CHUNK, to = Math.min(shown.length, from + CHUNK);
  chunks[k].innerHTML = `<div class="lane-box">${lanesSvg(from, to)}</div>`;
  chunks[k].append(...shown.slice(from, to).map((c, i) => graphRow(c, rowColors[from + i], laneX(graphLayout.nodes[from + i]))));
}

/** Draw the chunks around the view, empty the others. */
export function drawRows() {
  const gr = $("graph"), first = Math.floor(gr.scrollTop / ROW / CHUNK) - 2, last = Math.floor((gr.scrollTop + gr.clientHeight) / ROW / CHUNK) + 2;
  chunks.forEach((el, k) => {
    const near = k >= first && k <= last;
    if (near && !el.childElementCount) fillChunk(k);
    else if (!near && el.childElementCount) el.replaceChildren();
  });
}

/** Scroll the history to the row of `hash`, drawing its chunk first. */
export function showRow(hash: string, block: ScrollLogicalPosition) {
  const i = shown.findIndex((c) => c.hash === hash);
  if (i < 0) return;
  if (!chunks[Math.floor(i / CHUNK)].childElementCount) fillChunk(Math.floor(i / CHUNK));
  document.querySelector(`.row[data-hash="${hash}"]`)?.scrollIntoView({ block });
  // its dot into view too, in the middle of the column
  const x = laneX(graphLayout.nodes[i]), w = graphW();
  if (x - LANE / 2 < gx || x + LANE / 2 > gx + w) scrollLanes(x - w / 2 - gx);
  drawRows();
}

/** One label per name: a local branch and its remotes on the same commit share it. */
function labels(c: Commit): Label[] {
  const out = new Map<string, Label>();
  const get = (name: string, tag = false) => {
    const key = `${tag}:${name}`;
    if (!out.has(key)) out.set(key, { name, tag, head: false, local: false, remotes: [] });
    return out.get(key)!;
  };
  for (const ref of c.refs) {
    const r = ref.replace(/^HEAD -> /, "");
    if (r.startsWith("tag: refs/tags/")) {
      const tag = r.slice("tag: ".length);
      if (!hiddenSet.has(tag)) get(tag.slice("refs/tags/".length), true);
    }
    else if (hiddenSet.has(r)) continue;
    else if (r.startsWith("refs/heads/")) {
      const l = get(r.slice("refs/heads/".length));
      l.local = true;
      l.head ||= r !== ref;
    } else if (r.startsWith("refs/remotes/") && !r.endsWith("/HEAD")) {
      const [remote, branch] = splitRemote(r.slice("refs/remotes/".length));
      // a remote ref of no configured remote, like the `repo` tool's m/<branch>, is no remote branch
      if (refs.remotes.includes(remote)) get(branch).remotes.push(remote);
      // one on a commit of its own, as a pull request head fetched by hand: labelled by its whole name, to be deleted
      else if (refs.strays.includes(r)) get(r.slice("refs/remotes/".length));
    }
  }
  return [...out.values()].sort((a, b) => +b.head - +a.head || +a.tag - +b.tag || +b.local - +a.local);
}

// a label of none of a tag, a local branch or a remote branch: a stray remote ref (labels)
const isStray = (l: Label) => !l.tag && !l.local && !l.remotes.length;

// in a dropped-down list a click picks nothing: the panel stays where it is
const stayInList = (e: MouseEvent) => (e.currentTarget as HTMLElement).closest(".multi") && e.stopPropagation();

/** Stray remote ref `name`'s menu, on commit `hash`: deleted only while it is still there. */
function strayMenu(name: string, hash: string): MenuItem[] {
  const ref = `refs/remotes/${name}`;
  return [
    { title: name, icon: ICONS.remote },
    ["Delete ref", () => ask(`Delete ref ${name}?\nNo fetch brings it back: no remote has that name. Its commits on no branch or tag leave the graph.`, "Delete").then((ok) => ok && gitOp("stray-delete", [ref, hash]))],
    null,
    ["Copy ref name", () => copy(ref)],
  ];
}

/** Stray remote ref `name`'s label on commit `hash`: no checkout, its menu deletes it. */
function strayChip(name: string, hash: string) {
  const title = `refs/remotes/${name}: no remote is named ${name.split("/")[0]}`;
  return h("span", { className: "ref stray", title, onclick: stayInList, oncontextmenu: (e: MouseEvent) => (e.stopPropagation(), popup(e, strayMenu(name, hash))) }, h("span", { className: "ref-name", textContent: name }));
}

function chip(l: Label, hash: string) {
  if (isStray(l)) return strayChip(l.name, hash);
  const el = h(
    "span",
    {
      className: `ref${l.head ? " is-head" : ""}${l.tag ? " tag" : ""}`,
      title: l.tag ? `${l.name} (tag)` : l.head ? l.name : `${l.name}: double-click to checkout`,
      onclick: stayInList,
      ondblclick: (e: MouseEvent) => (e.stopPropagation(), !l.tag && !l.head && checkoutBranch(labelRef(l), !l.local)),
      oncontextmenu: (e: MouseEvent) => (e.stopPropagation(), popup(e, l.tag ? tagMenu(l.name) : branchMenu(labelRef(l), !l.local))),
    },
    ...(l.head ? [ico(ICONS.check)] : []),
    h("span", { className: "ref-name", textContent: l.name }),
  );
  if (l.tag) el.append(ico(ICONS.tag));
  if (l.tag) el.append(...tagCloud(l.name));
  if (l.local) el.append(ico(ICONS.local, `${l.name} (local branch)`));
  if (l.remotes.length) el.append(ico(ICONS.remote, l.remotes.map((r) => `${r} -> ${l.name} (remote branch)`).join("\n")));
  const wt = l.local && worktreeOf(l.name);
  if (wt) el.append(ico(ICONS.worktree, `Checked out in the worktree ${wt.path}`));
  const pr = !l.tag && prOf(l.name, hash);
  // before the name: the label widens rightwards on hover, it would slide away from the pointer
  if (pr) el.querySelector(".ref-name")!.before(prChip(pr));
  return el;
}

/** A commit's labels as its row shows them: the first, then +n for the others. */
const refsIn = (ls: Label[], hash: string) =>
  h("div", { className: "refs-in" }, ...ls.map((l) => chip(l, hash)), ...(ls.length > 1 ? [h("span", { className: "more", textContent: `+${ls.length - 1}` })] : []));

// .refs-in's left and right insets in its column, and 2 px the row's subpixel layout takes from a label measured on its own
const REFS_INSET = 6 + 8 + 2;

/** The Branch / Tag column's width that shows every loaded commit's first label whole. */
export function refsFit() {
  const cells = shown.flatMap((c) => {
    const ls = labels(c);
    return ls.length ? [refsIn(ls, c.hash)] : [];
  });
  // laid out in a hidden row: the labels take the graph's styles
  const row = h("div", { className: "row refs-fit" }, ...cells);
  $("rows").append(row);
  const w = Math.max(0, ...cells.map((cell) => cell.getBoundingClientRect().width));
  row.remove();
  return Math.ceil(w) + REFS_INSET;
}

function graphRow(c: Commit, lane: string, nodeX: number) {
  const ls = labels(c), stash = stashOf(c.hash);
  const row = h(
    "div",
    {
      className: `row${c.hash === "WIP" ? (conflictCount() ? " wip conflict" : " wip") : ""}${isHead(c) ? " row-head" : ""}${selection.hashes.includes(c.hash) || selection.stash?.hash === c.hash ? " sel" : ""}${findHits.includes(c.hash) ? " match" : ""}`,
      onclick: (e: MouseEvent) => (stash ? showStash(stash) : clickRow(e, c.hash)),
      oncontextmenu: (e: MouseEvent) => (stash ? popup(e, stashMenu(stash)) : c.hash !== "WIP" && commitMenu(e, c)),
    },
    h(
      "div",
      { className: `refs${ls.length ? " has" : ""}${ls.length > 1 ? " multi" : ""}` },
      refsIn(ls, c.hash),
    ),
    c.hash === "WIP"
      ? h(
          "span",
          { className: "subject" },
          ...(!opInfo ? [c.subject, ...fileCounts(wipFiles())] : conflictCount() ? conflictLine() : [c.subject, " · ", ...opLine(), ...fileCounts(wipFiles())]),
        )
      : stash
      ? h("span", { className: "subject", title: stash.name }, c.subject)
      : h(
          "span",
          { className: "subject", title: `${c.author} · ${dateTimeText(c.time)}` },
          c.subject,
          h("span", { className: "body", textContent: c.body.replace(/\s*\n+\s*/g, " | ") }),
        ),
  );
  row.dataset.hash = c.hash;
  row.style.setProperty("--lane", lane);
  row.style.setProperty("--node-x", `${nodeX}px`);
  return row;
}

/** The WIP row selected, as a click on it does, out of any pull request shown. */
export const selectWip = () => (closePr(false), clickRow(new MouseEvent("click"), "WIP"));

/** Click selects one commit, Ctrl+click picks commits to compare, Shift+click a range. */
function clickRow(e: MouseEvent, hash: string) {
  selection.stash = null;
  const idx = (x: string) => commits.findIndex((c) => c.hash === x);
  if (hash !== "WIP" && e.shiftKey && idx(selection.anchor) >= 0) {
    const [a, b] = [idx(selection.anchor), idx(hash)].sort((x, y) => x - y);
    selection.hashes = commits.slice(a, b + 1).map((c) => c.hash);
    selection.isRange = true;
  } else if (hash !== "WIP" && mod(e)) {
    const s = selection.hashes.filter((x) => x !== "WIP");
    selection.hashes = s.includes(hash) ? s.filter((x) => x !== hash) : [...s, hash];
    if (!selection.hashes.length) selection.hashes = ["WIP"];
    selection.anchor = hash;
    selection.isRange = false;
  } else {
    selection.held = hash === "WIP";
    selection.hashes = [hash];
    selection.anchor = hash;
    selection.isRange = false;
  }
  paintSelection();
  renderPanel();
}

export function paintSelection() {
  document.querySelectorAll<HTMLElement>(".row").forEach((r) => r.classList.toggle("sel", selection.hashes.includes(r.dataset.hash!) || selection.stash?.hash === r.dataset.hash));
}

/** The ref a label stands for: its local branch, else its first remote's. */
const labelRef = (l: Label) => (l.local ? l.name : `${l.remotes[0]}/${l.name}`);

/** Whether to go on with `local`: a worktree whose folder is gone holds it, and git refuses it, until pruned; asked to prune first. */
async function pruneHolder(local: string, verb: string) {
  const stale = refs.worktrees.find((w) => w.branch === local && w.prunable);
  if (!stale) return true;
  const q = `${local} is held by the worktree ${basename(stale.path)}, whose folder is gone.\nEvery worktree whose folder is gone is pruned first.`;
  return (await ask(q, `Prune and ${verb}`)) && gitOp("worktree-prune");
}

/** The local branch remote branch `name` checks out as: the one of its name when it follows `name`, else the only one that does, as a repo tool's `default` follows origin/main, else the one of its name. */
function localOf(name: string) {
  const same = splitRemote(name)[1];
  if (findRef(`refs/heads/${same}`)?.upstream === name) return same;
  // several following it are topic branches started from it: none of them is its local one
  const following = refs.refs.filter((r) => r.name.startsWith("refs/heads/") && r.upstream === name);
  return following.length === 1 ? following[0].name.slice("refs/heads/".length) : same;
}

/** Check out `name`; a remote branch whose local one is elsewhere catches it up when only behind, else asks: reset the local one to it, or take it as it is. */
async function checkoutBranch(name: string, remote: boolean) {
  const local = remote ? localOf(name) : name;
  // git refuses a branch another worktree has (but 2.43's checkout -B takes it, leaving its files behind): open that worktree instead
  const wt = worktreeOf(local);
  if (wt) return openHolder(wt, local);
  if (!(await pruneHolder(local, "checkout"))) return;
  const mine = findRef(`refs/heads/${local}`), theirs = findRef(`refs/remotes/${name}`);
  if (!remote || !mine || !theirs || mine.hash === theirs.hash) return gitOp("checkout", local);
  // only behind its upstream: catching up drops nothing, no question
  if (mine.upstream === name && mine.track.startsWith("[behind")) return gitOp("checkout-reset", [local, `refs/remotes/${name}`]);
  // "[ahead 1, behind 2]" against its upstream
  const track = mine.upstream === name && mine.track ? ` (${mine.track.slice(1, -1)})` : "";
  const drops = /ahead/.test(track) ? `, its commits that are not on ${name} leave the branch` : "";
  dialog(
    `Local ${local} is not at ${name}${track}. Reset it to ${name}${drops}?`,
    [],
    `Reset ${local} to ${name}`,
    () => gitOp("checkout-reset", [local, `refs/remotes/${name}`]),
    [[`Checkout ${local}`, () => gitOp("checkout", local)]],
  );
}

/** Open worktree `wt`, which has `branch`; its toast offers to check `branch` out in the folder left instead, the two trading branches. */
async function openHolder(wt: Worktree, branch: string) {
  const from = repo, mine = status?.branch;
  await openWorktree(wt.path);
  if (repo !== wt.path) return;
  const t = toast(`Switched to worktree ${basename(wt.path)}`, `${branch} is checked out there.`, "info");
  // detached, the folder left has no branch to trade
  if (!mine) return;
  const swap = async () => {
    // another tab since: it is not the one to step back from
    if (repo !== wt.path) return say(`Go back to ${basename(wt.path)} to check ${branch} out in ${basename(from)}`, true);
    t.dismiss();
    // the tab as it was, when this one replaced it
    const t0 = tabs[active];
    await (t0.parent === from && t0.back?.repo === from ? stepBack() : openWorktree(from));
    if (repo === from) gitOp("worktree-swap", [wt.path, branch]);
  };
  t.el.querySelector(".t-body")!.append(h("div", { className: "t-actions" }, h("button", { textContent: `Check it out in ${basename(from)} instead`, onclick: swap })));
}

/** Checkout, merge and rebase for branch `name` (a remote one as "remote/branch"); none for the checked out one. */
function refMenu(name: string, remote: boolean): MenuItem[] {
  // the full name: a bare one may resolve to a tag or the stash list of the same name
  const branch = status?.branch || "HEAD", ref = remote ? `refs/remotes/${name}` : `refs/heads/${name}`, sha = findRef(ref)?.hash ?? "";
  if (!remote && name === status?.branch) return [];
  // already in HEAD: nothing to merge, nothing to replay
  const merged = inHistory(sha, headHash());
  // HEAD in its history, a rebase onto it replays nothing: a fast-forward says what happens; neither it nor a merge during an operation, git would move its HEAD
  const busy = !!status?.state, interactive: MenuItem = [`Interactive rebase ${branch} onto this branch`, () => openRebase(sha, ontoRange(sha), name)];
  let move: MenuItem[] = [interactive];
  // a working set takes branches in through its own menu items, and is no branch to move
  if (onWorkingSet()) move = [];
  else if (!merged && !busy && inHistory(headHash(), sha)) move = [[`Fast-forward ${branch} to ${name}`, () => gitOp("merge-ff", ref)]];
  else if (!merged)
    move = [
      ...(busy ? [] : ([[`Merge into ${branch}`, () => gitOp("merge", ref)]] as MenuItem[])),
      [`Rebase ${branch} onto this branch`, () => gitOp("rebase", ref)],
      interactive,
    ];
  // a branch another worktree has: checkout opens that worktree, or the two trade branches
  const local = remote ? localOf(name) : name, holder = worktreeOf(local), from = status?.branch;
  // a remote branch followed by a local one of another name says which
  const label = remote && local !== splitRemote(name)[1] ? `Checkout as ${local}` : "Checkout";
  const checkout: MenuItem = holder
    ? [`${label} ({icon})`, () => checkoutBranch(name, remote), `Opens the worktree ${basename(holder.path)}, where it is checked out`, ICONS.worktree]
    : [label, () => checkoutBranch(name, remote)];
  return [
    checkout,
    ...(holder && !remote && from
      ? ([[`Checkout, swap with {icon}${basename(holder.path)}`, () => gitOp("worktree-swap", [holder.path, name]), `${basename(holder.path)} gets ${from}; each folder keeps its uncommitted changes`, ICONS.worktree]] as MenuItem[])
      : []),
    ...move,
  ];
}

function commitMenu(e: MouseEvent, c: Commit) {
  const branch = status?.branch || "HEAD", ls = labels(c).filter((l) => !l.tag);
  const remote = ls[0] && !ls[0].local ? ls[0].remotes[0] : linkRemote();
  // HEAD's own history is reset to, not rebased onto or picked
  const mine = inHistory(c.hash, commits.find(isHead)?.hash ?? "");
  // a reset undoes the branch's own commits or catches up with its remote one, nothing else
  const up = findRef(`refs/heads/${status?.branch}`)?.upstream, upHash = up ? (findRef(`refs/remotes/${up}`)?.hash ?? "") : "";
  const resettable = mine || (!!upHash && inHistory(c.hash, upHash)), range = mine && !isHead(c) ? rebaseRange(c) : null;
  // a rebase of the working set would line its branches' commits up in one
  const set = onWorkingSet();
  // HEAD in its history, a rebase onto it replays nothing: a fast-forward says what happens; none during an operation, git would move its HEAD
  let move: MenuItem[] = [];
  if (!set && !mine && !status?.state && inHistory(commits.find(isHead)?.hash ?? "", c.hash)) move = [[`Fast-forward ${branch} to this commit`, () => gitOp("merge-ff", c.hash)]];
  else if (!set && !mine)
    move = [
      [`Rebase ${branch} onto this commit`, () => gitOp("rebase", c.hash)],
      [`Interactive rebase ${branch} onto this commit`, () => openRebase(c.hash, ontoRange(c.hash), short(c.hash))],
    ];
  const [newBranch, newTag] = createActions(c.hash);
  popup(e, [
    { title: `${short(c.hash)} ${c.subject}`, icon: ICONS.commit },
    ["Checkout (detached)", () => gitOp("checkout", c.hash)],
    ...move,
    ...(mine ? [] : ([["Cherry-pick", () => gitOp("cherry-pick", c.hash)]] as MenuItem[])),
    ...(mine && c.subject !== WORKING_SET && status?.staged.length && !status.state ? ([["Amend with the staged changes", () => gitOp("amend-into", c.hash), "The commits after it are made again with them too; the files stay as they are"]] as MenuItem[]) : []),
    // in a working set, where rebases and resets would undo its merge
    ...(set && mine && c.subject !== WORKING_SET && c.parents.length === 1 && !status?.state ? ([["Uncommit", () => gitOp("uncommit", c.hash), "Its changes come back staged; the commits after it are made again without them"]] as MenuItem[]) : []),
    ...(resettable ? ([[`Reset ${branch} to this commit`, resetItems(c.hash)]] as MenuItem[]) : []),
    ...(mine && !isHead(c) && !set ? ([[range ? `Interactive rebase of the ${range.length} commits above` : "Interactive rebase from here", () => openRebase(c.hash, range)]] as MenuItem[]) : []),
    null,
    ["Create branch here", newBranch],
    ["Create worktree from this commit", () => createWorktree("", c.hash)],
    ["Revert commit", () => gitOp("revert", c.hash)],
    ["Create tag here", newTag],
    null,
    ["Copy commit SHA", () => copy(c.hash)],
    ...(remote ? ([[`Copy link to commit on ${remote}`, async () => copy(`${await webUrl(remote)}/commit/${c.hash}`)]] as MenuItem[]) : []),
  ]);
}

/** Move `rows`, checked out `branch`'s commits above `base`, newest first, to a new branch then checked out and pushed to its remote; `branch` goes back to `base`, the files stay. */
function moveAndPush(branch: string, base: string, rows: Commit[]) {
  // the banner outlives a checkout or a commit: its commits are the refused push's
  if (status?.branch !== branch || headHash() !== rows[0].hash) return say(`${branch} changed since its push was refused: push it again`, true);
  const up = findRef(`refs/heads/${branch}`)?.upstream ?? "";
  const remote = refs.remotes.find((r) => up.startsWith(`${r}/`)) ?? "origin";
  // by name when its upstream is there
  const back = up && findRef(`refs/remotes/${up}`)?.hash === base ? up : short(base);
  const n = plural(rows.length, "commit");
  // the oldest one's subject: "fix(station): reject unknown ones" -> fix-station-reject-unknown-ones
  const named = rows[rows.length - 1].subject.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
  dialog(`Move ${n} to a new branch\n${branch} goes back to ${back}; your files stay as they are.`, [["New branch name", named]], "Move and push", async ([name]) => {
    if (!name) return;
    // one toast for both, the push's: the server's pull request link comes with it
    const moved = await gitOp("branch-move", [name, base], false, "");
    const pushed = moved && (await gitOp("push-upstream", [remote, name], true, `Moved ${n} to ${name}; ${branch} is back at ${back}; pushed ${name} to ${remote}`));
    // the push's error alone would hide the move
    if (moved && !pushed) say(`Moved ${n} to ${name}; ${branch} is back at ${back}; ${name} is not pushed yet`, true);
  });
}

/** A push of `branch` refused as protected: a banner offers to move its unpushed commits to a new branch and push that one; the server's own `reason` in its tooltip. */
export function offerMove(branch: string, reason: string) {
  const up = findRef(`refs/heads/${branch}`)?.upstream ?? "", base = findRef(`refs/remotes/${up}`)?.hash ?? "";
  const remote = refs.remotes.find((r) => up.startsWith(`${r}/`)) ?? "its remote";
  const rows = base ? ontoRange(base) : null;
  const refused = `Push rejected: ${branch} is protected on ${remote}.`;
  // a merge among them, or past the loaded commits
  // a rule moving cannot get past (status checks, signatures) is in the server's words: kept to hover, too long for the banner's line
  const title = reason.trim();
  if (!rows?.length) return showBanner(h("span", { title, textContent: `${refused} Move its commits to a new branch and push that one.` }));
  showBanner(
    h("span", { title, textContent: `${refused} Move your ${plural(rows.length, "commit")} to a new branch and push that one?` }),
    h("button", { className: "primary", textContent: "Move and push", onclick: () => (hideBanner(), moveAndPush(branch, base, rows)) }),
  );
}

/** Whether `hash` is commit `from` or one of its loaded ancestors. */
export function inHistory(hash: string, from: string) {
  const byHash = new Map(commits.map((c) => [c.hash, c]));
  const todo = [from], seen = new Set<string>();
  while (todo.length) {
    const at = todo.pop()!;
    if (at === hash) return true;
    if (!at || seen.has(at)) continue;
    seen.add(at);
    todo.push(...(byHash.get(at)?.parents ?? []));
  }
  return false;
}

/** Pull for branch `name`, not checked out, `up` its upstream, `track` how they compare: git only fast-forwards it, fetched first. */
function pullItem(name: string, up: string, track: string): MenuItem {
  const holder = worktreeOf(name);
  if (!up) return ["Pull", null, `${name} has no upstream to pull from`];
  if (holder) return ["Pull", null, `${name} is checked out in the worktree ${basename(holder.path)}: pull it there`];
  if (track === "[gone]") return ["Pull", null, `${up} is gone from its remote`];
  if (track.includes("ahead")) return ["Pull", null, `${name} has commits ${up} has not: check it out to pull`];
  return ["Pull", () => gitOp("pull-branch", name), `Fast-forwards ${name} to ${up}, fetched first`];
}

/** Branch `name` (a remote one as "remote/branch"): the same menu in the sidebar and on graph labels. */
function branchMenu(name: string, remote: boolean): MenuItem[] {
  const ref = findRef(remote ? `refs/remotes/${name}` : `refs/heads/${name}`);
  const sha = ref?.hash ?? "", current = !remote && name === status?.branch;
  // where the branch lives on a remote: itself, or a remote branch of the same name on the same commit, its upstream's remote first, as their shared label shows
  const up = ref?.upstream ?? "", upRemote = refs.remotes.find((r) => up.startsWith(`${r}/`)) ?? "";
  const sameOn = remote ? "" : ([upRemote, ...refs.remotes].find((r) => r && findRef(`refs/remotes/${r}/${name}`)?.hash === sha) ?? "");
  const [rem, remBranch] = remote ? splitRemote(name) : [sameOn, name];
  // a remote branch checks out as the local one following it, else the one of its name
  const local = remote ? localOf(name) : name, [newBranch, newTag] = createActions(sha);
  // Pull and Push: the checked out branch's as on the toolbar; another local one's by name, its pull a fast-forward only
  let sync: MenuItem[] = [];
  if (current) sync = [["Pull", pull], ["Push", push], ["Push to…", () => pushTo(name)], null];
  else if (!remote) sync = [pullItem(name, up, ref?.track ?? ""), ["Push", () => pushBranch(name)], ["Push to…", () => pushTo(name)], null];
  const copyName = () => copy(remote ? remBranch : name);
  return [
    { title: name, icon: ICONS.branch },
    ...refMenu(name, remote),
    ...(remote ? [] : workingSetItems(name, sha)),
    null,
    ...sync,
    // the commit's own actions (reset, revert) are on its row
    [
      "Create",
      [
        ["Branch here", newBranch],
        // git checks a branch out in one worktree only: a busy one starts a new branch from its tip
        ["Worktree from this branch", () => (local === status?.branch || worktreeOf(local) ? createWorktree("", sha, local) : createWorktree(local))],
        ["Tag here", newTag],
      ],
    ],
    null,
    ...(remote ? [] : ([["Edit", [["Rename", () => askName("New branch name", name, (n) => gitOp("branch-rename", [name, n]))], ...upstreamItems(name, up)]]] as MenuItem[])),
    // is_merged tests against the upstream, wherever it is
    ...(remote
      ? []
      : ([current ? ["Delete local", null, "Can't delete the checked out branch: check out another one first"] : ["Delete local", () => deleteBranch(name, findRef(`refs/remotes/${up}`) ? up : "")]] as MenuItem[])),
    // a local branch's upstream too, one menu for both: git deletes it even with the local one checked out
    ...(rem
      ? ([[`Delete on ${rem}`, () => ask(`Delete branch ${remBranch} on ${rem}? This pushes the deletion.`, "Delete").then((ok) => ok && gitOp("push-delete", [rem, `refs/heads/${remBranch}:${sha}`]))]] as MenuItem[])
      : []),
    ...(current || !ref ? [] : [hideItem(ref.name)]),
    null,
    ...prItems(name, remote, sha),
    null,
    // one copy item stays in the menu itself
    rem ? ["Copy", [["Branch name", copyName], [`Link to branch on ${rem}`, async () => copy(`${await webUrl(rem)}/tree/${remBranch}`)]]] : ["Copy branch name", copyName],
  ];
}

/** Set upstream and, with one set, Unset upstream: where local branch `name` pulls from, its ↑↓ counted against it; `up` the one now. */
function upstreamItems(name: string, up: string): MenuItem[] {
  const set: MenuItem = ["Set upstream…", () => pickUpstream(name), up ? `Pulls from ${up}; its ↑↓ count against it` : "Pulls from nowhere"];
  return up ? [set, ["Unset upstream", () => gitOp("branch-unset-upstream", name), `Pulls from ${up} no more`]] : [set];
}

/** A picker of the remote branches where the Edit submenu was, those named as local branch `name` first: the one picked becomes its upstream. */
function pickUpstream(name: string) {
  const at = $("submenu").getBoundingClientRect(), mine = (full: string) => splitRemote(full)[1] === name;
  const names = refs.refs.filter((r) => r.name.startsWith("refs/remotes/") && !r.name.endsWith("/HEAD")).map((r) => r.name.slice("refs/remotes/".length));
  names.sort((a, b) => Number(mine(b)) - Number(mine(a)));
  // after the click, which closes the menus: the picker takes the submenu's place
  setTimeout(() => pickName({ title: `Upstream of ${name}`, icon: ICONS.remote }, names, at.left, at.top, (to) => gitOp("branch-upstream", [name, to])));
}

/** Local branch `name`, at `sha`, in or out of the working set: started with the checked out branch when there is none. */
function workingSetItems(name: string, sha: string): MenuItem[] {
  const head = commits.find(isHead), branch = status?.branch || "HEAD";
  if (name === status?.branch || status?.state || !head) return [];
  if (!onWorkingSet()) {
    if (inHistory(sha, head.hash)) return [];
    return [["Work on both at once", () => gitOp("working-set-start", name), `Merges ${name} and ${branch} in a working set commit on krill/working-set; each commit then goes to the branch you pick`]];
  }
  if (head.parents.includes(sha)) return [["Remove from the working set", () => gitOp("working-set-remove", name), "Its changes leave the files; the branch stays as it is"]];
  return inHistory(sha, head.hash) ? [] : [["Add to the working set", () => gitOp("working-set-add", name)]];
}

/** `git branch -d`, or `-D` after saying what is lost when the branch is merged nowhere. */
async function deleteBranch(name: string, upstream: string) {
  // the main folder's stays: it cannot be removed
  const wt = worktreeOf(name);
  if (wt && wt !== refs.worktrees[0]) return removeWorktree(wt, true);
  // a worktree whose folder is gone holds it: pruned first, in the same question, one toast
  const stale = refs.worktrees.find((w) => w.branch === name && w.prunable);
  const prune = stale ? `\nIts worktree ${basename(stale.path)}, whose folder is gone, is pruned first, with any other gone one.` : "";
  const go = async (op: string) => (!stale || (await gitOp("worktree-prune", "", true, ""))) && gitOp(op, name);
  const merged = await run<boolean>("is_merged", { branch: name }).catch(() => false);
  if (merged) return (await ask(`Delete branch ${name}?${prune}`, "Delete")) && go("branch-delete");
  // a squash-merged pull request leaves its branch unmerged here
  const into = upstream || status?.branch || "HEAD";
  if (await ask(`${name} is not merged into ${into}. Delete it with its unmerged commits?${prune}`, "Force delete")) go("branch-force-delete");
}

/** Drag `files` of WIP list `list` onto a commit of HEAD's history: dropped there, their changes amend it, staged first when unstaged. Under 5 px it stays a click. */
export function dragToCommit(e: PointerEvent, list: "staged" | "unstaged", files: Change[]) {
  if (e.button !== 0 || status?.state) return;
  const head = headHash(), x0 = e.clientX, y0 = e.clientY;
  const name = files.length > 1 ? plural(files.length, "file") : basename(files[0].path);
  let ghost: HTMLElement | null = null, over: HTMLElement | null = null;
  // a commit of HEAD's own, not a stash's, the WIP row or a working set commit, which is on no branch
  const rowAt = (m: PointerEvent) => {
    const row = document.elementFromPoint(m.clientX, m.clientY)?.closest<HTMLElement>("#graph .row");
    const c = commits.find((x) => x.hash === row?.dataset.hash);
    return row && c && c.subject !== WORKING_SET && !refs.stashes.some((x) => x.hash === c.hash) && inHistory(c.hash, head) ? row : null;
  };
  const follow = (m: PointerEvent) => {
    // released outside the window: no pointerup came
    if (!m.buttons) return drop(m);
    if (!ghost && Math.hypot(m.clientX - x0, m.clientY - y0) < 5) return;
    ghost ??= document.body.appendChild(h("div", { className: "drag-ghost" }));
    Object.assign(ghost.style, { left: `${m.clientX + 12}px`, top: `${m.clientY + 8}px` });
    const row = rowAt(m);
    if (row !== over) {
      over?.classList.remove("drop-on");
      row?.classList.add("drop-on");
      over = row;
    }
    const subject = commits.find((c) => c.hash === over?.dataset.hash)?.subject;
    ghost.textContent = subject ? `Amend "${subject}" with ${name}` : name;
  };
  const drop = async (m: PointerEvent) => {
    removeEventListener("pointermove", follow);
    removeEventListener("pointerup", drop);
    over?.classList.remove("drop-on");
    const hash = ghost && rowAt(m)?.dataset.hash;
    ghost?.remove();
    if (!hash) return;
    // a rename's old path too: its deletion goes with it
    const paths = files.flatMap((f) => (f.old ? [f.old, f.path] : [f.path])).join("\0");
    // an unstaged file is staged by the amend itself: refused, its staging stays as it was
    gitOp(list === "unstaged" ? "amend-files-into" : "amend-into", [hash, paths]);
  };
  addEventListener("pointermove", follow);
  addEventListener("pointerup", drop);
}

// the commits on a working set commit already offered back, by the newest one's hash: once each
const onTopSeen = new Set<string>();

/** Commits on the working set commit, as a terminal's git commit makes there: on no branch of the working set. A toast, once, offers them back as staged changes, their subjects in the commit box. */
export function offerUncommit() {
  const byHash = new Map(commits.map((c) => [c.hash, c]));
  const top: Commit[] = [];
  let c = commits.find(isHead);
  for (; c && c.subject !== WORKING_SET; c = byHash.get(c.parents[0] ?? "")) top.push(c);
  if (!c || !top.length || onTopSeen.has(top[0].hash)) return;
  onTopSeen.add(top[0].hash);
  const set = c.hash, n = plural(top.length, "commit");
  const t = toast(`${n} on the working set commit`, "On krill/working-set only: no branch of the working set has them.", "info", true);
  const back = async () => {
    t.dismiss();
    // the toast outlives a checkout: the reset is for the working set's branch only, the commit still under HEAD
    if (status?.branch !== SET_BRANCH || !inHistory(set, headHash())) return say("The working set is no longer checked out: nothing was changed", true);
    if (await gitOp("reset-soft", set)) setMsg(top.map((x) => x.subject).reverse().join("\n"));
  };
  t.el.querySelector(".t-body")!.append(h("div", { className: "t-actions" }, h("button", { textContent: "Back to staged changes", onclick: back })));
}

// per repository and branch: gone branches weighed this run, so a refresh does not offer them again
const goneSeen = new Set<string>();

/** A toast offering to delete the local branches deleted on their remote and merged there; Keep, or closing it, remembers them. */
export async function offerGone() {
  // called as status and refs land, before the commits: HEAD from those
  const r = repo, keptKey = `gone-kept:${refs.worktrees[0]?.path ?? r}`, head = findRef(`refs/heads/${status?.branch}`)?.hash ?? headHash();
  // not merged yet: asked again once HEAD moves, as a pull bringing the merge in
  const asked = (branch: string) => `${r}\0${branch}\0${head}`;
  // "<branch> <tip>": a new branch of a kept one's name is asked again; plain names stored before 0.5.0
  const kept: string[] = JSON.parse(store(keptKey) ?? "[]"), keptId = (x: { branch: string; hash: string }) => `${x.branch} ${x.hash}`;
  // the checked out branch and a worktree's go from their own menu
  const gone = refs.refs
    .filter((x) => x.name.startsWith("refs/heads/") && x.track === "[gone]")
    .map((x) => ({ branch: x.name.slice("refs/heads/".length), hash: x.hash, upstream: x.upstream }))
    .filter((x) => x.branch !== status?.branch && !worktreeOf(x.branch) && !kept.includes(keptId(x)) && !kept.includes(x.branch) && !goneSeen.has(`${r}\0${x.branch}`) && !goneSeen.has(asked(x.branch)));
  if (!gone.length) return;
  gone.forEach((x) => goneSeen.add(asked(x.branch)));
  // a squash or rebase merge leaves the branch unmerged by ancestry: its merged pull request's head is its tip
  const heads = await mergedHeads();
  // another tab meanwhile: its branches are asked on its return
  if (repo !== r) return void gone.forEach((x) => goneSeen.delete(asked(x.branch)));
  const isMerged = async (x: (typeof gone)[number]) => {
    if (heads.has(x.hash)) return true;
    return run<boolean>("is_merged", { branch: x.branch }).catch(() => false);
  };
  const verdicts = await Promise.all(gone.map(isMerged));
  const merged = gone.filter((_, i) => verdicts[i]);
  if (repo !== r || !merged.length) return;
  merged.forEach((x) => goneSeen.add(`${r}\0${x.branch}`));
  const names = merged.map((x) => x.branch);
  const remotes = new Set(merged.map((x) => refs.remotes.find((rm) => x.upstream.startsWith(`${rm}/`)) ?? ""));
  // a local branch as upstream has no remote to name
  const where = remotes.size !== 1 ? "on their remotes" : [...remotes][0] ? `on ${[...remotes][0]}` : "upstream";
  const title = names.length === 1 ? `${names[0]} was deleted ${where}` : `${names.length} branches were deleted ${where}`;
  const body = names.length === 1 ? "It is merged: delete the local branch too?" : `They are merged: delete the local ones too?\n${names.join("\n")}`;
  const t = toast(title, body, "info", true);
  // the kept ones whose branch is gone are forgotten
  const keep = () => store(keptKey, JSON.stringify([...(JSON.parse(store(keptKey) ?? "[]") as string[]).filter((id) => findRef(`refs/heads/${id.split(" ")[0]}`)), ...merged.map(keptId)]));
  const remove = () => {
    // the toast stays up across tabs: its branches are its repository's
    if (repo !== r) return say(`These branches are in ${basename(r)}: delete them from its tab`, true);
    t.dismiss();
    // committed to since the verdict: not merged any more
    const moved = merged.filter((x) => findRef(`refs/heads/${x.branch}`)?.hash !== x.hash).map((x) => x.branch);
    const doomed = names.filter((n) => !moved.includes(n));
    if (moved.length) say(`Kept ${moved.join(", ")}: changed since`, true);
    if (doomed.length) gitOp("branches-delete", doomed.join("\0"));
  };
  t.el.querySelector(".x")!.addEventListener("click", keep);
  t.el.querySelector(".t-body")!.append(
    h("div", { className: "t-actions" }, h("button", { className: "primary", textContent: "Delete", onclick: remove }), h("button", { textContent: "Keep", onclick: () => (keep(), t.dismiss()) })),
  );
}

function tagMenu(name: string): MenuItem[] {
  // an unanswered remote offers both push and delete
  const known = remoteTags.get(repo) ?? {}, has = (r: string) => known[r]?.includes(name) ?? true, lacks = (r: string) => !known[r]?.includes(name);
  const on = refs.remotes.filter((r) => known[r]?.includes(name)), link = [linkRemote(), ...on].find((r) => on.includes(r));
  return [
    { title: name, icon: ICONS.tag },
    ["Checkout (detached)", () => gitOp("checkout", `refs/tags/${name}`)],
    null,
    ...refs.remotes.filter(lacks).map((r): MenuItem => [`Push to ${r}`, () => gitOp("tag-push", [r, name])]),
    ["Rename", () => askName(on.length ? `New tag name, on ${on.join(", ")} too` : "New tag name", name, (n) => n !== name && gitOp("tag-rename", [name, JSON.stringify([n, ...on])]))],
    // no question: the commit stays, and a pushed tag comes back with a fetch
    ["Delete local", () => gitOp("tag-delete", name)],
    ...refs.remotes.filter(has).map(
      (r): MenuItem => [
        `Delete on ${r}`,
        () => ask(`Delete tag ${name} on ${r}? This pushes the deletion.`, "Delete").then((ok) => ok && gitOp("push-delete", [r, `refs/tags/${name}`])),
      ],
    ),
    hideItem(`refs/tags/${name}`),
    null,
    ["Copy tag name", () => copy(name)],
    ...(link ? ([[`Copy link to tag on ${link}`, async () => copy(`${await webUrl(link)}/tree/${name}`)]] as MenuItem[]) : []),
  ];
}

/** Soft, mixed and hard resets of the checked out branch to `sha`. */
function resetItems(sha: string): MenuItem[] {
  const b = status?.branch || "HEAD";
  return [
    ["Soft: keep the changes staged", () => gitOp("reset-soft", sha)],
    ["Mixed: keep the changes unstaged", () => gitOp("reset-mixed", sha)],
    ["Hard: discard every change", () => ask(`Reset ${b} to ${short(sha)} and discard every uncommitted change?`, "Reset").then((ok) => ok && gitOp("reset-hard", sha))],
  ];
}

// a new branch and a new tag at `sha`, each named in the menu
const createActions = (sha: string) => [
  () => askName("New branch name", "", (n) => gitOp("branch-create", [n, sha])),
  () => askName("Tag name", "", (n) => gitOp("tag-create", [n, sha])),
];

/** Mark the commits matching the search box; non-matching rows dim. */
function markHits() {
  const q = input("find-q").value.trim().toLowerCase();
  findHits = q
    ? commits.filter((c) => c.hash.startsWith(q) || `${c.subject}\n${c.body}\n${c.author}\n${c.refs.join(" ")}`.toLowerCase().includes(q)).map((c) => c.hash)
    : [];
  const set = new Set(findHits);
  $("rows").classList.toggle("finding", !!q);
  document.querySelectorAll<HTMLElement>("#rows .row").forEach((r) => r.classList.toggle("match", set.has(r.dataset.hash!)));
  $("find-n").textContent = q ? `${findHits.length ? findAt + 1 : 0}/${findHits.length}` : "";
}

export function findStep(step: number) {
  if (!findHits.length) return;
  findAt = (findAt + step + findHits.length) % findHits.length;
  $("find-n").textContent = `${findAt + 1}/${findHits.length}`;
  jumpTo(findHits[findAt]);
}

let findIdle = 0;
/** Search as typed, once the typing pauses: a jump runs git. */
export function findTyped() {
  clearTimeout(findIdle);
  findIdle = setTimeout(() => {
    findAt = -1;
    markHits();
    findStep(1);
  }, 150);
}

export function openFind() {
  $("find").hidden = false;
  input("find-q").select();
  input("find-q").focus();
}

export function closeFind() {
  $("find").hidden = true;
  $("rows").classList.remove("finding");
}
