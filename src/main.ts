// Entry: wires the buttons and keys to the features, then reopens the tabs.
import { invoke } from "@tauri-apps/api/core";
import "@xterm/xterm/css/xterm.css";
import { Mode, backToPage, closeDiff, confirmDiscard, closeMerge, diffEditor, diffFile, editor, findInText, fitImages, goConflict, hist, histEd, histView, leaveHistory, leavingHistory, loadMerge, loadMonaco, merging, nextChange, openDiff, openDiffFile, openHistory, paintBlame, paintBlameBtn, pickAll, relayout, save, saveMerge, setFileView, setFontSize, setMode, setWordWrap, setSvgView, showRev, warmDiff } from "./diff";
import { rebaseKey } from "./rebase";
import { SORTS, allFiles, amending, commit, commitOp, commitToMenu, conflictCount, emptyStep, fileLists, filterFiles, foldAll, getMsg, openFile, paintFileOpts, paintRail, pathArg, pickedFiles, renderCommitBtn, renderPanel, setAllFiles, setMsg, showInList, stepPick } from "./panel";
import { $, ICONS, applyTheme, ask, closeDialog, closeMenus, copy, dismissToast, h, hideBanner, input, isInMenu, mod, onCtrlEnter, openUrl, pickDir, popup, say, store, svg, toast, warnNoGit } from "./ui";
import { closeFind, drawRows, findStep, findTyped, keepHeader, stepBack, laneBarScrolled, openFind, paintSelection, refsFit, scrollLanes, showRow, shown, trimReach, wheelLanes } from "./graph";
import { Change, Tab, active, addTab, autoFetch, cloneDialog, closeTab, fetchMinutes, gitOp, opInfo, newTabMenu, nextTab, openPicked, openRepo, openSettings, paintPull, paintStash, pull, pullMenu, push, refresh, renderTabHits, reopenTab, repo, restoreTabs, run, selection, stash, stashMenu, status, switchTab, tabs, undoMenu, undoRedo } from "./repo";
import { askIdentity, checkTools, checkUpdate, noIdentity } from "./settings";
import { terms, toggleTerm } from "./terminal";
import { closePr, followPrLink, loadPrs } from "./pr";

/** Up/Down walk the graph, or the files once Right opened one; Left goes back to the graph. */
// before anything draws: a light theme picked shows no dark frame first
applyTheme();

function arrow(key: string) {
  if (hist) return key === "ArrowUp" || key === "ArrowDown" ? showRev(hist.at + (key === "ArrowDown" ? 1 : -1)) : undefined;
  if (key === "ArrowLeft") return closeDiff();
  const down = key === "ArrowDown";
  const inFiles = !!openFile();
  // every file of the visible lists, folded folders included: moving onto one unfolds it
  const files = ["unstaged", "staged", "commit-files"]
    .filter((id) => $(id).offsetParent)
    .flatMap((id) => (fileLists.get($(id))?.order ?? []).map((f) => ({ id, f })));
  if (key === "ArrowRight") return inFiles || (files[0] && openListed(files[0].id, files[0].f));
  if (inFiles) {
    const open = openFile()!, id = open.kind === "commit" ? "commit-files" : open.kind;
    const next = files[files.findIndex((x) => x.id === id && x.f.path === open.f.path) + (down ? 1 : -1)];
    return next && openListed(next.id, next.f);
  }
  // the graph is under a pull request's page
  if (!$("pr").hidden) return;
  const i = shown.findIndex((c) => c.hash === selection.anchor);
  const next = shown[i < 0 ? 0 : i + (down ? 1 : -1)];
  if (!next) return;
  showRow(next.hash, "nearest");
  document.querySelector<HTMLElement>(`.row[data-hash="${next.hash}"]`)?.click();
}

function openListed(id: string, f: Change) {
  const row = showInList(id, f.path);
  // past the rows drawn: opened all the same
  if (!row) return fileLists.get($(id))?.open(f);
  row.click();
}

/** Drag `grip` to size `prop` of `box` (a height, or a column width variable), kept across runs. */
function resizer(grip: HTMLElement, box: HTMLElement, key: string, size: (m: PointerEvent) => number, prop = "height", unit = "px") {
  box.style.setProperty(prop, store(key) ?? "");
  grip.onpointerdown = (e) => {
    // else the drag selects the text it crosses
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    grip.classList.add("drag");
    grip.onpointermove = (m) => {
      box.style.setProperty(prop, `${size(m)}${unit}`);
      relayout();
    };
    grip.onpointerup = () => {
      grip.onpointermove = null;
      grip.classList.remove("drag");
      store(key, box.style.getPropertyValue(prop));
    };
  };
  // back to the default size
  grip.ondblclick = () => (box.style.removeProperty(prop), store(key, ""), relayout());
}

/* wiring */

document.querySelectorAll<HTMLElement>("[data-op]").forEach((b) => (b.onclick = () => (b.dataset.op === "push" ? push() : b.dataset.op === "pull" ? pull() : gitOp(b.dataset.op!))));
$("pull-mode").onclick = pullMenu;
$("pull").oncontextmenu = (e) => (e.preventDefault(), pullMenu(e));
paintPull();
$("stash").onclick = stash;
$("stash-mode").onclick = stashMenu;
$("stash").oncontextmenu = (e) => (e.preventDefault(), stashMenu(e));
paintStash();
addEventListener("focus", () => (autoFetch(), loadPrs()));
// every minute, a fetch once the Settings tab's interval has passed
setInterval(() => autoFetch(fetchMinutes() * 60_000), 60_000);
document.querySelectorAll<HTMLElement>("[data-mode]").forEach((b) => (b.onclick = () => setMode(b.dataset.mode as Mode)));
// Alt+H, I and S: by the letter; by the key's place for macOS's Option symbols, outside a field, where Option types them
const LAYOUT_LETTERS: Record<string, Mode> = { h: "hunk", i: "inline", s: "split" };
const LAYOUT_PLACES: Record<string, Mode> = { KeyH: "hunk", KeyI: "inline", KeyS: "split" };
const layoutKey = (e: KeyboardEvent): Mode | undefined =>
  LAYOUT_LETTERS[e.key.toLowerCase()] ?? ((e.target as HTMLElement).closest?.("input, textarea, [contenteditable]") ? undefined : LAYOUT_PLACES[e.code]);
document.querySelectorAll<HTMLElement>("[data-dview]").forEach((b) => (b.onclick = () => setFileView(b.dataset.dview === "file")));
document.querySelectorAll<HTMLElement>("[data-svg]").forEach((b) => (b.onclick = () => setSvgView(b.dataset.svg!)));
$("new-tab").onclick = addTab;
$("new-tab").oncontextmenu = (e) => popup(e, newTabMenu());
// macOS draws its window buttons over the tab bar (titleBarStyle Overlay, in tauri.conf.json): room kept for them, the bar's empty space drags the window
if (navigator.userAgent.includes("Mac")) {
  document.body.classList.add("mac-title");
  $("tabs").dataset.tauriDragRegion = "";
}
// past their narrowest, tabs scroll sideways under the wheel
$("tablist").onwheel = (e) => ($("tablist").scrollLeft += e.deltaY + e.deltaX);
$("graph").addEventListener("scroll", () => drawRows(), { passive: true });
window.addEventListener("resize", () => drawRows());
$("tab-find").onclick = () => {
  $("tab-search").hidden = !$("tab-search").hidden;
  input("tab-q").value = "";
  renderTabHits();
  input("tab-q").focus();
};
$("tab-q").oninput = renderTabHits;
// where the last press began: a text selection dragged out of a field clicks where it is let go
let pressedOn: Element | null = null;
addEventListener("pointerdown", (e) => (pressedOn = e.target as Element), true);
// a click on the dimmed backdrop closes it: pressed there too
$("dialog").onclick = (e) => {
  if (e.target === $("dialog") && pressedOn === $("dialog")) closeDialog();
};
$("tab-q").onkeydown = (e) => {
  if (e.key === "Enter") $("tab-hits").querySelector<HTMLElement>(".tab-hit")?.click();
};
$("find-q").oninput = findTyped;
$("find-q").onkeydown = (e) => {
  if (e.key === "Enter") findStep(e.shiftKey ? -1 : 1);
};
$("find-prev").onclick = () => findStep(-1);
$("find-next").onclick = () => findStep(1);
$("find-close").onclick = closeFind;
$("find-open").onclick = openFind;
document.querySelectorAll<HTMLInputElement>(".file-filter").forEach((f) => (f.oninput = () => filterFiles(f.value)));
$("stage-all").onclick = () => {
  const files = pickedFiles("unstaged");
  gitOp(files ? "stage" : conflictCount() ? "resolve-all" : "stage-all", files ? pathArg(files) : "");
};
$("op-continue").onclick = () => {
  // git refuses to continue an empty step and says to skip it
  if (emptyStep()) return commitOp("skip");
  // a rebase step keeps its own message unless reworded
  const msg = getMsg().trim(), keep = opInfo?.state !== "merge" && msg === opInfo?.message.trim();
  commitOp("continue", keep ? "" : msg);
};
$("op-skip").onclick = () => commitOp("skip");
$("op-abort").onclick = () => ask(`Abort the ${opInfo?.state}? Everything it did so far will be undone.`, "Abort").then((ok) => ok && gitOp("abort"));
$("opstate").onclick = () => {
  selection.stash = null;
  selection.hashes = [(selection.anchor = "WIP")];
  paintSelection();
  showRow("WIP", "nearest");
  renderPanel();
};
$("m-close").onclick = () => closeMerge();
$("m-save").onclick = () => saveMerge();
$("m-reset").onclick = () => merging && loadMerge();
$("m-prev").onclick = () => merging && goConflict(merging.at - 1);
$("m-next").onclick = () => merging && goConflict(merging.at + 1);
input("m-all-a").onchange = () => pickAll("a");
input("m-all-b").onchange = () => pickAll("b");
$("discard-all").onclick = () => {
  const files = pickedFiles("unstaged"), staged = pickedFiles("staged");
  if (files || staged) return confirmDiscard((files ?? staged)!, !!staged);
  ask("Discard ALL changes: staged, unstaged and untracked files? This cannot be undone.", "Discard all").then((ok) => ok && gitOp("discard-all"));
};
$("unstage-all").onclick = () => {
  const files = pickedFiles("staged");
  gitOp(files ? "unstage" : "unstage-all", files ? pathArg(files) : "");
};
$("commit-btn").onclick = commit;
$("commit-to").onclick = commitToMenu;
// the staged file's changes in the working tree, from its diff's bar
$("diff-also").onclick = () => {
  const f = status?.unstaged.find((x) => x.path === diffFile?.f.path);
  if (f) openListed("unstaged", f);
};
onCtrlEnter([$("summary"), $("desc")], commit);
$("summary").oninput = renderCommitBtn;
$("amend").onclick = async () => {
  $("amend").classList.toggle("on");
  renderCommitBtn();
  if (!amending() || getMsg()) return;
  const info = await run<{ message: string }>("commit_info", { hash: "HEAD", parent: "" }).catch(() => null);
  if (info) setMsg(info.message);
};
$("term-btn").onclick = () => toggleTerm();
$("term-close").onclick = () => toggleTerm(false);
$("undo").onclick = () => undoRedo(true);
$("redo").onclick = () => undoRedo(false);
$("undo").oncontextmenu = (e) => undoMenu(e, true);
$("redo").oncontextmenu = (e) => undoMenu(e, false);
// one switch for both panels: the commit's files or the repository's
document.querySelectorAll<HTMLElement>(".all-files").forEach((b) => (b.onclick = () => setAllFiles(!allFiles())));
document.querySelectorAll<HTMLElement>("[data-files]").forEach(
  (b) =>
    (b.onclick = () => {
      store("files-view", b.dataset.files!);
      paintFileOpts();
      renderPanel();
    }),
);
document.querySelectorAll<HTMLElement>(".files-opts .sort").forEach(
  (b) =>
    (b.onclick = () => {
      const keys = Object.keys(SORTS);
      store("files-sort", keys[(keys.indexOf(store("files-sort") ?? "") + 1) % keys.length]);
      paintFileOpts();
      renderPanel();
    }),
);
document.querySelectorAll<HTMLElement>(".tree-all").forEach((b) => (b.onclick = () => foldAll(!!b.dataset.open)));
paintFileOpts();
resizer($("term-grip"), $("term"), "term-height", (m) =>
  Math.min($("center").clientHeight - 120, Math.max(80, $("term").getBoundingClientRect().bottom - m.clientY)),
);
// the unstaged list's share of the two lists' height, 1 for half
resizer($("files-grip"), $("wip"), "unstaged-share", (m) => {
  const u = $("unstaged").getBoundingClientRect(), both = u.height + $("staged").clientHeight;
  return (2 * Math.min(both - 60, Math.max(60, m.clientY - u.top))) / both;
}, "--unstaged-share", "");
resizer($("commit-grip"), $("commit-msg"), "msg-height", (m) => Math.min(innerHeight * 0.6, Math.max(60, m.clientY - $("commit-msg").getBoundingClientRect().top)));
export const main = document.querySelector("main")!;
// the commit messages keep this many px of the graph, whatever the columns before them are dragged to
const MIN_SUBJECT = 200;
const [refsHead, graphHead] = [$("refs-grip").parentElement!, $("graph-grip").parentElement!];
// column `col` at most as wide as leaves the commit messages MIN_SUBJECT px
const roomFor = (col: HTMLElement) => $("graph").clientWidth - MIN_SUBJECT - (col === refsHead ? graphHead : refsHead).getBoundingClientRect().width;
// measured once a drag
let refsFitW = 0;
$("refs-grip").addEventListener("pointerdown", () => (refsFitW = refsFit()));
// no narrower than its title, no wider than the longest label
resizer($("refs-grip"), $("graph"), "refs-width", (m) => Math.max(110, Math.min(m.clientX - refsHead.getBoundingClientRect().left, refsFitW, roomFor(refsHead))), "--refs-w");
resizer($("graph-grip"), $("graph"), "graph-width", (m) => Math.max(64, Math.min(m.clientX - graphHead.getBoundingClientRect().left, roomFor(graphHead))), "--graph-max");
// dragged or redrawn, the column keeps its lanes' scroll in range and its fades right
new ResizeObserver(() => scrollLanes()).observe($("graph-grip").parentElement!);
$("graph").onwheel = wheelLanes;
$("lane-bar").onscroll = laneBarScrolled;
// the width of the sidebar's rows: its scrollbar, while it shows, widens it past the pointer
resizer($("sidebar-grip"), main, "sidebar-width", (m) => Math.min(480, Math.max(160, m.clientX - (parseFloat(getComputedStyle(main).getPropertyValue("--side-bar")) || 0))), "--sidebar-w");
// the sidebar widens by its scrollbar while it shows one, its rows keeping their width: they are redrawn, folded, cut by a filter, or the sidebar resized
const sideScrolls = () => main.classList.toggle("side-scrolls", $("sidebar").scrollHeight > $("sidebar").clientHeight);
new MutationObserver(sideScrolls).observe($("sidebar"), { childList: true, subtree: true, attributes: true, attributeFilter: ["open", "style"] });
new ResizeObserver(sideScrolls).observe($("sidebar"));
// the folded sidebar slides open over the diff while the pointer rests on it, or at once on a click; its rows stay until it is folded back
let peeking = 0;
const peek = (on: boolean) => (clearTimeout(peeking), $("sidebar").classList.toggle("open", on), on && $("sidebar").classList.add("peek"));
$("sidebar").onmouseenter = () => (peeking = setTimeout(() => peek(true), 250));
// out through the window's left edge, onto the frame a maximized window keeps there, the pointer still means the rail: what it is over next closes the peek
$("sidebar").onmouseleave = (e) => e.clientX < 1 || peek(false);
document.addEventListener("mouseover", (e) => $("sidebar").classList.contains("open") && !$("sidebar").contains(e.target as Node) && peek(false));
$("sidebar").ontransitionend = (e) => e.target === $("sidebar") && e.propertyName === "width" && !$("sidebar").classList.contains("open") && $("sidebar").classList.remove("peek");
$("sidebar").addEventListener("click", (e) => main.classList.contains("rail") && !$("sidebar").classList.contains("open") && (e.preventDefault(), e.stopPropagation(), peek(true)), true);
// a section folded or unfolded keeps its header under the pointer
$("sidebar").addEventListener("click", (e) => {
  const d = (e.target as Element).closest("#sidebar summary")?.parentElement;
  if (!(d instanceof HTMLDetailsElement)) return;
  e.preventDefault();
  keepHeader(d.dataset.key ?? "", () => (d.open = !d.open));
});
$("sidebar").addEventListener("scroll", trimReach);
// the text zoomed by steps from the diff's bar, the history's too: off 100% the button says how much
const ZOOMS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
// greyed: a preview shows, no text
const zoomShown = () => !!$("zoom").offsetParent && !$("zoom").classList.contains("off");
function zoom(to: number) {
  const pct = `${Math.round(to * 100)}%`;
  store("zoom", String(to));
  setFontSize(13 * to);
  $("zoom").title = `Text zoom ${pct}`;
  $("zoom").querySelector("svg")!.outerHTML = svg(to < 1 ? ICONS.zoomOut : ICONS.zoomIn);
  $("zoom-n").textContent = to === 1 ? "" : pct;
  $("zoom-at").textContent = pct;
  // the button may have widened: its bubble follows
  if (!$("zoom-pop").hidden) showZoom();
}
const zoomBy = (by: number, at = ZOOMS.indexOf(Number(store("zoom") ?? 1))) => zoom(ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, (at < 0 ? 5 : at) + by))]);
/** The bubble under the button, until a click elsewhere. */
function showZoom() {
  const p = $("zoom-pop"), at = $("zoom").getBoundingClientRect();
  p.hidden = false;
  p.style.left = `${Math.min(at.right, innerWidth - 4) - p.offsetWidth}px`;
  p.style.top = `${at.bottom + 4}px`;
}
const hideZoom = () => ($("zoom-pop").hidden = true);
zoom(Number(store("zoom") ?? 1) || 1);
// long lines wrapped in the diff and the history, Alt+Z as in code editors
const wrap = (on: boolean) => (store("word-wrap", on ? "on" : "off"), $("wrap").classList.toggle("on", on), setWordWrap(on));
wrap(store("word-wrap") === "on");
$("wrap").onclick = () => wrap(!$("wrap").classList.contains("on"));
// the sidebar folded beside an open file or merge, or kept open: the text nearer the middle on a wide window
const foldButtons = document.querySelectorAll<HTMLElement>(".fold-sidebar");
const foldSidebar = (on: boolean) => (store("fold-sidebar", on ? "on" : "off"), foldButtons.forEach((b) => b.classList.toggle("on", on)), paintRail());
const flipFold = () => foldSidebar(!foldButtons[0].classList.contains("on"));
foldSidebar(store("fold-sidebar") !== "off");
foldButtons.forEach((b) => (b.onclick = flipFold));
$("zoom").onclick = () => zoomShown() && ($("zoom-pop").hidden ? showZoom() : hideZoom());
$("zoom-in").onclick = () => zoomBy(1);
$("zoom-out").onclick = () => zoomBy(-1);
$("zoom-reset").onclick = () => (zoom(1), hideZoom());
addEventListener("pointerdown", (e) => !(e.target as HTMLElement).closest("#zoom-pop, #zoom") && hideZoom(), true);
// Ctrl+wheel over the text too, a step a notch: a touchpad's pinch sends many small ones
let pinched = 0;
addEventListener("wheel", (e) => {
  if (!mod(e) || !zoomShown() || !(e.target as HTMLElement).closest?.("#diff-editor, #diff-file, #hist-file")) return;
  e.preventDefault();
  e.stopPropagation();
  if (Math.abs((pinched += e.deltaY)) < 50) return;
  zoomBy(pinched < 0 ? 1 : -1);
  pinched = 0;
}, { capture: true, passive: false });
resizer($("details-grip"), main, "details-width", (m) => Math.min(innerWidth * 0.5, Math.max(300, innerWidth - m.clientX)), "--details-w");
new ResizeObserver(() => terms.get(tabs[active])?.fit.fit()).observe($("term"));

// the file view Back closed, in its tab: Forward opens it again from the graph
let ahead: { tab: Tab; open: () => unknown } | null = null;
const viewOpen = () => !!hist || !$("diff").hidden || !!merging || !$("pr").hidden;

/** Out of the file history, back to the diff it came from; Forward opens the history again. */
async function backFromHistory() {
  const tab = tabs[active], path = hist?.path, c = hist?.c;
  await leaveHistory();
  // back on the graph only: from its diff, Forward is no way back into it
  if (path && !viewOpen()) ahead = { tab, open: () => openHistory(path, c) };
  paintNav();
}

/** Out of the diff, back to the graph; Forward opens it again, a working tree file only while it still has its changes. */
async function backFromDiff() {
  const tab = tabs[active], was = diffFile;
  await closeDiff();
  // unsaved edits kept
  if (diffFile || !was) return;
  const { kind, f, c } = was;
  ahead = {
    tab,
    open: () => {
      const now = kind === "commit" ? f : status?.[kind].find((x) => x.path === f.path);
      return now ? openDiff(kind, now, c) : say(`${f.path} has no ${kind} changes left`, true);
    },
  };
  paintNav();
}

/** Back one screen: out of a file's history to its diff, from a file a page's link opened to that page, out of a diff, a merge or a pull request to the graph, out of a worktree or a submodule to its parent. */
async function goBack() {
  if (hist || leavingHistory) await backFromHistory();
  else if (!$("diff").hidden) {
    if (!(await backToPage())) await backFromDiff();
  }
  else if (merging) await closeMerge();
  else if (!$("pr").hidden) closePr();
  else if (tabs[active].parent) await stepBack();
  paintNav();
}

/** Forward to the view Back closed, from the graph of its tab. */
function goForward() {
  // a tab still loading has no status to find a working tree file in
  if (!ahead || ahead.tab !== tabs[active] || viewOpen() || !status) return;
  const { open } = ahead;
  ahead = null;
  open();
  paintNav();
}

/** The arrows greyed where they lead nowhere. */
function paintNav() {
  $("nav-back").classList.toggle("off", !viewOpen() && !tabs[active]?.parent);
  $("nav-forward").classList.toggle("off", !ahead || ahead.tab !== tabs[active] || viewOpen());
}
$("nav-back").onclick = () => goBack();
$("nav-forward").onclick = () => goForward();
// a view opening or closing, a tab switched: the arrows follow; any view opened is the way forward now
const navWatch = new MutationObserver(() => {
  if (viewOpen()) ahead = null;
  paintNav();
});
for (const id of ["diff", "hist", "pr", "merge"]) navWatch.observe($(id), { attributes: true, attributeFilter: ["hidden"] });
navWatch.observe($("tablist"), { childList: true });
// a mouse's side buttons, as in a browser
addEventListener("mouseup", (e) => {
  // a dialog's answer acts on the view it was asked in
  if (!$("dialog").hidden || (e.button !== 3 && e.button !== 4)) return;
  e.preventDefault();
  if (e.button === 3) goBack();
  else goForward();
});
$("diff-close").onclick = () => backFromDiff();
$("diff-history").onclick = () => diffFile && openHistory(diffFile.f.path, diffFile.c);
$("hist-close").onclick = () => backFromHistory();
document.querySelectorAll<HTMLElement>("[data-hview]").forEach((b) => (b.onclick = () => histView(b.dataset.hview!)));
histView(store("hist-view") ?? "file");
resizer($("hist-grip"), $("hist"), "hist-width", (m) => Math.min(innerWidth * 0.6, Math.max(220, m.clientX - $("hist").getBoundingClientRect().left)), "--hist-list-w");
$("hist-blame").onclick = () => {
  if (store("hist-view") === "diff") return;
  store("hist-blame", store("hist-blame") === "on" ? "off" : "on");
  paintBlameBtn();
  if (hist && histEd?.getModel()) paintBlame();
};
$("prev-change").onclick = () => diffFile && editor().goToDiff("previous");
$("next-change").onclick = nextChange;
$("pr-close").onclick = () => closePr();
$("pr-page").onclick = $("pr-page").onauxclick = followPrLink;
$("diff-open").onclick = openDiffFile;
$("diff-save").onclick = () => save().then(refresh);
$("open-repo").onclick = openPicked;
$("settings-btn").onclick = $("settings-home").onclick = openSettings;
$("m-sync").classList.toggle("on", store("merge-sync") !== "off");
$("m-sync").onclick = () => store("merge-sync", $("m-sync").classList.toggle("on") ? "on" : "off");
$("init-repo").onclick = async () => {
  const p = await pickDir("Select a folder for the new repository");
  if (!p) return;
  try {
    await invoke("init", { path: p });
    await openRepo(p);
  } catch (e) {
    say(String(e), true);
  }
};
$("clone-btn").onclick = cloneDialog;
$("guide-home").onclick = () => openUrl("https://jean-roland.github.io/git-krill/guide.html");
addEventListener("focus", refresh);
// a page or a text focused takes the keys, a script-less frame passing none on, a text its arrows and Ctrl ones: its edge lit, and said, until a click outside it
const paintKeysIn = () => {
  const side = document.activeElement?.closest(".img-side, #diff-editor, #diff-file, #hist-file");
  document.querySelectorAll(".keys-in").forEach((s) => s !== side && s.classList.remove("keys-in"));
  side?.classList.add("keys-in");
};
addEventListener("focusin", paintKeysIn);
addEventListener("focusout", paintKeysIn);
// a click from one page to the other tells the window nothing: looked up again while the window is away
let keysWatch = 0;
addEventListener("blur", () => (paintKeysIn(), clearInterval(keysWatch), (keysWatch = setInterval(paintKeysIn, 200))));
addEventListener("focus", () => (clearInterval(keysWatch), paintKeysIn()));
// a click outside the menus closes them before any handler keeps the click to itself, as the sidebar's + does
addEventListener(
  "click",
  (e) => {
    const pressed = pressedOn;
    // a later click from a key or a script has no press of its own: forgotten once this click is through, the dialog's backdrop read it
    setTimeout(() => (pressedOn = null));
    // a press in a menu, dragged out (a text selection in its name box), keeps it
    if (!isInMenu(e.target as Element) && !isInMenu(pressed)) closeMenus();
  },
  true,
);
// a click in a menu closes it, unless its handler keeps the click: a picker stays open
addEventListener("click", (e) => {
  if ((e.target as Element).closest("#menu, #submenu")) closeMenus();
});
// any press outside closes the tab search, even one a button keeps to itself: its list would be stale
addEventListener("pointerdown", (e) => !(e.target as HTMLElement).closest("#tab-search, #tab-find") && ($("tab-search").hidden = true), true);
// WebKit's Reload/Back menu means nothing here; inputs and Monaco keep theirs
addEventListener("contextmenu", (e) => !(e.target as HTMLElement).closest("input, textarea, #diff-editor") && e.preventDefault());
addEventListener("keydown", (e) => {
  // a dialog's answer acts on the tab it was asked in: no leaving it meanwhile
  const key = e.key.toLowerCase(), asking = !$("dialog").hidden;
  if (e.ctrlKey && e.code === "Backquote") (e.preventDefault(), toggleTerm());
  // GTK turns Shift+Tab into ISO_Left_Tab: the physical key is the sure one
  // by the key's place too: Ctrl+0 is Ctrl+à on AZERTY
  else if (mod(e) && zoomShown() && (key === "=" || key === "+" || e.code === "NumpadAdd")) (e.preventDefault(), zoomBy(1));
  else if (mod(e) && zoomShown() && (key === "-" || e.code === "NumpadSubtract")) (e.preventDefault(), zoomBy(-1));
  else if (mod(e) && zoomShown() && (e.code === "Digit0" || e.code === "Numpad0")) (e.preventDefault(), zoom(1));
  else if (e.ctrlKey && e.code === "Tab") (e.preventDefault(), asking || switchTab(nextTab(e.shiftKey ? -1 : 1)));
  // the shell owns every other key
  else if ((e.target as HTMLElement).closest?.("#term")) return;
  // back from a worktree or a submodule to its repository, from anywhere but the shell
  // in a field or the editor, Alt+arrows move the caret (Option+arrows by word on macOS)
  else if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight") && !asking && !(e.target as HTMLElement).closest?.("input, textarea")) {
    e.preventDefault();
    if (e.key === "ArrowLeft") goBack();
    else goForward();
  }
  // Option+Z and Option+P type Ω and π on macOS: matched by the key's place too
  else if (e.altKey && !mod(e) && (key === "z" || e.code === "KeyZ") && $("wrap").offsetParent) (e.preventDefault(), $("wrap").click());
  // text or preview, hex or symbols: the half of the switch not lit
  else if (e.altKey && !mod(e) && !asking && (key === "p" || e.code === "KeyP") && $("svg-view").offsetParent) (e.preventDefault(), $("svg-view").querySelector<HTMLElement>("[data-svg]:not(.on)")?.click());
  // File or Diff, the half of the switch not lit; Option+F types ƒ on macOS
  else if (e.altKey && !mod(e) && !asking && (key === "f" || e.code === "KeyF") && $("diff-view").offsetParent) (e.preventDefault(), $("diff-view").querySelector<HTMLElement>("[data-dview]:not(.on)")?.click());
  else if (mod(e) && !e.altKey && !e.shiftKey && key === "b" && [...foldButtons].some((b) => b.offsetParent)) (e.preventDefault(), flipFold());
  else if (e.altKey && !mod(e) && !asking && layoutKey(e) && document.querySelector<HTMLElement>(`[data-mode="${layoutKey(e)}"]:not(.off)`)?.offsetParent) (e.preventDefault(), setMode(layoutKey(e)!));
  // the rebase plan's keys, unless a dialog, a menu, a diff over it or a field has them
  else if ($("dialog").hidden && $("menu").hidden && $("diff").hidden && !(e.target as HTMLElement).closest?.("select, input, textarea") && rebaseKey(e)) e.preventDefault();
  else if (e.key === "F5") (e.preventDefault(), refresh());
  else if (mod(e) && e.shiftKey && key === "t") (e.preventDefault(), asking || reopenTab());
  else if (mod(e) && key === "t") (e.preventDefault(), asking || addTab());
  else if (mod(e) && key === "o") (e.preventDefault(), asking || openPicked());
  else if (mod(e) && key === "n") (e.preventDefault(), asking || cloneDialog());
  else if (mod(e) && key === "i") (e.preventDefault(), asking || $("init-repo").click());
  else if (mod(e) && key === "w") (e.preventDefault(), asking || closeTab(active));
  // fields and buttons answer Enter themselves: elsewhere in a dialog it means its main action
  else if (e.key === "Enter" && !$("dialog").hidden && !(e.target as HTMLElement).closest?.("input, textarea, button, select"))
    (e.preventDefault(), $("dialog").querySelector<HTMLElement>("button.primary")?.click());
  // the open diff's changes, from anywhere but a field or a text being edited; a greyed arrow says why
  else if (!mod(e) && !e.altKey && (key === "p" || key === "n") && diffFile && !$("diff").hidden && $("dialog").hidden && !(e.target as HTMLElement).closest?.(`input:not([type=checkbox]), textarea, #merge, #hist-file${diffFile.kind === "unstaged" && diffFile.mod.exists && !diffFile.shown ? ", #diff-editor" : ""}`))
    (e.preventDefault(), $(key === "n" ? "next-change" : "prev-change").click());
  else if (e.key === "Escape") {
    if (!$("zoom-pop").hidden) hideZoom();
    else if (!$("menu").hidden) closeMenus();
    else if (!$("banner").hidden) hideBanner();
    else if (!$("dialog").hidden) closeDialog();
    else if (!$("tab-search").hidden) $("tab-search").hidden = true;
    else if (!$("find").hidden && !openFile()) closeFind();
    else if (hist || leavingHistory) backFromHistory();
    else if (!$("diff").hidden) backFromDiff();
    else if (merging) closeMerge();
    else if (!$("pr").hidden) closePr();
    else if (dismissToast()) e.preventDefault();
    // nothing left open: the graph itself steps back out of a worktree or a submodule
    else if (tabs[active].parent && !(e.target as HTMLElement).closest?.("input, textarea")) stepBack();
  } else if ((e.target as HTMLElement).closest?.("input:not([type=checkbox]), textarea, #diff-editor, #merge, #hist-file") || !repo) return;
  // a text on screen is searched, not the commits the diff hides
  else if (mod(e) && key === "f") (e.preventDefault(), findInText() || openFind());
  else if (mod(e) && key === "z") (e.preventDefault(), undoRedo(!e.shiftKey));
  else if (mod(e) && key === "y") (e.preventDefault(), undoRedo(false));
  else if (e.key.startsWith("Arrow") && !mod(e) && !e.altKey && !e.shiftKey) (e.preventDefault(), arrow(e.key));
  // Shift+Down/Up grow or shrink a WIP list's pick, the file reached opened
  else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && e.shiftKey && !mod(e) && !e.altKey && stepPick(e.key === "ArrowDown")) e.preventDefault();
  // a focused button or box keeps its Space
  else if (e.key === " " && !mod(e) && $("dialog").hidden && !(e.target as HTMLElement).closest?.("button, select, input, label") && fitImages()) e.preventDefault();
});

// Monaco and its diff worker warmed up under the splash: a cold first diff took ~0.5 s, and a file opened during the warm-up drew wrong
const restored = restoreTabs(loadMonaco().then(() => (diffEditor ? undefined : warmDiff())).catch(() => {}));
// a newer release said once the window is up
restored.then(checkUpdate, () => {});
// the last run ended on a panic: what it said, once, to copy into a report
invoke<string>("last_crash").then((text) => {
  if (!text) return;
  const t = toast("Git Krill closed unexpectedly last time", `${text}\nCopy it into a bug report.`, "err");
  t.el.querySelector(".t-body")!.append(h("div", { className: "t-actions" }, h("button", { textContent: "Copy", onclick: () => copy(text) })));
}, () => {});
// once a run, as soon as it starts: git missing is said before any repository fails on it
checkTools().then(async (t) => {
  if (!t.git) return warnNoGit(t.gitHelp);
  // a commit needs the name and the email, as the tab it opens on reads them
  if (await restored.then(noIdentity)) askIdentity();
}, () => {});
