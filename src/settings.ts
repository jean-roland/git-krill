import { invoke } from "@tauri-apps/api/core";
import { homeDir } from "@tauri-apps/api/path";
import { busy, fetchMinutes, foldToOneGroup, oneGroupOpen, openSettings, repo, run } from "./repo";
import { COPILOT, ReviewerList, membersOf, ownersOf, reviewerLists, sameOwner, setReviewerLists } from "./pr";
import { $, ICONS, Theme, applyTheme, ask, dateTimeText, h, hideDialog, ico, installButton, pickDir, pickNames, say, showDialog, showMenu, store, svg, themeSetting, toast } from "./ui";

type Tools = { git: string; lfs: string; gh: string; lfsSetUp: boolean; lfsInUse: boolean; ghHosts: string[]; gitHelp: string; ghHelp: string };
// the last answer, asked again on the background fetch's rhythm: once a run while it is off
let checked: { at: number; tools: Tools } | null = null;
// the order global_config answers in, lib.rs GLOBAL_KEYS: these, then commit.gpgsign, rerere.enabled, rerere.autoUpdate, fetch.writeCommitGraph
const IDENTITY: [string, string][] = [["user.name", "Name"], ["user.email", "Email"], ["user.signingkey", "Signing key"]];
const RERERE = ["rerere.enabled", "rerere.autoUpdate"];
// asked at startup: Settings opens filled in, then asks again
let globals = invoke<string[]>("global_config");
/** Whether a commit would lack the name or the email: as git reads them in the open repository (includeIf, its own config), else in the global config. */
export const noIdentity = async () => (repo ? !(await run<boolean>("has_identity").catch(() => true)) : globals.then((v) => !v[0] || !v[1]));
// the startup notice of a missing identity, up until both are saved
let identityToast: { dismiss: () => void } | null = null;

/** Settings opened on a missing identity, a red toast saying why. */
export function askIdentity() {
  openSettings();
  identityToast = toast("Git identity missing", "Git needs your name and email to make commits. Enter them under Git global config.", "err");
}

const row = (label: string, ...kids: (Node | string)[]) => h("div", { className: "set-row" }, h("span", { className: "set-label", textContent: label }), h("div", {}, ...kids));
const hint = (text: string) => h("small", { className: "set-hint", textContent: text });
// a tool's advice on its status line: a line of its own would make the rows jump when the answer comes
const note = (text: string) => h("small", { className: "set-note", textContent: text });
// "git-lfs/3.4.1 (GitHub; linux amd64; go 1.22.2)" says 3.4.1
const version = (line: string) => line.match(/\d+(\.\d+)+/)?.[0] ?? line;
/** Whether version `a` ("0.6.10") is past `b` ("0.6.2"), part by part. */
const isNewer = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  const at = x.findIndex((n, i) => n !== (y[i] ?? 0));
  return at >= 0 && x[at] > (y[at] ?? 0);
};

/** The latest published version, the softwareVersion of the landing page at `url`; "" when it could not be read. */
async function latestVersion(url: string) {
  try {
    // asked again each time: the page is cached 10 min, a release just out would go unseen
    const page = await (await fetch(url, { cache: "no-cache" })).text();
    return page.match(/"softwareVersion":\s*"([^"]+)"/)?.[1] ?? "";
  } catch {
    return "";
  }
}

// kept until dismissed: it says where the downloads are
const newerToast = (v: string) => toast(`Git Krill ${v} is available`, `You have ${__BUILD__.version}. Download the new version at https://jean-roland.github.io/git-krill/`, "info", true);

/** At startup, unless turned off in Settings: a toast when a release newer than this build is out. Offline or refused, it says nothing. */
export async function checkUpdate() {
  const url = await invoke<string>("update_url");
  if (!url || store("update-check") === "off") return;
  const v = await latestVersion(url);
  if (isNewer(v, __BUILD__.version)) newerToast(v);
}

/** Settings' Check now: the same question, answered either way, the startup switch aside. */
async function checkNow() {
  const url = await invoke<string>("update_url");
  const v = url ? await latestVersion(url) : "";
  if (isNewer(v, __BUILD__.version)) newerToast(v);
  else say(v ? `Git Krill ${__BUILD__.version} is up to date` : "GitHub didn't respond. Try again later.");
}

const state = (ok: boolean, text: string) => h("span", { className: ok ? "set-ok" : "set-bad", textContent: `${ok ? "✓" : "✗"} ${text}` });

/** The Settings tab: the tools krill leans on, the theme, background fetch, the update check, tab groups, the editor, the folder pickers' start, the global git identity, conflict replay and this build. */
export function renderSettings() {
  const tools = h("div", {}, ...checking()), global = globalRows();
  $("settings-box").replaceChildren(
    h("h1", {}, "Settings", h("small", { className: "set-build", textContent: `Build: ${__BUILD__.version} (${__BUILD__.id}), ${dateTimeText(__BUILD__.time)}`, title: "This build's version, commit and build time" })),
    h("div", { className: "head" }, "Tool status ", h("button", { className: "set-again", innerHTML: `${svg(ICONS.sync)}Refresh`, title: "Check the tools again", onclick: () => paintTools(tools, true) })),
    tools,
    h("div", { className: "head", textContent: "Appearance" }),
    themeRow(),
    h("div", { className: "head", textContent: "Background fetch" }),
    ...fetchRows(),
    h("div", { className: "head" }, "Updates ", h("button", { className: "set-again", innerHTML: `${svg(ICONS.sync)}Check now`, title: "Check GitHub for the latest release", onclick: checkNow })),
    updateRow(),
    h("div", { className: "head", textContent: "Tabs" }),
    groupRow(),
    h("div", { className: "head", textContent: "Pull requests" }),
    reviewerListsRow(),
    h("div", { className: "head", textContent: "Editor and folders" }),
    editorRow(),
    openDirRow(),
    h("div", { className: "head" }, "Git global config", note("Repository settings take priority over these.")),
    ...global.git,
  );
  paintTools(tools);
}

const checking = () => ["git", "git-lfs", "gh"].map((name) => row(name, h("span", { className: "set-wait", textContent: "Checking…" })));

/** Each tool found or not, with what to do about it; asked again when `force`d or once the fetch interval has passed. */
async function paintTools(box: HTMLElement, force = false) {
  const stale = !checked || (store("auto-fetch") !== "off" && Date.now() - checked.at >= fetchMinutes() * 60_000);
  if (force || stale) {
    // the old answer goes at once, and a click's "Checking…" stays long enough to be seen: the tools answer in a blink
    box.replaceChildren(...checking());
    await Promise.all([checkTools(), force && new Promise((done) => setTimeout(done, 300))]);
  }
  const t = checked!.tools;
  const lfs = !t.lfs
    ? [state(false, "Not installed"), note("Install it, then run `git lfs install` once")]
    : !t.lfsSetUp
      ? [state(false, `${version(t.lfs)}, not set up`), note("Run `git lfs install` once")]
      : !t.lfsInUse
        ? [state(false, version(t.lfs)), note("Installed after Git Krill started. Restart Git Krill to use it.")]
        : [state(true, version(t.lfs))];
  // winget or Homebrew installs it from here; a Linux package manager needs root
  const install = /Windows|Mac/.test(navigator.userAgent) ? [installButton("gh", "install_gh", () => paintTools(box, true), "set-again")] : [];
  const gh = !t.gh
    ? [state(false, "Not installed"), ...install, note(`Optional. Used for pull requests and server-side signature checks. ${t.ghHelp}`)]
    : !t.ghHosts.length
      ? [state(false, `${version(t.gh)}, not signed in`), note("Run `gh auth login` for each server you push to")]
      : [state(true, version(t.gh)), note(`signed in to ${t.ghHosts.join(", ")}`)];
  box.replaceChildren(row("git", ...(t.git ? [state(true, version(t.git))] : [state(false, "Not found. Git Krill requires Git."), note(t.gitHelp)])), row("git-lfs", ...lfs), row("gh", ...gh));
}

/** Ask the tools, keeping the answer for the Settings page; once at startup too, where a missing git is said at once. */
export async function checkTools() {
  const tools = await invoke<Tools>("tool_status");
  checked = { at: Date.now(), tools };
  return tools;
}

function fetchRows() {
  const on = h("input", { type: "checkbox", checked: store("auto-fetch") !== "off", onchange: () => store("auto-fetch", on.checked ? "on" : "off") });
  // krill's own menu, not the system's list: GTK's box is a size bigger than the fields
  const label = h("span", { textContent: `${fetchMinutes()} min` });
  const pick = (n: number) => (store("fetch-minutes", String(n)), (label.textContent = `${n} min`));
  const every = h("button", { className: "set-pick" }, label, ico(ICONS.caret));
  every.onclick = (e) => {
    // the window's own click would close it at once
    e.stopPropagation();
    const at = every.getBoundingClientRect();
    showMenu([1, 5, 15, 30].map((n) => [`${n} min`, () => pick(n)]), at.left, at.bottom + 2, every);
  };
  return [
    row("Fetch", h("label", {}, on, " Fetch the remotes of the open repository in the background")),
    row("Every", every, note("Also fetches when you return to the window or a tab, at most once a minute.")),
  ];
}

/** The colour theme: the same as the desktop's, dark or light, applied at once. */
function themeRow() {
  const names: Record<Theme, string> = { system: "Same as the system", dark: "Dark", light: "Light" };
  // krill's own menu, as the fetch interval's
  const label = h("span", { textContent: names[themeSetting()] });
  const pick = (t: Theme) => {
    store("theme", t);
    label.textContent = names[t];
    applyTheme();
  };
  const which = h("button", { className: "set-pick" }, label, ico(ICONS.caret));
  which.onclick = (e) => {
    // the window's own click would close it at once
    e.stopPropagation();
    const at = which.getBoundingClientRect();
    showMenu((Object.keys(names) as Theme[]).map((t) => [names[t], () => pick(t)]), at.left, at.bottom + 2, which);
  };
  return row("Theme", which);
}

function updateRow() {
  const on = h("input", { type: "checkbox", checked: store("update-check") !== "off" });
  on.onchange = () => store("update-check", on.checked ? "on" : "off");
  return row("Check", h("label", {}, on, " Check for a newer release at startup"), hint("Sends one request to GitHub each time the app starts."));
}

function groupRow() {
  const one = h("input", { type: "checkbox", checked: oneGroupOpen() });
  one.onchange = () => {
    store("one-group", one.checked ? "on" : "off");
    if (one.checked) foldToOneGroup();
  };
  return row("Groups", h("label", {}, one, " Keep one group open at a time: opening a group collapses the others"));
}

/** The reviewer lists, each with Add reviewer, Delete and its reviewers to take off, then New list. */
function reviewerListsRow() {
  const box = h("div", { className: "rl-lists" });
  // list `l`, found again by host, owner and name, changed by `change` or deleted when it gives null; gone meanwhile, nothing changes
  const update = (l: ReviewerList, change: (l: ReviewerList) => ReviewerList | null) => {
    const lists = reviewerLists(), at = lists.findIndex((x) => sameOwner(x, l.host, l.owner) && x.name === l.name);
    if (at < 0) return paint();
    const changed = change(lists[at]);
    lists.splice(at, 1, ...(changed ? [changed] : []));
    setReviewerLists(lists);
    paint();
  };
  const listBox = (l: ReviewerList) => {
    const join = (login: string) => update(l, (x) => ({ ...x, logins: [...x.logins.filter((y) => y !== login), login] }));
    const leave = (login: string) => update(l, (x) => ({ ...x, logins: x.logins.filter((y) => y !== login) }));
    const drop = () => ask(`Delete reviewer list ${l.owner}/${l.name}?`, "Delete").then((ok) => ok && update(l, () => null));
    const head = h("div", { className: "rl-head" }, h("b", { textContent: `${l.owner}/${l.name}` }), smallButton("rl-add", ICONS.a, "Add reviewer", (e) => addReviewers(e, l, l.logins, join)), smallButton("rl-delete", ICONS.trash, "Delete", drop));
    return h("div", { className: "rl" }, head, peopleOf(l.logins, leave));
  };
  const paint = (): void => box.replaceChildren(...reviewerLists().map(listBox), smallButton("", ICONS.a, "New list", () => newList(paint)));
  paint();
  return row("Reviewer lists", box, hint("In a pull request on one of the organization's repositories, Add can request a whole list at once. Add can also save the pull request's reviewers as a list."));
}

// a Settings button: its icon, then its text
const smallButton = (cls: string, icon: string, text: string, onclick: (e: MouseEvent) => unknown) => h("button", { className: `set-again ${cls}`.trim(), innerHTML: `${svg(icon)}${text}`, onclick });

/** A list's reviewers, each with an × that gives it to `leave`; a dim line when there are none. */
function peopleOf(logins: string[], leave: (login: string) => void) {
  if (!logins.length) return h("div", { className: "rl-people dim", textContent: "No reviewers yet" });
  const chip = (login: string) => h("span", { className: "rl-chip" }, login, h("button", { title: `Remove ${login} from the list`, innerHTML: svg(ICONS.close), onclick: () => leave(login) }));
  return h("div", { className: "rl-people" }, ...logins.map(chip));
}

/** The New list dialog: one of the organizations of the accounts gh is signed in with, a name, and its reviewers; `paint` shows the list once made. */
async function newList(paint: () => void) {
  const hosts = (checked?.tools ?? (await checkTools())).ghHosts.map((x) => x.split(" ")[0]);
  // each server's owners: the kept ones at once, gh's new answer redrawn in place
  const byHost = new Map<string, string[]>();
  const owners = () => hosts.flatMap((host) => (byHost.get(host) ?? []).map((owner) => ({ host, owner })));
  // the server too, when gh knows several
  const label = (o: { host: string; owner: string }) => (hosts.length > 1 ? `${o.owner} · ${o.host}` : o.owner);
  const org = h("select");
  // the reviewers picked so far: one organization's members, gone with another organization
  const logins: string[] = [], people = h("div");
  const paintPeople = (): void => void people.replaceChildren(peopleOf(logins, (l) => (logins.splice(logins.indexOf(l), 1), paintPeople())));
  const forget = () => ((logins.length = 0), paintPeople());
  const paintOrgs = () => {
    const was = org.selectedOptions[0]?.textContent;
    org.replaceChildren(...owners().map((o, i) => h("option", { value: String(i), textContent: label(o), selected: label(o) === was })));
    // the one picked left gh's new answer: another shows
    if (was !== undefined && org.selectedOptions[0]?.textContent !== was) forget();
  };
  org.onchange = forget;
  await busy(Promise.all(hosts.map(async (host) => byHost.set(host, await ownersOf(host, (fresh) => (byHost.set(host, fresh), paintOrgs()))))));
  if (!owners().length) return say("gh found no organizations for the accounts it is signed in with", true);
  paintOrgs();
  const name = h("input", { spellcheck: false, placeholder: "List name" });
  const owner = () => owners()[Number(org.value)];
  const join = (login: string) => (logins.includes(login) || logins.push(login), paintPeople());
  const add = smallButton("rl-add", ICONS.a, "Add reviewer", (e) => addReviewers(e, { ...owner(), name: name.value.trim() || "the new list" }, logins, join));
  const create = () => {
    const o = owner(), n = name.value.trim();
    if (!n) return say("Enter a name for the list", true);
    if (reviewerLists().some((l) => sameOwner(l, o.host, o.owner) && l.name === n)) return say(`${o.owner}/${n} already exists`, true);
    setReviewerLists([...reviewerLists(), { ...o, name: n, logins }]);
    hideDialog();
    paint();
  };
  // a handler returning false would cancel every other key
  name.onkeydown = (e) => {
    if (e.key === "Enter") create();
  };
  const fields = [h("label", { textContent: "Organization" }), org, h("label", { textContent: "Name" }), name, h("label", { textContent: "Reviewers" }), h("div", { className: "rl-new" }, people, add)];
  showDialog("New reviewer list", fields, [h("button", { className: "primary", textContent: "Create", onclick: create })], null);
  paintPeople();
  name.focus();
}

/** The picker of the members of `l`'s organization and Copilot, but those in `has`, under the organization's name as the reviewer picker has them, at click `e`: kept open, each one picked given to `add`. */
async function addReviewers(e: MouseEvent, l: { host: string; owner: string; name: string }, has: string[], add: (login: string) => void) {
  // the window's click closes menus: this one may open before the click gets there
  e.stopPropagation();
  // the members kept at once; gh's new answer redraws the picker
  let repaint = () => {};
  let members = [...(await busy(membersOf(l.host, l.owner, (fresh) => ((members = [...fresh, COPILOT]), repaint())))), COPILOT];
  const added = new Set(has);
  const pick = (login: string) => (added.add(login), add(login));
  repaint = pickNames({ title: `Add to ${l.owner}/${l.name}`, icon: ICONS.user }, { names: () => members.filter((m) => !added.has(m)), why: () => "", foot: () => [], pick, group: () => l.owner }, e.clientX, e.clientY);
}

function editorRow() {
  const cmd = h("input", { value: store("editor") ?? "", placeholder: "krill's built-in editor", spellcheck: false });
  cmd.onchange = () => (store("editor", cmd.value.trim()), say("Editor command saved"));
  return row("Open in editor", cmd, hint("When empty, files open in krill's built-in editor (the File view of the WIP). Enter a command such as code -g {file}:{line} to open them in another editor."));
}

function openDirRow() {
  const dir = h("input", { value: store("open-dir") ?? "", placeholder: "System default", spellcheck: false });
  // the picker wants it absolute
  const save = async (p: string) => (store("open-dir", (dir.value = p.trim().replace(/^~(?=\/|$)/, await homeDir()))), say("Start folder saved"));
  dir.onchange = () => save(dir.value);
  const browse = h("button", { textContent: "Browse…", onclick: () => pickDir("Select start folder").then((p) => void (p && save(p))) });
  return row("Start folder", h("div", { className: "dlg-row" }, dir, browse), hint("Open repository (Ctrl+O), Init and the Browse button in Clone start in this folder."));
}

/** ~/.gitconfig's identity, conflict replay and commit-graph, saved field by field. */
function globalRows() {
  const fields = IDENTITY.map(([key, label]) => h("input", { spellcheck: false, required: key !== "user.signingkey", placeholder: key === "user.signingkey" ? "" : `Enter your ${label.toLowerCase()}`, onchange: (e: Event) => set(key, (e.target as HTMLInputElement).value.trim()) }));
  const sign = h("input", { type: "checkbox", onchange: () => set("commit.gpgsign", sign.checked ? "true" : "") });
  // the replayed files come back staged: the stop is only for a look
  const rerere = h("input", { type: "checkbox", onchange: () => RERERE.forEach((k) => set(k, rerere.checked ? "true" : "")) });
  const graph = h("input", { type: "checkbox", onchange: () => set("fetch.writeCommitGraph", graph.checked ? "true" : "") });
  const fill = (values: string[], all = false) => {
    // never over what is being typed, but for what a failed save really left
    fields.forEach((f, i) => (all || f !== document.activeElement) && (f.value = values[i]));
    sign.checked = values[3] === "true";
    rerere.checked = values[4] === "true";
    graph.checked = values[6] === "true";
  };
  const load = (all = false) => (globals = invoke<string[]>("global_config")).then((v) => fill(v, all));
  globals.then(fill);
  // one write at a time: two would fight over the config's lock; a failed one shows what is really saved
  let writing = Promise.resolve();
  const saved = (key: string) => {
    say(`Saved ${key}`);
    // both there: the startup notice goes
    if (fields[0].value.trim() && fields[1].value.trim()) identityToast?.dismiss();
  };
  const set = (key: string, value: string) =>
    (writing = writing.then(() => invoke("set_global_config", { key, value }).then(() => saved(key), (e) => (say(String(e), true), load(true)))));
  load();
  return {
    git: [
      ...IDENTITY.map(([, label], i) => row(label, fields[i])),
      row("Sign commits", h("label", {}, sign, " Sign every commit with the signing key")),
      row(
        "Reuse fixes",
        h("label", {}, rerere, " Reuse recorded resolutions (git rerere)"),
        hint("When a conflict comes back, git resolves it the way you did before. The rebase still stops there."),
      ),
      // git gc writes it too: this keeps it current between two
      row("Big repositories", h("label", {}, graph, " Write the commit-graph on each fetch, so history loads up to 2× faster")),
    ],
  };
}

/** Once ever, at a first stop on conflicts with rerere off: it would replay these fixes next time. */
export function rerereTip() {
  if (store("rerere-tip")) return;
  invoke<string[]>("global_config").then((values) => {
    if (values[4] === "true") return;
    store("rerere-tip", "shown");
    toast("Tip: reuse your conflict fixes", "Turn on Reuse recorded resolutions in Settings. Git will then resolve a conflict it has seen before the way you did.", "info");
  });
}
