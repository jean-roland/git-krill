// DOM and store helpers, icons, avatars, menus, dialogs, toasts: no app state.
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { sprite, unwrapHints } from "./core.js";

// null draws a separator
// an entry with items opens them beside it on hover
// a title heads the menu with what its items act on, so they need not name it
// a null action greys the entry out
// an action, a submenu, or null for one greyed out, its tooltip saying why; an icon before its label, or where its label says {icon}
// [label, action or submenu (null: greyed), why, icon path, swatch color]
export type MenuItem = [string, (() => unknown) | MenuItem[] | null, string?, string?, string?] | { title: string; icon: string } | null;
// a picker's names, the reason to grey each ("" for none) and the menu items under them, all asked again at each paint; `pick` gets the one picked.
// group: the heading of the names a name sits with, in order ("" for none); tip: a name's tooltip, which the filter reads too
export type Picks = { names: () => string[]; why: (name: string) => string; foot: () => MenuItem[]; pick: (name: string, row?: HTMLElement) => unknown; group?: (name: string) => string; tip?: (name: string) => string };
export const COLORS = ["#46b1ab", "#5d88d9", "#9c5dd9", "#5bc78e", "#d9ba5d", "#d95d96", "#d97d5d", "#d95d72"];
export const ICONS: Record<string, string> = {
  external: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
  settings: "M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4",
  m: "M4 20h4L19 9l-4-4L4 16z",
  pause: "M9 5v14M15 5v14",
  a: "M12 5v14M5 12h14",
  d: "M5 12h14",
  r: "M5 12h14m-5-5 5 5-5 5",
  u: "M12 5v9m0 4v1",
  local: "M4 6h16v10H4zM2 19h20",
  remote: "M7 18a4.5 4.5 0 0 1-.5-9A6 6 0 0 1 18 9a4.5 4.5 0 0 1 .5 9z",
  gone: "M7 18a4.5 4.5 0 0 1-.5-9A6 6 0 0 1 18 9a4.5 4.5 0 0 1 .5 9zM3 3l18 18",
  tag: "M3 12V4h8l10 10-8 8zM7.5 8.5h.01",
  check: "M5 12l5 5L20 7",
  trash: "M4 7h16M10 11v6M14 11v6M5 7l1 13h12l1-13M9 7V4h6v3",
  // two chevrons pressing together
  squash: "m7 20 5-5 5 5M7 4l5 5 5-5",
  search: "M4 6h16M4 12h7M4 18h7M17 18a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zm2.5-1 2.5 2.5",
  // centred on a half pixel at 16 px: its rim shades evenly
  zoomIn: "M11.25 18.75a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15zm5.33-2.17L21 21M11.25 8.25v6M8.25 11.25h6",
  zoomOut: "M11.25 18.75a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15zm5.33-2.17L21 21M8.25 11.25h6",
  wrap: "M4 6h16M4 12h13.5a3 3 0 0 1 0 6H13m2-2-2 2 2 2M4 18h5",
  commit: "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v6M12 16v6",
  file: "M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5",
  branch: "M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9",
  stash: "M3 4h18v4H3zM5 8v12h14V8M10 12h4",
  worktree: "M8 19a4 4 0 0 1-2.24-7.32A3.5 3.5 0 0 1 9 6.03V6a3 3 0 1 1 6 0v.04a3.5 3.5 0 0 1 3.24 5.65A4 4 0 0 1 16 19zM12 19v3",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zm10-3a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  info: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 16v-4M12 8h.01",
  error: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM15 9l-6 6M9 9l6 6",
  ok: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM8 12l3 3 5-6",
  egg: "M12 3C8.7 3 5.5 8.6 5.5 13a6.5 6.5 0 0 0 13 0C18.5 8.6 15.3 3 12 3zM6 12.5l2 1.5 2-1.5 2 1.5 2-1.5 2 1.5 2-1.5",
  folder: "M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z",
  folderOpen: "M3 18.5v-12A1.5 1.5 0 0 1 4.5 5H9l2 2.5h7A1.5 1.5 0 0 1 19.5 9v1.5M3 18.5l2.6-7A1.5 1.5 0 0 1 7 10.5h14l-2.8 8.5a1.5 1.5 0 0 1-1.4 1H4.5A1.5 1.5 0 0 1 3 18.5z",
  globe: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM2 12h20M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20z",
  home: "M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM9 22V12h6v10",
  // a folder of the workspace's projects: as tall as the repo icon on the rows under it
  projects: "M2 5a2 2 0 0 1 2-2h5l2.5 3H20a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z",
  repo: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z",
  close: "M6 6l12 12M18 6 6 18",
  up: "M12 19V5m-6 6 6-6 6 6",
  down: "M12 5v14m-6-6 6 6 6-6",
  caret: "m6 9 6 6 6-6",
  // in from the right, then down into the commit below
  into: "M20 6H9v13m-4-4 4 4 4-4",
  load: "M12 3v12m-5-5 5 5 5-5M5 21h14",
  skip: "M5 5l10 7-10 7zM19 5v14",
  save: "M5 3h11l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM7 3v5h8V3M7 21v-7h10v7",
  submodule: "M12 3l9 4.5-9 4.5-9-4.5zM3 12l9 4.5 9-4.5M3 16.5l9 4.5 9-4.5",
  sync: "M21 12a9 9 0 0 1-15.4 6.4L3 16M3 12a9 9 0 0 1 15.4-6.4L21 8M3 21v-5h5M21 3v5h-5",
  warn: "M12 3 2 21h20zM12 10v5M12 18h.01",
  comment: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
  pr: "M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM13 6h3a2 2 0 0 1 2 2v7M6 9v12",
  dot: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  locate: "M12 2v4M12 18v4M2 12h4M18 12h4M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z",
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0",
  eyeOff: "M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.1 4M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7a10 10 0 0 0 5.4-1.6",
};
export const colorIndex = (s: string) => [...s].reduce((a, ch) => a + ch.charCodeAt(0), 0) % COLORS.length;
// each author's sprite is one <symbol> in #sprites, which every avatar of theirs uses: a light sprite on a dark disc of a neighbouring hue, the disc a cell wider all round
const spriteIds = new Map<string, string>();
export function spriteId(name: string) {
  let id = spriteIds.get(name);
  if (id) return id;
  spriteIds.set(name, (id = `av-${spriteIds.size}`));
  const { cells, hue } = sprite(name);
  const d = cells.flatMap((row, r) => row.map((on, c) => (on ? `M${c + 1} ${r + 1}h1v1h-1z` : ""))).join("");
  $("sprites").insertAdjacentHTML(
    "beforeend",
    `<symbol id="${id}" viewBox="-1 -1 11 11"><circle cx="4.5" cy="4.5" r="5.5" style="fill: hsl(${hue + 40} 70% var(--avatar-disc-l))"/><path d="${d}" fill="hsl(${hue},75%,72%)"/></symbol>`,
  );
  return id;
}
export const avatarSvg = (name: string, cls = "") => `<svg class="${cls}" viewBox="0 0 9 9"><use href="#${spriteId(name)}"/></svg>`;
export const esc = (s: string) => s.replace(/[<>&"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
const two = (n: number) => String(n).padStart(2, "0");
// year first and 24 h whatever the locale: every date is as wide
export const dateText = (t: number, d = new Date(t * 1000)) => `${d.getFullYear()}/${two(d.getMonth() + 1)}/${two(d.getDate())}`;
export const dateTimeText = (t: number, d = new Date(t * 1000)) => `${dateText(t)} ${two(d.getHours())}:${two(d.getMinutes())}`;

export const $ = (id: string) => document.getElementById(id)!;
export const input = (id: string) => $(id) as HTMLInputElement;
// Windows paths may come with either separator
export const basename = (p: string) => p.split(/[\\/]/).pop() || p;
// Ctrl, or Cmd on macOS
export const mod = (e: KeyboardEvent | MouseEvent) => e.ctrlKey || e.metaKey;

/** `redraw` run, the field typed in before it focused again a frame later: a redraw that moves it drops its focus, and a view zone shows only once Monaco renders. */
export function keepingFocus(redraw: () => void) {
  const typing = document.activeElement;
  redraw();
  if (typing instanceof HTMLTextAreaElement || typing instanceof HTMLInputElement) requestAnimationFrame(() => typing.isConnected && typing !== document.activeElement && typing.focus());
}
// names like WORKTREE stay whole
export const short = (hash: string) => (/^[0-9a-f]{8,}$/.test(hash) ? hash.slice(0, 7) : hash);

// the tags a comment may use, as on the server: another one leaves its text, those in GONE leave nothing
const TAGS = new Set("a abbr b blockquote br code dd del details div dl dt em h1 h2 h3 h4 h5 h6 hr i img input ins kbd li ol p pre q s samp small span strike strong sub summary sup table tbody td tfoot th thead tr tt ul".split(" "));
const GONE = new Set("script style template iframe frame frameset object embed noscript svg math textarea select button form title".split(" "));
// the attributes each keeps: no id, event, style or source of its own
const ATTRS: Record<string, string[]> = {
  a: ["href"],
  img: ["src", "alt", "width", "height", "align"],
  td: ["align", "colspan", "rowspan"],
  th: ["align", "colspan", "rowspan"],
  ol: ["start"],
  details: ["open"],
  input: ["type", "checked"],
  div: ["align"],
  p: ["align"],
  h1: ["align"],
  h2: ["align"],
  h3: ["align"],
  h4: ["align"],
  h5: ["align"],
  h6: ["align"],
};

// the guides' colours, a level each and cycling: the dark theme's bracket colours; Monaco's bracket pair guides, YAML's levels and code blocks' take them
export const GUIDE_COLORS = ["#FFD700", "#DA70D6", "#179FFF"];
// a 1 px line at the start of each indent level, as Monaco's guides, as high as its line (a code block's lines as high as its own font's): a level's lines join from line to line
// half strength as the bracket pair guides, the cursor's block at full strength as their active pair
// VS Code Light Modern's bracket colours: gold does not show on white
export const LIGHT_GUIDE_COLORS = ["#0431fa", "#319331", "#7b3814"];
/** The indent guides' rules in `colors`, under `scope` ("" for every theme). */
export const indentGuideCss = (colors: string[], scope = "") =>
  `${colors.map((c, k) => `${scope}.indent-guide${k} { box-shadow: inset 1px 0 0 ${c}80; }`).join(" ")} ${colors.map((c, k) => `${scope}.indent-guide-on${k} { box-shadow: inset 1px 0 0 ${c}; }`).join(" ")} .indent-guide { display: inline-block; } pre > code.guided { display: block; }`;
document.head.append(h("style", { textContent: `${indentGuideCss(GUIDE_COLORS)} ${indentGuideCss(LIGHT_GUIDE_COLORS, ':root[data-theme="light"] ')}` }));

/** The indent unit of `lines`: their smallest indent of 2 spaces or more, blank lines aside; 0 for none. */
export function indentUnit(lines: string[]) {
  // ponytail: spaces only, as YAML's; a tab-indented block gets no guides
  return lines.reduce((unit, line) => {
    const n = /^ */.exec(line)![0].length;
    // a lone 1-space indent, as a stray comment's, would make every space a level
    return n >= 2 && line.trim() && (!unit || n < unit) ? n : unit;
  }, 0);
}

/** The indent level of `line`, in units of `unit` spaces; 0 for no unit. */
export const indentLevel = (line: string, unit: number) => (unit ? Math.floor(/^ */.exec(line)![0].length / unit) : 0);

/** The classes of each indent guide of `line`, in units of `unit` spaces: one per level. */
export const indentGuides = (line: string, unit: number) => Array.from({ length: indentLevel(line, unit) }, (_, k) => `indent-guide indent-guide${k % GUIDE_COLORS.length}`);

/** Each code block under `root`, mermaid's aside, with a guide line per indent level of its lines. */
export function guideCodeBlocks(root: ParentNode) {
  // a diff's lines start with its +, - or space: their indent is the code's, shifted a column
  for (const code of root.querySelectorAll<HTMLElement>("pre > code:not(.language-mermaid, .language-diff)")) {
    const lines = (code.textContent ?? "").split("\n"), unit = indentUnit(lines);
    // raw HTML's code with links or marks in it: those stay
    if (!unit || code.children.length) continue;
    code.classList.add("guided");
    code.replaceChildren(
      ...lines.flatMap((line, i) => {
        const guides = indentGuides(line, unit), end = i < lines.length - 1 ? "\n" : "";
        return [...guides.map((className) => h("span", { className, textContent: " ".repeat(unit) })), line.slice(guides.length * unit) + end];
      }),
    );
  }
}

/** `html` down to the tags and attributes the server lets a comment use, in a body of its own; `classes` keeps the class attributes. */
export function sanitize(html: string, classes: boolean) {
  const body = new DOMParser().parseFromString(html, "text/html").body;
  // innermost first: a tag unwrapped keeps children already cleaned
  for (const el of [...body.querySelectorAll("*")].reverse()) {
    const tag = el.localName;
    if (GONE.has(tag)) el.remove();
    else if (!TAGS.has(tag)) el.replaceWith(...el.childNodes);
    else
      for (const a of [...el.attributes]) {
        // a class or a tooltip, a thread's link to its file and line, a stack's to its pull requests, a comment's Edit, a page action: the page's own markup only
        const own = a.name === "class" || a.name === "title" || (/^data-(file|line|side|pr|edit|act|arg)$/.test(a.name) && tag === "a");
        if (own ? !classes : !ATTRS[tag]?.includes(a.name)) el.removeAttribute(a.name);
      }
  }
  body.querySelectorAll("input").forEach((i) => (i.getAttribute("type") === "checkbox" ? i.setAttribute("disabled", "") : i.remove()));
  return body;
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...kids);
  return el;
}

// settings saved under their names before 2026-11-12 move to the new ones, once
const MOVED: Record<string, string> = { mode: "diff-mode", term: "term-open", active: "active-tab", pull: "pull-mode", blame: "hist-blame", "side-width": "sidebar-width", "panel-width": "details-width" };
const MOVED_PREFIX: Record<string, string> = { "hide:": "hidden-remotes:", "hide-refs:": "hidden-refs:", "side:": "sidebar-folds:" };
for (const key of Object.keys(localStorage)) {
  const prefix = Object.keys(MOVED_PREFIX).find((p) => key.startsWith(p));
  const now = MOVED[key] ?? (prefix && MOVED_PREFIX[prefix] + key.slice(prefix.length));
  if (!now) continue;
  if (localStorage.getItem(now) === null) localStorage.setItem(now, localStorage.getItem(key)!);
  localStorage.removeItem(key);
}

export function store(key: string, value?: string) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch {}
  return value ?? null;
}

// the colour theme picked in Settings; "system" follows the desktop's light or dark setting
export type Theme = "system" | "dark" | "light";
const darkDesktop = matchMedia("(prefers-color-scheme: dark)");
export const themeSetting = () => (store("theme") ?? "dark") as Theme;

/** The theme picked, or the desktop's for "system", set on the page's root as data-theme; a "themechange" event repaints the code editors and the terminals. */
export function applyTheme() {
  const set = themeSetting(), light = set === "light" || (set === "system" && !darkDesktop.matches);
  document.documentElement.dataset.theme = light ? "light" : "dark";
  dispatchEvent(new Event("themechange"));
}
darkDesktop.addEventListener("change", () => {
  if (themeSetting() === "system") applyTheme();
});

/** A design token of styles.css, like "--bg". */
export const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export const megabytes = (bytes: number) => `${(bytes / (1 << 20)).toFixed(bytes < 100 << 20 ? 1 : 0)} MB`;

/** Run `work` under a spinner that covers the window: nothing else can start meanwhile, for 30 s at most; `work` drops a late result. */
export async function whileLoading(label: string, work: (gaveUp: () => boolean) => Promise<unknown>) {
  $("loading-label").textContent = label;
  $("loading").hidden = false;
  // painted before the work starts: a big load holds the page up
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  let timer = 0, late = false;
  // a load that fails on the way never answers: the window must not wait for it forever
  const deadline = new Promise((done) => (timer = setTimeout(() => ((late = true), done(say(`${label} timed out after 30 s`, true))), 30_000)));
  try {
    await Promise.race([work(() => late), deadline]);
  } finally {
    clearTimeout(timer);
    $("loading").hidden = true;
  }
}

export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** Ctrl+Enter in any of `els` runs `fn`. */
export function onCtrlEnter(els: HTMLElement[], fn: () => unknown) {
  for (const el of els)
    el.onkeydown = (e) => {
      // a handler returning false cancels the key, so no expression body here
      if (mod(e) && e.key === "Enter") fn();
    };
}

/** The bar over the graph that asks before an action, with `nodes` and a Cancel. */
export function showBanner(...nodes: Node[]) {
  $("banner").replaceChildren(...nodes, h("button", { textContent: "Cancel", onclick: hideBanner }));
  $("banner").hidden = false;
}
export const hideBanner = () => ($("banner").hidden = true);

// git's own launch failing, lib.rs git_spawn_error: every git call says so, once is enough
export const noGit = (msg: string) => msg.startsWith("Git is not installed");

let saying = 0;

export function say(msg: string, err = false, keep = false) {
  if (err && noGit(msg)) return warnNoGit(msg.slice(msg.indexOf(". ") + 2));
  // errors pop up, the status bar keeps the quiet news
  if (err) return void toast("Error", msg + hint(msg), "err");
  const s = $("status");
  s.textContent = msg.replace(/\s*\n\s*/g, " · ");
  s.title = msg;
  // news, not a state: gone after 5 s unless newer came; `keep`, an operation's "push…", stays until its outcome replaces it
  clearTimeout(saying);
  if (!keep) saying = setTimeout(() => ((s.textContent = ""), (s.title = "")), 5000);
}

export const svg = (d: string) => `<svg viewBox="0 0 24 24"><path d="${d}"/></svg>`;
/** Set a button's icon and text. */
export const label = (b: HTMLElement, d: string, text: string) => ((b.innerHTML = svg(d)), b.append(text));

/** A next step for the failures with a known cause. */
export function hint(msg: string) {
  if (/remote ref updated since checkout/.test(msg))
    return "\n\nThe remote branch has commits that this branch never had, most likely brought in by a fetch. A force push would drop them before you see them. Review them in the graph first. Pull keeps them. To drop them anyway, run git push --force-with-lease in the terminal.";
  if (/\(stale info\)/.test(msg)) return "\n\nThe branch changed on the remote since the last fetch, so nothing was deleted. Fetch, review the new commits, then delete the branch if you still want to.";
  if (/could not read Username|Authentication failed|terminal prompts disabled/.test(msg))
    return "\n\nThis https remote needs credentials that krill can use. Run `gh auth setup-git` once, or switch the remote to ssh.";
  return "";
}

// the Christmas eggs' season
export const isDecember = () => new Date().getMonth() === 11;
// the Christmas eggs' Santa hat, its brim at the bottom, its tip flopping right
export const SANTA_HAT = '<svg class="hat" viewBox="0 0 24 20" aria-hidden="true"><path d="M3 14C5 6 11 2 19 5l1 9z" fill="#d93a3a"/><rect x="1" y="13" width="20" height="5" rx="2.5" fill="#f4f4f4"/><circle cx="20" cy="5" r="3" fill="#f4f4f4"/></svg>';

// what warnOnce said this run
const warned = new Set<string>();
/** A toast for `key`, once a run: a missing tool is said once, not on every refresh. */
export const warnOnce = (key: string, title: string, body: string, kind: "err" | "info" | "egg") => warned.has(key) || (warned.add(key), toast(title, body, kind));

/** A button installing tool `what` with command `cmd`, a spinner while it runs, then `done`; its error said, the button back. */
export function installButton(what: string, cmd: string, done: () => unknown, className = "primary") {
  const b = h("button", {
    className,
    textContent: `Install ${what}`,
    onclick: () => {
      b.disabled = true;
      // winget downloads first, quietly, before the installer asks for admin rights
      b.replaceChildren(h("span", { className: "spinner" }), `Installing ${what}…`);
      invoke(cmd).then(done, (e) => ((b.disabled = false), b.replaceChildren(`Install ${what}`), say(String(e), true)));
    },
  });
  return b;
}

/** Git missing, said once a run; on Windows its toast installs it with winget, then the window starts over. */
export function warnNoGit(help: string) {
  const t = warnOnce("no-git", "Git is not installed", help, "err");
  if (t === true || !navigator.userAgent.includes("Windows")) return;
  t.el.querySelector(".t-body")!.append(h("div", { className: "t-actions" }, installButton("Git", "install_git", () => location.reload())));
}

/** A pop-up in the corner: errors stay until dismissed, the rest fades out. */
/** A toast; a `held` one, its countdown running from the start all the same, also waits for its `fade` (an error has no countdown). */
export function toast(title: string, body: string, kind: "err" | "info" | "egg", held = false) {
  const dismiss = () => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 300);
  };
  const el = h(
    "div",
    { className: `toast ${kind}` },
    h("div", { className: "band", innerHTML: svg(ICONS[kind === "err" ? "error" : kind]) }),
    h("div", { className: "t-body" }, h("b", { textContent: title }), h("pre", {}, ...linkify(unwrapHints(body)))),
    h("button", { className: "x", textContent: "×", title: "Dismiss", onclick: dismiss }),
  );
  $("toasts").append(el);
  // a short stack: the oldest goes
  while ($("toasts").children.length > 4) $("toasts").firstElementChild!.remove();
  // it goes once both are true: its 10 s ran out, and whatever held it let go
  let due = false, freed = !held;
  const end = () => due && freed && dismiss();
  const fade = () => ((freed = true), end());
  if (kind !== "err") setTimeout(() => ((due = true), end()), 10000);
  return { el, fade, dismiss };
}

/** Esc: the oldest toast goes; false when none is left. */
export function dismissToast() {
  const t = [...$("toasts").children].find((t) => !t.classList.contains("out"));
  t?.querySelector<HTMLElement>(".x")?.click();
  return !!t;
}

/** Text with its web links clickable. */
function linkify(text: string) {
  return text
    .split(/(https?:\/\/[^\s'"<>]+)/)
    .map((part, i) => (i % 2 ? h("a", { textContent: part, onclick: () => invoke("open_url", { url: part }).catch((e) => say(String(e), true)) }) : part));
}

export async function pickDir(title: string) {
  // the Settings tab's start folder: else the desktop's pick, Recent on some
  const p = await openDialog({ directory: true, title, defaultPath: store("open-dir") || undefined });
  return typeof p === "string" ? p : null;
}

/** Several folders at once, from the same start folder as pickDir. */
export async function pickDirs(title: string) {
  return (await openDialog({ directory: true, multiple: true, title, defaultPath: store("open-dir") || undefined })) ?? [];
}

// what closing the open dialog without its action means, if anything
let dialogCancel: (() => unknown) | null = null;
// dialogs a newer one covers, like a clone under its passphrase prompt: back on top when it goes
const dialogsUnder: { nodes: Element[]; cancel: (() => unknown) | null }[] = [];

/** Show a dialog, over any open one: `title` with a ×, `body`, then Cancel and the `actions`. */
export function showDialog(title: string, body: Node[], actions: Node[], cancel: (() => unknown) | null, cls = "") {
  // past a line break: details, dimmed under the question
  const [question, ...note] = title.split("\n");
  if (!$("dialog").hidden) dialogsUnder.push({ nodes: [...$("dialog").children], cancel: dialogCancel });
  dialogCancel = cancel;
  $("dialog").replaceChildren(
    h(
      "div",
      { className: `dlg ${cls}`.trim() },
      h("div", { className: "dlg-head" }, h("b", { textContent: question }), h("button", { className: "x", textContent: "×", title: "Close (Esc)", onclick: closeDialog })),
      ...(note.length ? [h("p", { className: "dlg-note", textContent: note.join("\n") })] : []),
      ...body,
      h("div", { className: "dlg-actions" }, h("button", { textContent: "Cancel", onclick: closeDialog }), ...actions),
    ),
  );
  $("dialog").hidden = false;
}

/** Take the top dialog away, without its cancel. */
export function hideDialog() {
  const under = dialogsUnder.pop();
  dialogCancel = under?.cancel ?? null;
  if (under) $("dialog").replaceChildren(...under.nodes);
  else $("dialog").hidden = true;
}

/** Cancel the top dialog: its Cancel, its ×, Esc and a click beside it all end here. */
export function closeDialog() {
  const cancel = dialogCancel;
  hideDialog();
  cancel?.();
}

/** A dialog of `fields` ([label, value, input type, "textarea" or "select" with its [value, text] options]); a password is kept as typed, the rest trimmed. The `more` actions get the values too. */
export function dialog(
  title: string,
  fields: [string, string, string?, [string, string][]?][],
  action: string,
  save: (values: string[]) => unknown,
  more: [string, (values: string[]) => unknown][] = [],
  cancel?: () => unknown,
) {
  const field = ([, value, type = "text", options = []]: (typeof fields)[number]) => {
    if (type === "textarea") return h("textarea", { value });
    if (type === "select") return h("select", {}, ...options.map(([v, text]) => h("option", { value: v, textContent: text, selected: v === value })));
    return h("input", { value, type, spellcheck: false });
  };
  const inputs = fields.map(field);
  const values = () => inputs.map((i) => (i.type === "password" ? i.value : i.value.trim()));
  const submit = () => {
    hideDialog();
    save(values());
  };
  for (const i of inputs) {
    // a description's Enter is a new line: Ctrl+Enter sends it
    i.onkeydown = (e) => {
      if (e.key === "Enter" && (i.tagName !== "TEXTAREA" || mod(e))) submit();
    };
  }
  showDialog(
    title,
    fields.flatMap(([label], k) => [h("label", { textContent: label }), inputs[k]]),
    [...more.map(([label, fn]) => h("button", { textContent: label, onclick: () => (hideDialog(), fn(values())) })), h("button", { className: "primary", textContent: action, onclick: submit })],
    cancel ?? null,
  );
  (inputs[0] ?? $("dialog").querySelector("button.primary")).focus();
}

// WebKitGTK's confirm() returns true without showing anything
export const ask = (question: string, action: string) => new Promise<boolean>((done) => dialog(question, [], action, () => done(true), [], () => done(false)));

/** Lines `added` and `deleted`, as a pull request counts them: "+12 −3" in the diff colours, the minus sign on the plus sign's axis. */
// an en dash, not U+2212: Linux's Noto Sans lacks the minus, and the fallback font's sits higher than its +
export const lineCounts = ([added, deleted]: [number, number]) =>
  h("span", { className: "lines", title: "Lines added and deleted" }, h("span", { className: "code-a", textContent: `+${added}` }), " ", h("span", { className: "code-d", textContent: `−${deleted}` }));

export const ico = (d: string, title = "") => h("span", { className: "ico", title, innerHTML: svg(d) });

export function popup(e: MouseEvent, items: MenuItem[]) {
  e.preventDefault();
  if (items.some(Boolean)) showMenu(items, e.clientX, e.clientY);
}

// the button whose menu is open
let menuFrom: Element | undefined;

/** The menu and its submenu closed. */
export function closeMenus() {
  $("menu").hidden = $("submenu").hidden = true;
}

/** Whether element `el` is in the menu or its submenu, or in the button that showed the menu: that button's own click shows or hides it. */
export const isInMenu = (el: Element | null) => !!el && (!!el.closest("#menu, #submenu") || !!menuFrom?.contains(el));

export function showMenu(items: MenuItem[], x: number, y: number, from?: Element) {
  const m = $("menu");
  // its button clicked again: the menu closes
  if (!m.hidden && from && from === menuFrom) return void (m.hidden = true);
  menuFrom = from;
  fillMenu(m, items);
  placeMenu(x, y);
}

/** The menu shown at (`x`, `y`), kept inside the window. */
function placeMenu(x: number, y: number) {
  const m = $("menu");
  $("submenu").hidden = true;
  m.hidden = false;
  m.style.left = `${Math.min(x, innerWidth - m.offsetWidth - 4)}px`;
  m.style.top = `${Math.max(4, Math.min(y, innerHeight - m.offsetHeight - 4))}px`;
}

// the most names a picker lists at once: typing narrows the rest down
const PICK_MAX = 10;
// how long a name picked shows its ✓ before it leaves the list
const PICKED_MS = 350;

/** A menu under `title` of `names` at (`x`, `y`), a field on top filtering them as typed: `pick` gets the one clicked, or the first left on Enter. */
export function pickName(title: MenuItem, names: string[], x: number, y: number, pick: (name: string) => unknown) {
  const choose = (name: string) => {
    $("menu").hidden = true;
    pick(name);
  };
  openPicker(title, { names: () => names, why: () => "", foot: () => [], pick: choose }, x, y);
}

/** As pickName, the menu kept open for the next pick, its field emptied, the name picked shown done a moment before it leaves: closed once `p` has no name left to pick and no item under them. Returns a repaint, for names that changed meanwhile. */
export function pickNames(title: MenuItem, p: Picks, x: number, y: number) {
  const pick = (name: string, row?: HTMLElement) => {
    if (row?.classList.contains("picked")) return;
    p.pick(name);
    field.value = "";
    field.focus();
    row?.classList.add("picked");
    setTimeout(() => {
      // another menu took its place meanwhile
      if (!list.isConnected) return;
      if (p.names().every(p.why) && !p.foot().length) $("menu").hidden = true;
      else paint();
    }, PICKED_MS);
  };
  const { field, list, paint } = openPicker(title, { ...p, pick }, x, y);
  // a click on a name keeps the menu, as one in the field does
  list.onclick = (e) => e.stopPropagation();
  return paint;
}

/** The menu of pickName and pickNames at (`x`, `y`): `p.pick` gets the name clicked, or the first one shown that is not greyed on Enter. */
function openPicker(title: MenuItem, p: Picks, x: number, y: number) {
  const field = h("input", { className: "ask menu-filter", placeholder: `Filter ${p.names().length} names`, spellcheck: false, onclick: (e: Event) => e.stopPropagation() });
  const list = h("div", { className: "menu-list" }), foot = h("div", { className: "menu-foot" });
  const tip = p.tip ?? (() => ""), group = p.group ?? (() => "");
  const shown = () => p.names().filter((n) => `${n} ${tip(n)}`.toLowerCase().includes(field.value.trim().toLowerCase())).slice(0, PICK_MAX);
  // greyed by a class, as in menus: a disabled button shows no tooltip
  const row = (n: string) => (p.why(n) ? h("button", { className: "off", textContent: n, title: p.why(n) }) : h("button", { textContent: n, title: tip(n), onclick: (e: MouseEvent) => p.pick(n, e.currentTarget as HTMLElement) }));
  const paint = () => {
    // a heading over the first name and where the group changes
    const heads = (n: string, i: number, all: string[]) => !!group(n) && (i === 0 || group(n) !== group(all[i - 1]));
    const rows = shown().flatMap((n, i, all) => (heads(n, i, all) ? [h("div", { className: "menu-group", textContent: group(n) }), row(n)] : [row(n)]));
    list.replaceChildren(...rows);
    fillMenu(foot, p.foot());
  };
  field.oninput = paint;
  field.onkeydown = (e) => {
    // a name just picked is still on its way out: the rows under it are the last filter's
    if (e.key !== "Enter" || list.querySelector(".picked")) return;
    const typed = field.value.trim().toLowerCase(), rows = [...list.querySelectorAll<HTMLElement>("button:not(.off)")];
    // the first row whose own name matches: a list found by a member's name comes after that member
    const first = rows.find((b) => b.textContent!.toLowerCase().includes(typed)) ?? rows[0];
    if (first) p.pick(first.textContent!, first);
  };
  menuFrom = undefined;
  fillMenu($("menu"), [title]);
  $("menu").append(field, list, foot);
  paint();
  placeMenu(x, y);
  field.focus();
  return { field, list, paint };
}

/** The rows of a menu; an entry with items shows them beside it on hover. */
function fillMenu(m: HTMLElement, items: MenuItem[]) {
  // separators only between two groups of actions: none under the title
  const kept = items.filter((it, i) => it || (items.slice(0, i).some(Array.isArray) && items.slice(i + 1).some(Array.isArray)));
  const rows = kept.filter((it, i) => it || kept[i - 1]);
  const sub = $("submenu");
  m.replaceChildren(
    ...rows.map((it) => {
      if (!it) return h("hr");
      if (!Array.isArray(it)) return h("div", { className: "menu-title", title: it.title }, ico(it.icon), h("span", { textContent: it.title }));
      const [label, act, why = "", icon, swatch] = it;
      // a very long name (a branch, a remote) is cut in its middle: the action around it stays readable
      // greyed by a class, as below: a disabled button shows no tooltip, and the why is the point
      const cut = (text: string) => text.replace(/\S{33,}/g, (w) => `${w.slice(0, 16)}…${w.slice(-12)}`);
      const [before, after] = label.split("{icon}");
      const parts = after === undefined ? [...(icon ? [ico(icon)] : []), cut(label)] : [cut(before), Object.assign(ico(icon!), { className: "ico mid" }), cut(after)];
      const b = h("button", { className: act ? "" : "off", title: why }, ...(swatch ? [h("span", { className: "swatch", style: `--c: ${swatch}` })] : []), ...parts);
      if (!act) return b;
      if (typeof act === "function") {
        b.onclick = act;
        // leaving for another row of the main menu closes the side one
        if (m !== sub) b.onmouseenter = () => void (sub.hidden = true);
        return b;
      }
      b.className = "sub";
      // a click keeps the menu open: the items are what matters
      b.onclick = (e) => e.stopPropagation();
      b.onmouseenter = () => {
        fillMenu(sub, act);
        sub.hidden = false;
        const r = b.getBoundingClientRect();
        sub.style.left = `${r.right + sub.offsetWidth + 4 > innerWidth ? r.left - sub.offsetWidth - 2 : r.right + 2}px`;
        sub.style.top = `${Math.max(4, Math.min(r.top - 6, innerHeight - sub.offsetHeight - 4))}px`;
      };
      return b;
    }),
  );
}

/** A one-field prompt where the menu was; Enter hands the trimmed text to `done`. */
export function askName(label: string, initial: string, done: (name: string) => unknown) {
  setTimeout(() => {
    const box = h("input", { className: "ask", value: initial, placeholder: label, spellcheck: false, onclick: (e: Event) => e.stopPropagation() });
    box.onkeydown = (e) => {
      if (e.key === "Enter" && box.value.trim()) {
        $("menu").hidden = true;
        done(box.value.trim());
      }
    };
    const m = $("menu");
    menuFrom = undefined;
    m.replaceChildren(h("small", { textContent: label }), box);
    m.hidden = false;
    box.select();
  });
}

/** A short hash that copies the full one on click. */
export const shaLink = (hash: string) => h("span", { className: "sha", textContent: short(hash), title: `Copy ${hash}`, onclick: () => copy(hash) });

// keys wait with the rest of the window while a big file loads
addEventListener("keydown", (e) => !$("loading").hidden && (e.preventDefault(), e.stopImmediatePropagation()), true);
// the page's icons drawn from ICONS: <svg data-icon="close">
document.querySelectorAll<SVGElement>("svg[data-icon]").forEach((s) => {
  s.setAttribute("viewBox", "0 0 24 24");
  s.innerHTML = `<path d="${ICONS[s.dataset.icon!]}"/>`;
});
// where the last click landed: "Copied!" pops up there
let clickAt = [0, 0];
addEventListener("pointerdown", (e) => (clickAt = [e.clientX, e.clientY]), true);
// a greyed-out button (a class, not `disabled`: WebKit shows no tooltip on a disabled one) says why instead of acting
addEventListener(
  "click",
  (e) => {
    const off = (e.target as Element).closest?.<HTMLElement>(".off");
    if (off) (e.stopImmediatePropagation(), say(off.title || off.dataset.tip || ""));
  },
  true,
);

/** Web link `url` opened in the browser; the backend refuses any other, said in a toast. */
export const openUrl = (url: string) => invoke("open_url", { url }).catch((e) => say(String(e), true));

/** Word `text` popping up above point (`x`, `y`) of the window, gone in 1.2 s. */
export function pop(text: string, x: number, y: number) {
  const tip = h("div", { className: "pop", textContent: text });
  Object.assign(tip.style, { left: `${x}px`, top: `${y - 30}px` });
  document.body.append(tip);
  setTimeout(() => tip.remove(), 1200);
}

export async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    say(`copied ${text.length > 60 ? `${text.slice(0, 60)}…` : text}`);
    pop("Copied!", clickAt[0], clickAt[1]);
  } catch (e) {
    say(String(e), true);
  }
}

export const avatar = (name: string) => h("span", { className: "avatar", title: name, innerHTML: avatarSvg(name) });
