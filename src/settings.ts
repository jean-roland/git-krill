import { invoke } from "@tauri-apps/api/core";
import { homeDir } from "@tauri-apps/api/path";
import { busy, fetchMinutes, foldToOneGroup, oneGroupOpen, openSettings, repo, run } from "./repo";
import { COPILOT, ReviewerList, membersOf, ownersOf, reviewerLists, setReviewerLists } from "./pr";
import { $, ICONS, MenuItem, ask, askName, dateTimeText, h, ico, pickDir, pickName, pickNames, say, showMenu, store, svg, toast } from "./ui";

type Tools = { git: string; lfs: string; gh: string; lfsSetUp: boolean; lfsInUse: boolean; ghHosts: string[]; gitHelp: string };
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
  identityToast = toast("Git identity missing", "Commits need your name and email: fill them in under Git global config.", "err");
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
const newerToast = (v: string) => toast(`Git Krill ${v} is out`, `This is ${__BUILD__.version}. Get the new one at https://jean-roland.github.io/git-krill/`, "info", true);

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
  else say(v ? `Git Krill ${__BUILD__.version} is up to date` : "GitHub did not answer: try again later");
}

const state = (ok: boolean, text: string) => h("span", { className: ok ? "set-ok" : "set-bad", textContent: `${ok ? "✓" : "✗"} ${text}` });

/** The Settings tab: the tools krill leans on, background fetch, the update check, tab groups, the editor, the folder pickers' start, the global git identity, conflict replay and this build. */
export function renderSettings() {
  const tools = h("div", {}, ...checking()), global = globalRows();
  $("settings-box").replaceChildren(
    h("h1", {}, "Settings", h("small", { className: "set-build", textContent: `Build: ${__BUILD__.version} (${__BUILD__.id}), ${dateTimeText(__BUILD__.time)}`, title: "This build: its version, its commit, then when it was built" })),
    h("div", { className: "head" }, "Tool status ", h("button", { className: "set-again", innerHTML: `${svg(ICONS.sync)}Refresh`, title: "Check the tools again", onclick: () => paintTools(tools, true) })),
    tools,
    h("div", { className: "head", textContent: "Background fetch" }),
    ...fetchRows(),
    h("div", { className: "head" }, "Updates ", h("button", { className: "set-again", innerHTML: `${svg(ICONS.sync)}Check now`, title: "Ask GitHub for the latest release now", onclick: checkNow })),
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
        ? [state(false, version(t.lfs)), note("Installed after Git Krill started: restart it")]
        : [state(true, version(t.lfs))];
  const gh = !t.gh
    ? [state(false, "Not installed"), note("Optional: lets the server verify commit signatures")]
    : !t.ghHosts.length
      ? [state(false, `${version(t.gh)}, signed in nowhere`), note("Run `gh auth login` for each server you push to")]
      : [state(true, version(t.gh)), note(`signed in to ${t.ghHosts.join(", ")}`)];
  box.replaceChildren(row("git", ...(t.git ? [state(true, version(t.git))] : [state(false, "Not found: Git Krill needs it"), note(t.gitHelp)])), row("git-lfs", ...lfs), row("gh", ...gh));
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
    row("Every", every, note("Also when the window or a tab comes back, at most once a minute.")),
  ];
}

function updateRow() {
  const on = h("input", { type: "checkbox", checked: store("update-check") !== "off" });
  on.onchange = () => store("update-check", on.checked ? "on" : "off");
  return row("Check", h("label", {}, on, " At startup, say when a newer release is out"), hint("One request to GitHub per start."));
}

function groupRow() {
  const one = h("input", { type: "checkbox", checked: oneGroupOpen() });
  one.onchange = () => {
    store("one-group", one.checked ? "on" : "off");
    if (one.checked) foldToOneGroup();
  };
  return row("Groups", h("label", {}, one, " One group open at a time: opening one folds the others"));
}

/** The reviewer lists, each with its reviewers to take off or add to and a Delete, then New list. */
function reviewerListsRow() {
  const box = h("div", { className: "rl-lists" });
  // the list at `at` changed by `change`, or deleted when it gives null
  const update = (at: number, change: (l: ReviewerList) => ReviewerList | null) => {
    const lists = reviewerLists(), changed = change(lists[at]);
    lists.splice(at, 1, ...(changed ? [changed] : []));
    setReviewerLists(lists);
    paint();
  };
  const chip = (at: number, login: string) => {
    const off = h("button", { title: `Take ${login} off the list`, innerHTML: svg(ICONS.close), onclick: () => update(at, (l) => ({ ...l, logins: l.logins.filter((x) => x !== login) })) });
    return h("span", { className: "rl-chip" }, login, off);
  };
  const listBox = (l: ReviewerList, at: number) => {
    const drop = () => ask(`Delete reviewer list ${l.owner}/${l.name}?`, "Delete").then((ok) => ok && update(at, () => null));
    const head = h("div", { className: "rl-head" }, h("b", { textContent: `${l.owner}/${l.name}` }), h("button", { className: "set-again", innerHTML: `${svg(ICONS.trash)}Delete`, onclick: drop }));
    const add = h("button", { className: "set-again", innerHTML: `${svg(ICONS.a)}Add reviewer`, onclick: (e: MouseEvent) => addReviewers(e, l, (login) => update(at, (x) => ({ ...x, logins: [...x.logins.filter((y) => y !== login), login] }))) });
    return h("div", { className: "rl" }, head, h("div", { className: "rl-people" }, ...l.logins.map((login) => chip(at, login)), add));
  };
  const paint = (): void => box.replaceChildren(...reviewerLists().map(listBox), h("button", { className: "set-again", innerHTML: `${svg(ICONS.a)}New list`, onclick: (e: MouseEvent) => newList(e, paint) }));
  paint();
  return row("Reviewer lists", box, hint("A pull request's Add asks a whole list in one pick, on its organization's repositories. Add can also save a pull request's reviewers as a list."));
}

/** A new reviewer list: its organization picked among those of the accounts gh is signed in with, then its name asked; `paint` shows it. */
async function newList(e: MouseEvent, paint: () => void) {
  // the window's click closes menus: this one may open before the click gets there
  e.stopPropagation();
  const hosts = (checked?.tools ?? (await checkTools())).ghHosts.map((x) => x.split(" ")[0]);
  const owners = (await busy(Promise.all(hosts.map(async (host) => (await ownersOf(host)).map((owner) => ({ host, owner })))))).flat();
  if (!owners.length) return say("No organization to pick: sign gh in first, with gh auth login", true);
  // the server too, when gh knows several
  const label = (o: { host: string; owner: string }) => (hosts.length > 1 ? `${o.owner} · ${o.host}` : o.owner);
  const create = (o: { host: string; owner: string }) => (name: string) => {
    if (reviewerLists().some((l) => l.host === o.host && l.owner === o.owner && l.name === name)) return say(`${o.owner}/${name} exists already`, true);
    setReviewerLists([...reviewerLists(), { ...o, name, logins: [] }]);
    paint();
  };
  const pick = (picked: string) => askName("List name", "", create(owners.find((o) => label(o) === picked)!));
  pickName({ title: "New list for", icon: ICONS.user }, owners.map(label), e.clientX, e.clientY, pick);
}

/** The picker of the members of list `l`'s organization and Copilot at click `e`, kept open, each one picked given to `add`; Other login… for anyone else. */
async function addReviewers(e: MouseEvent, l: ReviewerList, add: (login: string) => void) {
  e.stopPropagation();
  const members = [...(await busy(membersOf(l.host, l.owner))), COPILOT], added = new Set(l.logins);
  const other: MenuItem = ["Other login…", () => askName("GitHub login", "", add), "Someone the organization does not list, or a user's own repositories"];
  const pick = (login: string) => (added.add(login), add(login));
  pickNames({ title: `Add to ${l.owner}/${l.name}`, icon: ICONS.user }, { names: () => members.filter((m) => !added.has(m)), why: () => "", foot: () => [other], pick }, e.clientX, e.clientY);
}

function editorRow() {
  const cmd = h("input", { value: store("editor") ?? "", placeholder: "krill's own editor", spellcheck: false });
  cmd.onchange = () => (store("editor", cmd.value.trim()), say("Editor command saved"));
  return row("Open in editor", cmd, hint("Left empty, files open in krill's own editor: the WIP's File view. A command such as code -g {file}:{line} opens them elsewhere."));
}

function openDirRow() {
  const dir = h("input", { value: store("open-dir") ?? "", placeholder: "The desktop's choice", spellcheck: false });
  // the picker wants it absolute
  const save = async (p: string) => (store("open-dir", (dir.value = p.trim().replace(/^~(?=\/|$)/, await homeDir()))), say("Start folder saved"));
  dir.onchange = () => save(dir.value);
  const browse = h("button", { textContent: "Browse…", onclick: () => pickDir("Select start folder").then((p) => void (p && save(p))) });
  return row("Start folder", h("div", { className: "dlg-row" }, dir, browse), hint("Where Open repository (Ctrl+O), Init and Clone's Browse start."));
}

/** ~/.gitconfig's identity, conflict replay and commit-graph, saved field by field. */
function globalRows() {
  const fields = IDENTITY.map(([key, label]) => h("input", { spellcheck: false, required: key !== "user.signingkey", placeholder: key === "user.signingkey" ? "" : `Please fill in your ${label.toLowerCase()}`, onchange: (e: Event) => set(key, (e.target as HTMLInputElement).value.trim()) }));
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
        hint("A conflict resolved once is resolved alike next time; the rebase still stops there."),
      ),
      // git gc writes it too: this keeps it current between two
      row("Big repositories", h("label", {}, graph, " Write the commit-graph on each fetch: history loads up to 2× faster")),
    ],
  };
}

/** Once ever, at a first stop on conflicts with rerere off: it would replay these fixes next time. */
export function rerereTip() {
  if (store("rerere-tip")) return;
  invoke<string[]>("global_config").then((values) => {
    if (values[4] === "true") return;
    store("rerere-tip", "shown");
    toast("Tip: reuse your conflict fixes", "Turn on Reuse recorded resolutions in Settings: git then resolves a conflict it met before the way you did.", "info");
  });
}
