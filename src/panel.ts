// The right panel: work in progress or a commit's details, the file lists, the commit box.
import { Blob, Change, Commit, commits, fakeCommit, gitOp, headHash, isHead, lfsChip, menuUnder, onWorkingSet, opInfo, WORKING_SET, refresh, refs, repo, run, runFixed, selection, status, setBranches } from "./repo";
import { $, ICONS, MenuItem, SANTA_HAT, ask, askName, avatar, basename, copy, dateTimeText, h, ico, input, isDecember, lineCounts, mod, onCtrlEnter, label, plural, popup, say, shaLink, short, store, svg, warnOnce } from "./ui";
import { DiffSource, cancelOpen, closeDiff, confirmDiscard, diffFile, hist, merging, openDiff, openHistory, openInEditor } from "./diff";
import { discardSubmodule, dragToCommit, inHistory, linkRemote, openSubmodule, webUrl } from "./graph";
import { planOpen, rebaseRange } from "./rebase";

type Dir = { dirs: Map<string, Dir>; files: Change[] };
export const SORTS: Record<string, string> = { "": "A–Z", desc: "Z–A", status: "Status" };
let panelSeq = 0;
let rewording = "";
// the filter box's comma-separated parts: a path any of them matches is listed
let fileQuery: RegExp[] = [];
// tree folders start shut; Expand all flips the default, a click flips one folder
let foldersOpen = false;
const foldersFlipped = new Set<string>();
// each file list's files in display order, folded ones included, how to unfold one, and to open one past the rows drawn
export const fileLists = new Map<HTMLElement, { order: Change[]; reveal: (path: string) => void; open: (f: Change) => void }>();
type WipList = "unstaged" | "staged";
// files picked with Ctrl or Shift in one WIP list; anchor: where a Shift+click run starts
let picked = { repo: "", list: "unstaged" as WipList, paths: new Set<string>(), anchor: "" };

export const joinMsg = (summary: string, desc: string) => (desc.trim() ? `${summary.trim()}\n\n${desc.trim()}` : summary.trim());

export function splitMsg(msg: string) {
  const nl = msg.indexOf("\n");
  return nl < 0 ? [msg, ""] : [msg.slice(0, nl), msg.slice(nl).trim()];
}

export const getMsg = () => joinMsg(input("summary").value, input("desc").value);

export function setMsg(msg: string) {
  [input("summary").value, input("desc").value] = splitMsg(msg);
  renderCommitBtn();
}

/** Characters left before the 72 column summary limit. */
export function countLeft(summary: HTMLInputElement, out: HTMLElement) {
  const left = 72 - summary.value.length;
  out.textContent = String(left);
  out.classList.toggle("over", left < 0);
}

/** Files in the panels: stage/discard for WIP, restore for a commit, and opening them. */
function fileMenu(f: Change, kind: DiffSource, c?: Commit): MenuItem[] {
  const neutral = (e: unknown) => say(String(e));
  return [
    { title: basename(f.path), icon: ICONS.file },
    ...(kind === "unstaged" && isConflict(f)
      ? ([
          [`Take current (${opInfo?.current ?? "HEAD"})`, () => gitOp("take-current", f.path)],
          [`Take incoming (${opInfo?.incoming ?? "theirs"})`, () => gitOp("take-incoming", f.path)],
          ["Mark resolved", () => gitOp("stage", f.path)],
        ] as MenuItem[])
      // an unchanged file, listed by All files: nothing to stage or discard
      : kind === "unstaged" && f.code
      ? ([
          ["Stage", () => gitOp("stage", f.path)],
          ["Discard changes", () => (isSubmodule(f.path) ? discardSubmodule(f.path) : confirmDiscard([f]))],
          stashItem([f], "Stash file"),
        ] as MenuItem[])
      : []),
    ...(kind === "staged"
      ? ([
          ["Unstage", () => gitOp("unstage", f.path)],
          stashItem([f], "Stash file"),
        ] as MenuItem[])
      : []),
    null,
    ...((f.sub ?? isSubmodule(f.path)) ? ([["Open submodule", () => openSubmodule(f.path)]] as MenuItem[]) : []),
    ["File history", () => openHistory(f.path, c)],
    ["Open in editor", () => openInEditor(f.path, 1).catch((e) => say(String(e), true))],
    ["Open in default program", () => run("open_default", { path: f.path, folder: false }).catch(neutral)],
    ["Show in folder", () => run("open_default", { path: f.path, folder: true }).catch(neutral)],
    null,
    ...(kind === "commit" ? [] : lfsItems(f)),
    // a tracked file stays tracked whatever .gitignore says
    ...(kind === "commit" || !f.code ? [] : ignoreItems(f)),
    null,
    ...(c
      ? ([
          [
            `Restore file from ${short(c.hash)}`,
            () => ask(`Overwrite ${f.path} in the working tree with its version at ${short(c.hash)}?`, "Overwrite").then((ok) => ok && gitOp("restore-file", [c.hash, f.path])),
          ],
        ] as MenuItem[])
      : // only for work in progress: from a commit's list it would delete today's file, not that commit's
        ([
          [
            "Delete file",
            () => ask(`Delete ${f.path} from the working tree?`, "Delete").then((ok) => (ok ? run("delete_file", { path: f.path }).then(refresh, (e) => say(String(e), true)) : undefined)),
          ],
        ] as MenuItem[])),
    null,
    ["Copy file path", () => copy(`${repo}/${f.path}`)],
    ["Copy relative path", () => copy(f.path)],
  ];
}

/** Track a work file with git-lfs: itself, its extension or its folder; or untrack the pattern that stores it. */
function lfsItems(f: Change): MenuItem[] {
  if (refs.lfsProblem === "missing" || f.code === "D" || isConflict(f) || f.path === ".gitattributes" || isSubmodule(f.path)) return [];
  if (f.lfs) return [["Untrack from LFS", () => untrackLfs(f.path)]];
  const { ext, dir } = extDir(f.path);
  return [
    [
      "Track with LFS",
      [
        ["This file", () => gitOp("lfs-track", [f.path, "file"])],
        ...(ext ? [[`All .${ext} files`, () => gitOp("lfs-track", `*.${ext}`)] as MenuItem] : []),
        ...(dir ? [[`All files in ${dir}`, () => gitOp("lfs-track", `${dir}/**`)] as MenuItem] : []),
      ],
    ],
  ];
}

/** Untrack asks first: the pattern may store many more files than this one. */
async function untrackLfs(path: string) {
  const patterns = await run<string[]>("lfs_patterns", { path }).catch((e) => void say(String(e), true));
  if (!patterns) return;
  if (!patterns.length) return say(`No LFS pattern in the top-level .gitattributes matches ${path}. The .gitattributes in its folder tracks it.`, true);
  // as git-lfs wrote them: `my[[:space:]]file.png`, `we\[ir\]d.png`
  const list = patterns.map((p) => p.replace(/\[\[:space:\]\]/g, " ").replace(/\\(.)/g, "$1")).join(", ");
  if (await ask(`Stop tracking ${list} with LFS? The matching files will show as changed, ready to commit as plain git files.`, "Untrack")) gitOp("lfs-untrack", patterns.join("\n"));
}

/** A path's extension (none for a dotfile) and folder, for the menus acting on all files alike. */
function extDir(path: string) {
  const name = basename(path), ext = name.slice(name.lastIndexOf(".") + 1 || name.length);
  return { ext: ext === name.slice(1) ? "" : ext, dir: path.slice(0, -name.length - 1) };
}

// a .gitignore pattern for `path` alone, from the top folder
const anchored = (path: string) => `/${path.replace(/[*?[\\]/g, "\\$&")}`;

/** Ignore a work file: itself, its extension or its folder. */
function ignoreItems(f: Change): MenuItem[] {
  if (isConflict(f) || isSubmodule(f.path)) return [];
  const { ext, dir } = extDir(f.path);
  return [
    [
      "Ignore",
      [
        ["This file", () => ignore([anchored(f.path)], [f])],
        ...(ext ? [[`All .${ext} files`, () => ignore([`*.${ext}`], [f])] as MenuItem] : []),
        dir ? [`All files in ${dir}`, () => ignore([`${anchored(dir)}/`], [f])] : ["All files in its folder", null, "Cannot ignore the root folder"],
      ],
    ],
  ];
}

/** Add `patterns` to the top .gitignore, in its line endings; the tracked `files` leave the index, kept on disk. */
async function ignore(patterns: string[], files: Change[]) {
  try {
    const b = await run<Blob>("blob", { at: "WORKTREE", path: ".gitignore" });
    // its first part only: written back, the rest would be lost
    if (b.large || b.binary) throw ".gitignore is too big to edit here";
    const text = b.exists ? b.text : "", eol = text.includes("\r\n") ? "\r\n" : "\n";
    await run("write_file", { path: ".gitignore", text: text + (text && !text.endsWith("\n") ? eol : "") + patterns.map((p) => p + eol).join("") });
    say(`ignored ${patterns.join(", ")}`);
    // a pattern does not untrack: their removal is staged
    const tracked = files.filter((f) => f.code !== "?");
    if (tracked.length) return void (await gitOp("untrack", pathArg(tracked)));
  } catch (e) {
    say(String(e), true);
  }
  refresh();
}

// the file ops' paths, NUL separated
export const pathArg = (files: Change[]) => files.map((f) => f.path).join("\0");

/** The files picked in `list`, when two or more. */
export const pickedFiles = (list: WipList) => (picked.repo === repo && picked.list === list && picked.paths.size > 1 ? status?.[list].filter((f) => picked.paths.has(f.path)) : undefined);

/** The paths of the changed rows `list` shows, in order: a folded folder's files and All files' unchanged ones stay out. */
const shownPaths = (list: WipList) => [...$(list).querySelectorAll<HTMLElement>(".file:not(.same)")].map((r) => r.dataset.path!);

/** The run of rows `list` shows from `from` to `to`, both in. */
function rowsBetween(list: WipList, from: string, to: string) {
  const order = shownPaths(list), [a, b] = [order.indexOf(from), order.indexOf(to)].sort((x, y) => x - y);
  return new Set(order.slice(Math.max(a, 0), b + 1));
}

/** The diff of `path`, a file of the pick in `list`; none left closes the diff. */
function showPicked(list: WipList, path: string | undefined) {
  const f = path === undefined ? undefined : fileLists.get($(list))?.order.find((x) => x.path === path);
  if (!f) return void closeDiff().then(markOpenFile);
  // a second openDiff of the open file would close it; one still loading for another file gives way
  const open = openFile();
  if (open?.kind === list && open.f.path === f.path) {
    cancelOpen();
    return markOpenFile();
  }
  // painted again whatever happens: unsaved edits kept, the pick goes back to the file still open
  return openDiff(list, f).then(markOpenFile);
}

/** Click opens a file's diff; Ctrl+click picks files of one list, Shift+click a run of them: the diff shows the file clicked, or the last one picked when it left the pick. */
function clickFile(list: WipList, f: Change, e: MouseEvent) {
  const mine = picked.repo === repo && picked.list === list;
  if (!mod(e) && !e.shiftKey) {
    // a click in a pick of several keeps the file's diff open, the pick down to it; a click on the one open file closes it
    const several = mine && picked.paths.size > 1;
    picked = { repo, list, paths: new Set([f.path]), anchor: f.path };
    return several ? showPicked(list, f.path) : openDiff(list, f).then(markOpenFile);
  }
  const anchor = mine ? picked.anchor : f.path;
  const paths = e.shiftKey ? rowsBetween(list, anchor, f.path) : new Set(mine ? picked.paths : []);
  if (!e.shiftKey && !paths.delete(f.path)) paths.add(f.path);
  // the diff shows the file clicked, else the last one picked; after a Ctrl+click, the next run starts from it
  const shown = paths.has(f.path) ? f.path : [...paths].pop();
  picked = { repo, list, paths, anchor: e.shiftKey ? anchor : (shown ?? f.path) };
  return showPicked(list, shown);
}

/** Shift+Down/Up: the pick runs from its anchor to the row below or above the open file, whose diff opens; false when no WIP file is open. */
export function stepPick(down: boolean) {
  const open = openFile(), list = open?.kind;
  // a WIP file open while the panel shows a commit: its list is not on screen
  if (!open || (list !== "unstaged" && list !== "staged") || !$(list).offsetParent) return false;
  // the open file folded or filtered out of its list: no row to step from
  const order = shownPaths(list), at = order.indexOf(open.f.path), next = order[at + (down ? 1 : -1)];
  if (at < 0 || !next) return true;
  const mine = picked.repo === repo && picked.list === list && picked.paths.has(open.f.path) && picked.paths.has(picked.anchor);
  const anchor = mine ? picked.anchor : open.f.path;
  picked = { repo, list, paths: rowsBetween(list, anchor, next), anchor };
  showInList(list, next);
  void showPicked(list, next);
  return true;
}

/** What two or more picked files can do together. */
// git refuses a whole checkout over one conflict; a submodule has a discard of its own
// git stash takes no staged rename by path (the old one matches nothing), nor a submodule's checkout
const stashItem = (files: Change[], label: string): MenuItem => {
  const why = files.some((f) => f.old || isSubmodule(f.path)) ? "Renamed files and submodules can't be stashed alone. Use Stash to stash all changes." : "";
  return [label, why ? null : () => gitOp("stash-files", pathArg(files)), why];
};
export const cannotDiscard = (files: Change[]) => (files.some((f) => isConflict(f) || isSubmodule(f.path)) ? "Discard conflicted files and submodules one at a time" : "");

function pickedMenu(list: WipList, files: Change[]): MenuItem[] {
  const n = plural(files.length, "file"), paths = pathArg(files), why = cannotDiscard(files);
  return [
    { title: n, icon: ICONS.file },
    ...((list === "unstaged"
      ? [
          [`Stage ${n}`, () => gitOp("stage", paths)],
          [`Discard ${n}`, why ? null : () => confirmDiscard(files), why],
        ]
      : [
          [`Unstage ${n}`, () => gitOp("unstage", paths)],
          [`Discard ${n}`, why ? null : () => confirmDiscard(files, true), why],
        ]) as MenuItem[]),
    stashItem(files, `Stash ${n}`),
    [`Ignore ${n}`, () => ignore(files.map((f) => anchored(f.path)), files)],
  ];
}

const wipMenu = (list: WipList) => (f: Change) => {
  const files = pickedFiles(list);
  if (files?.some((x) => x.path === f.path)) return pickedMenu(list, files);
  // a file out of the pick ends it, as in a file manager
  dropPick();
  return fileMenu(f, list);
};

/** End the pick of several files: the open diff, if any, is the one marked. */
function dropPick() {
  if (picked.paths.size < 2) return;
  picked.paths.clear();
  markOpenFile();
}

// a click on a list's empty space ends the pick too
for (const id of ["unstaged", "staged"]) for (const ev of ["click", "contextmenu"]) $(id).addEventListener(ev, (e) => e.target === e.currentTarget && dropPick());

/* file lists */

export const isSubmodule = (path: string) => refs.submodules.some((s) => s.path === path);

const CODE_ICON: Record<string, string> = { M: "m", T: "m", A: "a", "?": "a", D: "d", R: "r", C: "r", U: "u" };
const STATUS_ORDER = "U?AMTRCD";
// All files' unchanged rows after every change
const rank = (code: string) => (code ? STATUS_ORDER.indexOf(code) : STATUS_ORDER.length);
// rows drawn per list: WebKitGTK lays out 16000 in 4.9 s, 50000 in 90 s; the filter finds the rest
const MAX_ROWS = 2000;

function fileList(
  el: HTMLElement,
  files: Change[],
  open: (f: Change, e: MouseEvent) => void,
  actions: [string, (f: Change) => void, ((f: Change) => boolean)?][],
  menu: (f: Change) => MenuItem[],
) {
  if (fileQuery.length) files = files.filter((f) => fileQuery.some((re) => re.test(f.path)));
  const sort = store("files-sort") ?? "", dir = sort === "desc" ? -1 : 1;
  if (sort === "desc") files = [...files].sort((a, b) => b.path.localeCompare(a.path));
  if (sort === "status")
    files = [...files].sort((a, b) => rank(a.code) - rank(b.code) || a.path.localeCompare(b.path));
  const fileRow = (f: Change, dir: string, depth: number) => {
    const slash = f.path.lastIndexOf("/") + 1;
    const code = CODE_ICON[f.code];
    const row = h(
      "div",
      {
        className: `file${f.code ? "" : " same"}${f.ofEditStop ? " of-edit-stop" : ""}`,
        onclick: (e: MouseEvent) => open(f, e),
        oncontextmenu: (e: MouseEvent) => popup(e, menu(f)),
        title: f.old ? `${f.old} → ${f.path}` : f.path,
      },
      // a submodule is no file: its own icon, in the colour of its change
      h("span", { className: `code code-${code}`, innerHTML: code ? svg((f.sub ?? isSubmodule(f.path)) ? ICONS.submodule : ICONS[code]) : "", title: f.code }),
      // before the name: at the end the row's buttons cover it
      ...(f.lfs ? [lfsChip()] : []),
      // an edit stop lists its commit's files while the count says 0: said unmodified
      h("span", { className: "path" }, h("span", { className: "dir", textContent: dir }), h("span", { className: "name", textContent: f.path.slice(slash) }), ...(f.ofEditStop ? [h("span", { className: "unmodified", textContent: "(unmodified)" })] : [])),
      ...actions.filter(([, , when]) => !when || when(f)).map(([label, fn]) => h("button", { textContent: label, onclick: (e: Event) => (e.stopPropagation(), fn(f)) })),
    );
    row.dataset.path = f.path;
    // a changed file dragged onto a commit amends it
    if ((el.id === "staged" || el.id === "unstaged") && f.code && !isConflict(f)) {
      const list: WipList = el.id;
      row.onpointerdown = (e) => dragToCommit(e, list, (pickedFiles(list)?.some((x) => x.path === f.path) && pickedFiles(list)) || [f]);
    }
    row.style.paddingLeft = `${10 + depth * 20}px`;
    row.style.setProperty("--depth", String(depth));
    return row;
  };
  const tree = () => {
    const root: Dir = { dirs: new Map(), files: [] };
    for (const f of files) {
      let d = root;
      for (const part of f.path.split("/").slice(0, -1)) {
        if (!d.dirs.has(part)) d.dirs.set(part, { dirs: new Map(), files: [] });
        d = d.dirs.get(part)!;
      }
      d.files.push(f);
    }
    const rows: HTMLElement[] = [];
    order.length = 0;
    cut = 0;
    // folded folders are still walked: their files keep their place in `order`
    const walkDir = (d: Dir, prefix: string, depth: number, shown: boolean, route: string[]) => {
      for (let [name, sub] of [...d.dirs].sort(([a], [b]) => dir * a.localeCompare(b))) {
        // a chain of single-folder folders takes one row
        while (sub.dirs.size === 1 && !sub.files.length) {
          const [[n, s]] = sub.dirs;
          name += `/${n}`;
          sub = s;
        }
        const path = prefix + name, shut = foldersOpen === foldersFlipped.has(path);
        if (shown && rows.length < MAX_ROWS) {
          const toggle = () => (foldersFlipped.has(path) ? foldersFlipped.delete(path) : foldersFlipped.add(path), draw());
          const folder = h("div", { className: "folder", onclick: toggle, title: path }, h("span", { className: "twisty", textContent: shut ? "▸" : "▾" }), ico(shut ? ICONS.folder : ICONS.folderOpen), name);
          if (shut) folder.append(...fileCounts(filesUnder(sub)));
          folder.style.paddingLeft = `${8 + depth * 20}px`;
          folder.style.setProperty("--depth", String(depth));
          rows.push(folder);
        } else if (shown && shut) cut += filesUnder(sub).length;
        walkDir(sub, `${path}/`, depth + 1, shown && !shut, [...route, path]);
      }
      for (const f of d.files) {
        order.push(f);
        routes.set(f.path, route);
        if (shown && rows.length < MAX_ROWS) rows.push(fileRow(f, "", depth));
        else if (shown) cut++;
      }
    };
    walkDir(root, "", 0, true, []);
    return rows;
  };
  const order: Change[] = [];
  const routes = new Map<string, string[]>();
  // the files past MAX_ROWS, not drawn
  let cut = 0;
  const draw = () => {
    const isTree = store("files-view") === "tree";
    const rows = isTree ? tree() : files.slice(0, MAX_ROWS).map((f) => fileRow(f, f.path.slice(0, f.path.lastIndexOf("/") + 1), 0));
    if (!isTree) cut = Math.max(0, files.length - MAX_ROWS);
    const past = isTree ? "You can also collapse folders. Only files in open folders are shown." : "You can also use the Tree view, which shows only the files in open folders.";
    el.replaceChildren(...rows, ...(cut ? [h("div", { className: "files-more", textContent: `${plural(cut, "more file")} not shown. Use the filter to find one.`, title: past })] : []));
    if (!isTree) order.splice(0, order.length, ...files);
    markOpenFile();
  };
  const reveal = (path: string) => {
    const shut = (routes.get(path) ?? []).filter((p) => foldersOpen === foldersFlipped.has(p));
    if (!shut.length) return;
    shut.forEach((p) => (foldersOpen ? foldersFlipped.delete(p) : foldersFlipped.add(p)));
    draw();
  };
  fileLists.set(el, { order, reveal, open: (f) => open(f, new MouseEvent("click")) });
  draw();
}

/** A filter part as a case-blind pattern: with * or ?, it matches the path's end from the start of a name (*.c, crypto*, src/*.h); else any run of it. */
function pathPattern(part: string) {
  const re = part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(/[*?]/.test(part) ? `(^|/)${re}$` : re, "i");
}

/** Filter the file lists by `text`, a list of parts between commas; both filter boxes show it. */
export function filterFiles(text: string) {
  fileQuery = text.split(",").map((q) => q.trim()).filter(Boolean).map(pathPattern);
  document.querySelectorAll<HTMLInputElement>(".file-filter").forEach((o) => (o.value = text));
  renderPanel();
}

/** Open or shut every folder of the file trees. */
export function foldAll(open: boolean) {
  foldersOpen = open;
  foldersFlipped.clear();
  renderPanel();
}

const filesUnder = (d: Dir): Change[] => [...d.files, ...[...d.dirs.values()].flatMap(filesUnder)];

/** Every changed file once, staged or not. */
export const wipFiles = () => [...new Map([...(status?.staged ?? []), ...(status?.unstaged ?? [])].map((f) => [f.path, f])).values()];

/** Per-kind counts with their icons, like "✎ 3 + 1". */
export function fileCounts(files: Change[]) {
  return ["m", "a", "d", "r", "u"].flatMap((cls) => {
    const n = files.filter((f) => CODE_ICON[f.code] === cls).length;
    return n ? [h("span", { className: `count code-${cls}`, innerHTML: `${svg(ICONS[cls])}${n}` })] : [];
  });
}

export function paintFileOpts() {
  const view = store("files-view") || "path";
  document.querySelectorAll<HTMLElement>("[data-files]").forEach((b) => b.classList.toggle("on", b.dataset.files === view));
  document.querySelectorAll<HTMLElement>(".tree-all").forEach((b) => {
    const what = b.dataset.open ? "Expand all folders" : "Collapse all folders";
    b.classList.toggle("off", view !== "tree");
    b.title = view === "tree" ? what : `${what} (Tree view only)`;
  });
  // every label in the button, the others invisible: it keeps the widest one's width
  const sort = store("files-sort") ?? "";
  document.querySelectorAll<HTMLElement>(".files-opts .sort").forEach((b) =>
    b.replaceChildren(...Object.entries(SORTS).map(([k, label]) => h("span", { className: k === sort ? "" : "ghost", textContent: label }))),
  );
}

/** What the commit panel shows: one commit, a stash, a compare or a range as one pseudo commit. */
function panelCommit(): { c: Commit; message?: string; head: (Node | string)[]; author?: Commit } | null {
  if (selection.pr) {
    const p = selection.pr;
    return { c: fakeCommit(p.hash, [p.base], p.title), message: p.title, head: [`pull request #${p.number} · `, shaLink(p.base), "..", shaLink(p.hash)] };
  }
  if (selection.stash) {
    const s = selection.stash;
    const c = fakeCommit(s.hash, s.parents.slice(0, 1), s.subject);
    return { c, message: s.subject, head: ["stash ", shaLink(s.hash), " · on ", shaLink(s.parents[0] ?? "")] };
  }
  const sel = commits.filter((c) => selection.hashes.includes(c.hash));
  if (!sel.length) return null;
  const newest = sel[0], oldest = sel[sel.length - 1];
  if (sel.length === 1) {
    const parents = newest.parents.flatMap((p, i) => (i ? [" + ", shaLink(p)] : [" · parent ", shaLink(p)]));
    return { c: newest, head: ["commit ", shaLink(newest.hash), ...parents], author: newest };
  }
  // a range diffs from before its oldest commit, a Ctrl pick compares the two ends
  const base = selection.isRange ? (oldest.parents[0] ?? "") : oldest.hash;
  const list = sel.map((c) => `${short(c.hash)}  ${c.subject}`).join("\n");
  return {
    c: { ...newest, parents: base ? [base] : [] },
    message: selection.isRange ? `${sel.length} commits\n${list}` : `Compare ${short(oldest.hash)} → ${short(newest.hash)}\n${list}`,
    head: [selection.isRange ? "range " : "compare ", base ? shaLink(base) : "root", "..", shaLink(newest.hash)],
  };
}

function authorBlock(c: Commit, email: string, sign: string) {
  const mail = h("small", { className: "email", textContent: email, title: `Copy ${email}`, onclick: () => copy(email) });
  return [avatar(c.author), h("div", {}, c.author, mail, h("small", {}, `authored ${dateTimeText(c.time)}`, ...signBadge(c.hash, sign)))];
}

// git's %G? letter of an unsigned commit: said without asking the server
const UNSIGNED = "N";
// the host's verdicts by commit: "<host> true valid" kept, a GH_HELP key or "" (not pushed yet, offline) asked again next time
const verdicts = new Map<string, Promise<string>>();
const GH_HELP: Record<string, string> = {
  "gh-missing": "Install the GitHub CLI (gh) to have the remote server verify commit signatures.",
  "gh-auth": "Sign in to the GitHub CLI (`gh auth login`) to have the remote server verify commit signatures.",
};

/** What the remote's host says of signed commit `hash`, through gh. */
function verdict(hash: string) {
  if (!verdicts.has(hash))
    verdicts.set(
      hash,
      (async () => {
        const remote = linkRemote(), m = remote ? (await webUrl(remote).catch(() => "")).match(/^https:\/\/([^/]+)\/(.+)$/) : null;
        if (!m) return "";
        return run<string>("gh_verified", { host: m[1], slug: m[2], hash }, true).then(
          (v) => `${m[1]} ${v}`,
          (e) => (GH_HELP[String(e)] ? (warnOnce(String(e), "Signatures not checked", GH_HELP[String(e)], "info"), String(e)) : ""),
        );
      })().then((v) => (v.split(" ")[1] ? v : (verdicts.delete(hash), v))),
    );
  return verdicts.get(hash)!;
}

/** A pill for the commit's signature: grey while the remote server is asked, then what it says. */
function signBadge(hash: string, sign: string) {
  if (!sign) return [];
  if (sign === UNSIGNED) return [h("span", { className: "sig unsigned", textContent: "Unsigned", title: "This commit isn't signed" })];
  const b = h("span", { className: "sig unknown", textContent: "Verifying", title: "Checking the commit signature with the remote server" });
  const paint = (v: string) => {
    const ok = v.split(" ")[1];
    const [cls, text, title] =
      ok === "true" ? ["good", "Verified", "The remote server verified the commit signature"]
      : ok === "false" ? ["warn", "Unverified", "The remote server couldn't verify the commit signature"]
      : ["unknown", "Not checked", GH_HELP[v] ?? "Couldn't check the commit signature with the remote server"];
    Object.assign(b, { className: `sig ${cls}`, textContent: text, title });
  };
  if (verdicts.has(hash)) verdict(hash).then(paint);
  // arrowing through the graph asks only where it stops
  else setTimeout(() => b.isConnected && verdict(hash).then(paint), 300);
  return [b];
}

function fileStats(files: Change[]) {
  const kinds: [string, string, string][] = [["MT", "modified", "m"], ["A", "added", "a"], ["D", "deleted", "d"], ["RC", "renamed", "r"]];
  return kinds.flatMap(([codes, label, cls]) => {
    const n = files.filter((f) => codes.includes(f.code)).length;
    // the icon names the kind, its tip the word: one line beside the line counts
    return n ? [h("span", { className: `code-${cls}`, title: `${n} ${label}`, innerHTML: `${svg(ICONS[cls])} ${n}` })] : [];
  });
}

/** The commits from HEAD down to `c` on its first-parent line, newest first, that rewording `c` replays; null when a merge is among them, `c` is off that line or has no parent loaded. */
function rewordRange(c: Commit) {
  const parent = commits.find((p) => p.hash === c.parents[0]);
  const range = parent ? rebaseRange(parent) : null;
  // another branch's commit off a commit of this line: the range is this line's, without it
  return range?.[range.length - 1].hash === c.hash ? range : null;
}

/** `c`'s message set to `msg`: HEAD amended, an older commit through a rebase replaying the ones after it as they are. */
function reword(c: Commit, msg: string) {
  if (isHead(c)) return gitOp("reword", msg);
  // in a working set, a branch's commit is made again in place, the merge after it too
  if (onWorkingSet()) return gitOp("reword-into", [c.hash, msg]);
  const range = rewordRange(c);
  if (!range) return say("Can't reword this commit: there is a merge between it and the checked-out commit", true);
  const steps = [...range].reverse().map((r) => (r.hash === c.hash ? ["pick", r.hash, msg] : ["pick", r.hash]));
  return gitOp("rebase-interactive", [c.parents[0], JSON.stringify(steps)]);
}

/** Swap commit `c`'s message for an editor that rewrites it. */
function editMessage(c: Commit, msg: string) {
  rewording = c.hash;
  $("commit-msg").ondblclick = null;
  const [s, d] = splitMsg(msg);
  const summary = h("input", { className: "msg-in", value: s, spellcheck: true });
  const desc = h("textarea", { className: "msg-in", value: d, spellcheck: true, placeholder: "Description" });
  const left = h("small");
  const cancel = () => ((rewording = ""), renderPanel());
  const update = async () => {
    const m = joinMsg(summary.value, desc.value);
    if (!m) return say("The commit message is empty", true);
    await reword(c, m);
  };
  summary.oninput = () => countLeft(summary, left);
  countLeft(summary, left);
  onCtrlEnter([summary, desc], update);
  $("commit-msg").classList.add("editing");
  $("commit-msg").replaceChildren(
    h("div", { className: "summary" }, summary, left),
    desc,
    h("div", { className: "edit-btns" }, h("button", { innerHTML: svg(ICONS.close), onclick: cancel }, "Cancel"), h("button", { className: "primary", innerHTML: svg(ICONS.check), onclick: update }, "Update message")),
  );
  summary.focus();
}

export const allFiles = () => document.querySelector(".all-files")!.classList.contains("on");

/** The file list that diff source `kind` opens from. */
export const listId = (kind: DiffSource) => (kind === "commit" ? "commit-files" : kind);

/** List `id`'s row for `path`, its folders unfolded, scrolled into view; null past the rows drawn. */
export function showInList(id: string, path: string) {
  fileLists.get($(id))?.reveal(path);
  const row = $(id).querySelector<HTMLElement>(`.file[data-path="${CSS.escape(path)}"]`);
  row?.scrollIntoView({ block: "nearest" });
  return row;
}

/** The lists of every file, `on`, else of the changed ones only: the WIP's and the commit's buttons lit alike. */
export function setAllFiles(on: boolean) {
  document.querySelectorAll(".all-files").forEach((b) => b.classList.toggle("on", on));
  return renderPanel();
}

/** The right panel: the work in progress, or the picked commit, range or stash. */
/** What the commit panel reads, read ahead: a tab switch then lands with its panel. */
export function panelData() {
  const view = !selection.stash && !selection.pr && selection.hashes[0] === "WIP" ? null : panelCommit();
  if (!view) return Promise.resolve();
  const all = allFiles() ? [runFixed("tree_files", { at: view.c.hash })] : [];
  return Promise.all([runFixed("commit_info", { hash: view.c.hash, parent: view.c.parents[0] ?? "" }), ...all]).catch(() => {});
}

/** Panel `which` shown, the other hidden. */
function showPanel(which: "wip" | "commit") {
  $("wip").hidden = which !== "wip";
  $("commit").hidden = which !== "commit";
}

export async function renderPanel() {
  const n = ++panelSeq;
  const wip = !selection.stash && !selection.pr && selection.hashes[0] === "WIP";
  if (wip) {
    showPanel("wip");
    return renderWip(n);
  }
  shrimpWatch(false);
  // an All files entry belongs to the WIP panel: gone with it, unless being edited
  if (diffFile?.kind === "unstaged" && !diffFile.f.code && !diffFile.dirty) closeDiff();
  picked.paths.clear();
  return renderCommitDetails(n);
}

// a clean WIP list's shrimp: SHRIMP_FIRST into a clean view, SHRIMP_AGAIN at least after its last visit, finished or not
const SHRIMP_FIRST = 10_000, SHRIMP_AGAIN = 5 * 60_000;
let shrimpTimer = 0, shrimp: HTMLElement | null = null, shrimpSeen = 0;
// one function list for every step: a flip passes through the shrimp's edge, not round its middle; it faces left at turn 0
const shrimpAt = (x: number, y = 0, turn = 0, flip = 1) => ({ transform: `translate(${x}px, ${y}px) rotate(${turn}deg) scaleX(${flip})` });

/** Keep the shrimp coming while the unstaged list shows `empty`; off it darts the moment it does not. */
function shrimpWatch(empty: boolean) {
  if (!empty || matchMedia("(prefers-reduced-motion: reduce)").matches) return void (clearTimeout(shrimpTimer), (shrimpTimer = 0), shrimpAway());
  if (!shrimpTimer && !shrimp) shrimpTimer = setTimeout(shrimpVisit, Math.max(SHRIMP_FIRST, shrimpSeen + SHRIMP_AGAIN - Date.now()));
}

/** The swim through points `p` (the shrimp's middle, `half` its half width) at an even speed, head first. */
function swimFrames(p: [number, number][], half: number) {
  const len = [0];
  for (let i = 1; i < p.length; i++) len.push(len[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
  let turn = 0;
  const frames = p.map(([x, y], i) => {
    const [ax, ay] = p[Math.max(i - 1, 0)], [bx, by] = p[Math.min(i + 1, p.length - 1)];
    // the heading's angle from facing left, kept continuous round the loops
    const d = (Math.atan2(ay - by, ax - bx) * 180) / Math.PI - turn;
    turn += d - 360 * Math.round(d / 360);
    return { ...shrimpAt(x - half, y, turn), offset: len[i] / len[len.length - 1] };
  });
  return { frames, length: len[len.length - 1] };
}

/** A peek in from the edge, a look about, back out; then a shy swim: to the middle, an 8 there, on out. Over the list: its rows are redrawn on every refresh. */
async function shrimpVisit() {
  shrimpTimer = 0;
  shrimpSeen = Date.now();
  const list = $("unstaged"), fish = h("span", { innerHTML: `🦐${isDecember() ? SANTA_HAT : ""}` }), sea = h("div", { className: "shrimp-sea" }, fish);
  Object.assign(sea.style, { top: `${list.offsetTop}px`, height: `${list.offsetHeight}px` });
  $("wip").append((shrimp = sea));
  const go = (frames: Keyframe[], ms: number, easing = "ease-in-out") => fish.animate(frames, { duration: ms, easing, fill: "forwards" }).finished;
  const w = sea.clientWidth, half = fish.offsetWidth / 2, mid = w / 2;
  // its list hidden meanwhile (another tab, Settings): back on it, renderWip asks again
  if (!w) return void (sea.remove(), (shrimp = null));
  // a little sway, level at the middle; the 8 stands up, its loops the list's height allows
  const sway = (x: number) => 3 * Math.sin((x - mid) / 13), a = Math.min(w * 0.12, 40), b = Math.min(sea.clientHeight * 0.32, 65);
  const p: [number, number][] = [];
  for (let x = w + half; x > mid; x -= 4) p.push([x, sway(x)]);
  // up and left into the loop above, across its top, down through the middle into the one below
  for (let t = 0; t <= 2 * Math.PI; t += Math.PI / 60) p.push([mid - a * Math.sin(2 * t), -b * Math.sin(t)]);
  for (let x = mid - 4; x > -half - 4; x -= 4) p.push([x, sway(x)]);
  const swim = swimFrames(p, half);
  try {
    // the peek: half of it in
    await go([shrimpAt(w), shrimpAt(w - half)], 900);
    await go([shrimpAt(w - half), shrimpAt(w - half, 0, -8), shrimpAt(w - half, 0, 6), shrimpAt(w - half)], 1200);
    await go([shrimpAt(w - half), shrimpAt(w)], 600);
    await go([shrimpAt(w), shrimpAt(w)], 1500);
    // 40 px a second
    await go(swim.frames, swim.length * 25, "linear");
  } catch {
    // darted off meanwhile
    return;
  }
  sea.remove();
  shrimp = null;
  shrimpWatch(true);
}

/** A turn toward the nearer side, then off it darts that way. */
function shrimpAway() {
  const sea = shrimp, fish = sea?.firstElementChild as HTMLElement | undefined;
  shrimp = null;
  if (!sea || !fish) return;
  const now = getComputedStyle(fish).transform, m = now === "none" ? new DOMMatrix() : new DOMMatrix(now);
  fish.getAnimations().forEach((a) => a.cancel());
  const turn = (Math.atan2(m.m12, m.m11) * 180) / Math.PI, left = m.m41 + fish.offsetWidth / 2 < sea.clientWidth / 2;
  const to = left ? -fish.offsetWidth - 4 : sea.clientWidth + 4, flip = left ? 1 : -1;
  fish.animate([shrimpAt(m.m41, m.m42, turn), { ...shrimpAt(m.m41, m.m42, 0, flip), offset: 0.4 }, shrimpAt(to, m.m42, 0, flip)], { duration: 450, easing: "ease-in", fill: "forwards" }).finished.then(() => sea.remove(), () => sea.remove());
}

/** Each WIP list's lines added and deleted in its head, counted apart without the busy pointer, as a commit's; `seq` is the panel paint it belongs to. */
function paintWipLines(seq: number) {
  for (const list of ["unstaged", "staged"] as const) {
    if (!status?.[list].length) {
      $(`${list}-lines`).replaceChildren();
      continue;
    }
    run<[number, number]>("wip_line_stats", { list }, true).then(
      ([added, deleted]) => {
        if (seq !== panelSeq) return;
        $(`${list}-lines`).replaceChildren(...(added || deleted ? [lineCounts([added, deleted])] : []));
      },
      // no count: the list stands without it
      () => {},
    );
  }
}

async function renderWip(seq: number) {
  if (!status) return;
  // all files: HEAD's tree, the files changed since listed as such
  const head = headHash(), all = allFiles() && head ? await runFixed<string[]>("tree_files", { at: head }).catch(() => []) : [];
  // an edit step: the stopped commit's files too, a deleted one aside, each opening to be edited, then staged into it
  const stoppedAt = opInfo?.editing ? commits.find(isHead) : undefined;
  const stopped = stoppedAt ? await runFixed<{ files: Change[] }>("commit_info", { hash: stoppedAt.hash, parent: stoppedAt.parents[0] ?? "" }).then((c) => c.files.filter((f) => !f.code.startsWith("D")).map((f) => f.path), () => []) : [];
  if (seq !== panelSeq || !status) return;
  const n = new Set([...status.unstaged, ...status.staged].map((f) => f.path)).size;
  const conflicts = status.unstaged.filter(isConflict), clean = (f: Change) => !isConflict(f);
  $("wip-title").replaceChildren(...(opInfo ? opTitle() : [`${plural(n, "file change")} on `, h("b", { textContent: status.branch || "detached HEAD" })]));
  $("unstaged-label").textContent = conflicts.length ? "Conflicted Files" : "Unstaged Files";
  $("staged-label").textContent = opInfo && !opInfo.editing ? "Resolved Files" : "Staged Files";
  $("unstaged-n").textContent = `(${status.unstaged.length})`;
  $("staged-n").textContent = `(${status.staged.length})`;
  paintWipLines(seq);
  renderCommitBtn();
  // a pick's files that left its list
  picked.paths = new Set([...picked.paths].filter((p) => status![picked.list].some((f) => f.path === p)));
  // a rename's old path is part of its change
  const listed = new Set([...status.unstaged, ...status.staged].flatMap((f) => [f.path, f.old ?? ""]));
  const same = [...new Set([...all, ...stopped])].filter((p) => !listed.has(p)).map((path): Change => ({ path, old: null, code: "", ofEditStop: stopped.includes(path) }));
  const rest = [...status.unstaged.filter(clean), ...same].sort((a, b) => (same.length ? a.path.localeCompare(b.path) : 0));
  // an unchanged file only opens: nothing to stage, pick or discard
  fileList($("unstaged"), [...conflicts, ...rest], (f, e) => (f.code ? clickFile("unstaged", f, e) : openDiff("unstaged", f)), [
    ["Mark resolved", (f) => gitOp("stage", f.path), isConflict],
    // no Discard here: a slip next to Stage would cost work; it stays in the menu
    ["Stage", (f) => gitOp("stage", f.path), (f) => clean(f) && !!f.code],
  ], wipMenu("unstaged"));
  fileList($("staged"), status.staged, (f, e) => clickFile("staged", f, e), [["Unstage", (f) => gitOp("unstage", f.path)]], wipMenu("staged"));
  shrimpWatch(!n && !same.length);
  markOpenFile();
}

/** A commit's, range's or stash's message, author and files; `n` is the panel paint it belongs to. */
async function renderCommitDetails(n: number) {
  const view = panelCommit();
  if (!view) return;
  try {
    const info = await runFixed<{ message: string; email: string; sign: string; files: Change[] }>("commit_info", { hash: view.c.hash, parent: view.c.parents[0] ?? "" });
    if (n !== panelSeq) return;
    const all = allFiles() ? await runFixed<string[]>("tree_files", { at: view.c.hash }) : [];
    if (n !== panelSeq) return;
    // shown once filled: until then the panel before stays, not the details of the commit shown last
    showPanel("commit");
    const msg = view.message ?? info.message;
    $("commit-head").replaceChildren(...view.head);
    if (rewording !== view.c.hash) {
      rewording = "";
      const [summary, desc] = splitMsg(msg);
      // the open rebase plan owns the messages until it runs: Edit stays, greyed
      // an older commit of the checked out branch too: the commits after it are replayed
      // a working set's commits reword in place, its own commit keeps its message
      const inSet = onWorkingSet() && inHistory(view.c.hash, headHash());
      const after = view.c.subject === WORKING_SET ? undefined : isHead(view.c) || inSet ? [] : rewordRange(view.c)?.slice(0, -1);
      const locked = planOpen(), edit = view.author && after ? () => editMessage(view.c, msg) : null;
      const tip = after?.length ? `Reword (double-click). This also rewrites the ${plural(after.length, "commit")} after it.` : "Reword (double-click)";
      $("commit-msg").classList.remove("editing");
      $("commit-msg").replaceChildren(
        h("div", { id: "commit-summary", textContent: summary }),
        h("div", { id: "commit-desc", textContent: desc }),
        ...(edit ? [h("button", { className: `edit${locked ? " off" : ""}`, innerHTML: svg(ICONS.m), title: locked ? "Close the interactive rebase to edit here" : tip, onclick: edit }, "Edit")] : []),
      );
      $("commit-msg").ondblclick = locked ? null : edit;
    }
    $("commit-author").replaceChildren(...(view.author ? authorBlock(view.author, info.email, info.sign) : []));
    $("commit-stats").replaceChildren(...fileStats(info.files));
    // counted apart, without the busy pointer: a big diff's count would hold the panel back
    runFixed<[number, number]>("line_stats", { hash: view.c.hash, parent: view.c.parents[0] ?? "" }, true).then(
      ([added, deleted]) => {
        if (n !== panelSeq || !(added || deleted)) return;
        $("commit-stats").append(lineCounts([added, deleted]));
      },
      // no count: the panel stands without it
      () => {},
    );
    // all files: the commit's tree, with the changed ones marked
    const changed = new Map(info.files.map((f) => [f.path, f]));
    const files = all.length ? [...new Set([...all, ...changed.keys()])].sort().map((p) => changed.get(p) ?? { path: p, old: null, code: "" }) : info.files;
    fileList($("commit-files"), files, (f) => openDiff("commit", f, view.c), [], (f) => fileMenu(f, "commit", view.c));
    // an empty commit, or two ends with the same files: said, not a blank panel
    if (!files.length) $("commit-files").append(h("div", { className: "files-none", textContent: selection.hashes.length > 1 ? "No changes between these commits" : "No changes in this commit" }));
  } catch (e) {
    say(String(e), true);
  }
  markOpenFile();
}

/** The file open in the diff or the merge tool. */
export const openFile = () => diffFile ?? (merging ? { kind: "unstaged" as DiffSource, f: merging.f } : null);

/** A file open and drawn: the sidebar folds to its icons, unless set to stay open, the width going to the diff; one still drawing keeps the graph as it was. */
export const paintRail = () =>
  document.querySelector("main")!.classList.toggle("rail", !!openFile() && !$("diff").classList.contains("blank") && store("fold-sidebar") !== "off") || $("sidebar").classList.remove("open", "peek");

export function markOpenFile() {
  document.querySelectorAll(".file.sel").forEach((r) => r.classList.remove("sel"));
  const open = openFile();
  paintRail();
  // a diff opened in a list on a file out of its pick, by click or arrow key, ends the pick; the open file staged or discarded meanwhile, its next one decides
  const listed = !!open && !!status?.[picked.list].some((f) => f.path === open.f.path);
  if (open && open.kind === picked.list && listed && !picked.paths.has(open.f.path)) picked = { repo, list: picked.list, paths: new Set([open.f.path]), anchor: open.f.path };
  // the head's buttons act on the pick
  const unstaged = pickedFiles("unstaged"), staged = pickedFiles("staged"), n = (unstaged ?? staged)?.length ?? 0, why = cannotDiscard(unstaged ?? staged ?? []);
  ($("discard-all") as HTMLButtonElement).disabled = !!why;
  $("discard-all").title = why || (n ? `Discard ${plural(n, "file")}` : "Discard all changes");
  $("discard-n").textContent = n ? String(n) : "";
  $("stage-all").textContent = unstaged ? `Stage ${plural(unstaged.length, "file")}` : conflictCount() ? "Mark all resolved" : "Stage all changes";
  $("unstage-all").textContent = staged ? `Unstage ${plural(staged.length, "file")}` : "Unstage all changes";
  const mark = (list: string, path: string) => $(list).querySelector(`.file[data-path="${CSS.escape(path)}"]`)?.classList.add("sel");
  for (const list of ["unstaged", "staged"] as const) pickedFiles(list)?.forEach((f) => mark(list, f.path));
  if (open) mark(open.kind === "commit" ? "commit-files" : open.kind, open.f.path);
}

export const isConflict = (f: Change) => f.code === "U";
// a rebase or cherry-pick step whose changes are all already there
// an edit step is never empty: its commit is made, and a skip would drop it
export const emptyStep = () => !!opInfo && opInfo.state !== "merge" && !opInfo.editing && !status?.staged.length && !status?.unstaged.length;
export const conflictCount = () => status?.unstaged.filter(isConflict).length ?? 0;

/** "Rebasing feature onto main" for the operation in progress. */
export function opLine(): (Node | string)[] {
  const o = opInfo!, verb = { rebase: "Rebasing", merge: "Merging", "cherry-pick": "Cherry-picking", revert: "Reverting" }[o.state] ?? o.state;
  return [`${verb} `, h("b", { textContent: o.incoming }), ` ${o.state === "merge" ? "into" : "onto"} `, h("b", { textContent: o.current })];
}

const opTitle = () => [...opLine(), ...(opInfo!.step ? [` · commit ${opInfo!.step.replace("/", " of ")}`] : []), ...(opInfo!.editing ? [" · stopped to edit it"] : [])];

/** The WIP row while files are in conflict: an orange bar. */
export function conflictLine(): (Node | string)[] {
  const k = conflictCount();
  return [ico(ICONS.error), `${plural(k, "file conflict")} · `, ...opLine()];
}

export const amending = () => $("amend").classList.contains("on");

// set while a commit, Continue or Skip runs, its refresh included: a second click or Ctrl+Enter meanwhile would find nothing left to do
let committing = false;

/** On a working set, the branch the next commit goes to: the one picked last while the working set has it, or a new one until its first commit makes it; else the working set's first. */
export function commitTarget() {
  const picked = store(`commit-to:${repo}`) ?? "";
  // named with New branch… and not committed to yet: a branch deleted since is not made again
  const isNew = !!picked && store(`commit-to-new:${repo}`) === picked && !refs.refs.some((r) => r.name === `refs/heads/${picked}`);
  return setBranches.includes(picked) || isNew ? picked : (setBranches[0] ?? "");
}

/** The branches a working set commit may go to, and a new one. */
export function commitToMenu(e: MouseEvent) {
  const pick = (b: string) => (store(`commit-to:${repo}`, b), renderCommitBtn());
  const to = commitTarget();
  menuUnder(e, [
    ...setBranches.map((x): MenuItem => [`${x}${x === to ? "  ✓" : ""}`, () => pick(x)]),
    null,
    ["New branch…", () => askName("New branch name", "", (b) => (store(`commit-to-new:${repo}`, b), pick(b))), "Create a branch where the working set's branches start. Its first commit adds it to the working set."],
  ]);
}

export function renderCommitBtn() {
  // a working set commits to one of its branches, never on top of itself
  const onSet = onWorkingSet() && !opInfo, to = onSet ? commitTarget() : "";
  const amend = amending() && !onSet, staged = status?.staged.length ?? 0;
  const b = $("commit-btn") as HTMLButtonElement;
  countLeft(input("summary"), $("summary-n"));
  // an operation in progress commits through its Continue
  b.hidden = !!opInfo;
  $("amend").hidden = !!opInfo || onSet;
  $("commit-to").hidden = !onSet;
  if (onSet) label($("commit-to"), ICONS.branch, to), $("commit-to").insertAdjacentHTML("beforeend", svg(ICONS.caret));
  $("op-btns").hidden = !opInfo;
  if (opInfo) {
    const left = conflictCount(), c = $("op-continue");
    label(c, ICONS.check, opInfo.state === "merge" ? "Commit and merge" : "Continue");
    // git goes on from an edit step only with its changes staged
    const unstaged = opInfo.editing && !left && !!status?.unstaged.length;
    c.classList.toggle("off", committing || left > 0 || unstaged);
    c.title = left ? `Resolve the ${plural(left, "conflicted file")} first` : unstaged ? "Stage or discard the unstaged changes first" : emptyStep() ? "This step has nothing left to commit. Continue skips it." : opInfo.editing ? "Amend this commit with the staged changes and message, then continue the rebase" : "";
    $("op-skip").hidden = opInfo.state === "merge" || opInfo.editing;
  }
  b.disabled = committing || !input("summary").value.trim() || (!staged && !amend) || (onSet && !to);
  let text = `Commit changes to ${plural(staged, "file")}${onSet ? ` on ${to}` : ""}`;
  if (amend) text = "Amend previous commit";
  else if (!staged) text = "Stage files to commit";
  else if (onSet && !to) text = "Pick a branch to commit to";
  else if (b.disabled) text = "Type a summary to commit";
  label(b, amend ? ICONS.m : ICONS.commit, text);
}

export async function commit() {
  // Ctrl+Enter during an operation goes on with it, as its own button does
  if (opInfo) return $("op-continue").classList.contains("off") || $("op-continue").click();
  const to = onWorkingSet() ? commitTarget() : "", amend = amending() && !to;
  if (($("commit-btn") as HTMLButtonElement).disabled) return;
  if (await (to ? commitOp("commit-to", [to, getMsg()]) : commitOp(amend ? "amend" : "commit", getMsg()))) {
    // a new branch is made now
    if (to) store(`commit-to-new:${repo}`, "");
    $("amend").classList.remove("on");
    setMsg("");
    // back to the graph, where the commit landed; unsaved edits keep their diff open
    if (diffFile && !diffFile.dirty && !hist) closeDiff();
  }
}

/** git `op` run unless a commit, Continue or Skip still runs, its buttons off until it and its refresh are done: whether it ran and went through. */
export async function commitOp(op: string, arg: string | [string, string] = "") {
  if (committing) return false;
  committing = true;
  renderCommitBtn();
  const ok = await gitOp(op, arg).finally(() => (committing = false));
  renderCommitBtn();
  return ok;
}
