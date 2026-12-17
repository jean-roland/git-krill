mod askpass;
mod pty;
mod working_set;

use serde::Serialize;
use std::collections::HashSet;
use std::sync::OnceLock;
use std::io::{BufRead, Read, Seek, Write};
use tauri::Emitter;
#[cfg(unix)]
use std::os::unix::fs::DirBuilderExt;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

#[derive(Serialize)]
struct Commit {
    hash: String,
    parents: Vec<String>,
    author: String,
    time: i64,
    refs: Vec<String>,
    subject: String,
    body: String,
}

#[derive(Serialize)]
struct Change {
    path: String,
    old: Option<String>,
    code: String,
    // an unmerged path's two-letter status: UU, AA, DU...
    #[serde(skip_serializing_if = "Option::is_none")]
    conflict: Option<String>,
    // git-lfs stores it
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    lfs: bool,
    // a commit's own say on a submodule, from the modes it recorded; the work tree asks today's list
    #[serde(skip_serializing_if = "Option::is_none")]
    sub: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpInfo {
    state: String,
    current: String,
    incoming: String,
    // short hashes of the two sides
    current_commit: String,
    incoming_commit: String,
    // "1/3" while rebasing
    step: String,
    // what Continue commits
    message: String,
    // a rebase stopped at an edit step: Continue amends its commit, Skip would drop it
    editing: bool,
}

#[derive(Serialize)]
struct Status {
    branch: String,
    state: String,
    ahead: Option<u32>,
    behind: Option<u32>,
    staged: Vec<Change>,
    unstaged: Vec<Change>,
}

#[derive(Serialize)]
struct CommitInfo {
    message: String,
    email: String,
    // git's %G?: G good, U good from an untrusted key, E no key here to check, B bad, X/Y expired, R revoked, N unsigned
    sign: String,
    files: Vec<Change>,
}

#[derive(Serialize)]
struct Ref {
    name: String,
    hash: String,
    upstream: String,
    track: String,
    // where a push sends a local branch, "<remote>/<name there>"; empty for none, a remote branch or a tag
    push: String,
}

#[derive(Serialize)]
struct Stash {
    name: String,
    hash: String,
    parents: Vec<String>,
    subject: String,
}

#[derive(Serialize)]
struct Submodule {
    name: String,
    path: String,
    url: String,
    // the commit HEAD records, empty before the first commit that adds it
    recorded: String,
    // the commit checked out in it, empty when not initialized
    head: String,
    // changes to its tracked files, untracked files in it
    modified: bool,
    untracked: bool,
    // its checkout against the recorded commit, when it differs and both are known
    ahead: Option<u32>,
    behind: Option<u32>,
}

#[derive(Serialize)]
struct Project {
    // its folder under the repo tool's top, as .repo/project.list names it; .repo/manifests for the manifest's checkout
    path: String,
    // empty when detached
    branch: String,
    head: String,
    // against its upstream, none without one
    ahead: Option<u32>,
    behind: Option<u32>,
    // tracked files changed, staged or not; untracked files
    changed: u32,
    untracked: u32,
    // its linked worktrees, beside its own folder: [folder, branch], the branch empty when detached
    worktrees: Vec<(String, String)>,
    // why git could not read it (its folder gone, not a repository), empty when read; the fields above are then empty
    error: String,
}

#[derive(Serialize)]
struct Worktree {
    path: String,
    head: String,
    // empty when detached
    branch: String,
    locked: bool,
    // its folder is gone: `git worktree prune` drops it
    prunable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Refs {
    refs: Vec<Ref>,
    // full names of the refs/remotes/<x>/… of no configured remote that point at a commit, as a pull request head fetched by hand: in no Ref, shown to be deleted
    strays: Vec<String>,
    stashes: Vec<Stash>,
    remotes: Vec<String>,
    // the main worktree first
    worktrees: Vec<Worktree>,
    submodules: Vec<Submodule>,
    // the repository this one is a submodule of, empty when none
    superproject: String,
    // the repo tool's top folder when this is one of its checkouts, else empty
    repo_top: String,
    // it stores files with git-lfs
    lfs: bool,
    // why git-lfs cannot serve it: "missing" (not installed, told for any repository: no Track), "unset" (no `git lfs install`), else empty
    lfs_problem: &'static str,
}

#[derive(Serialize)]
struct Blob {
    text: String,
    exists: bool,
    binary: bool,
    // too big to load unasked: its size in bytes
    large: Option<u64>,
    // a git-lfs pointer in git: "here" when its object was read instead, "missing" when it is not downloaded
    lfs: &'static str,
}

/// \brief A program krill runs: on Windows without the console window it would flash up.
fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut c = Command::new(program);
    // CREATE_NO_WINDOW
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut c, 0x0800_0000);
    c
}

/// \brief The desktop's own opener: the default app for a file, the file manager for a folder, the browser for a link.
const fn opener() -> &'static str {
    if cfg!(windows) { "explorer" } else if cfg!(target_os = "macos") { "open" } else { "xdg-open" }
}

/// \brief The user's home folder, empty when unknown.
fn home() -> PathBuf {
    std::env::home_dir().unwrap_or_default()
}

/// \brief A git command in `repo`; with `ask`, ssh and https prompts reach krill's dialog, without they fail at once and say so.
fn git_command(repo: &str, args: &[&str], ask: bool) -> Command {
    let mut git = command("git");
    git.current_dir(repo);
    // git-lfs set up but gone: its filter would fail every command, without it LFS files read as their pointers
    if !lfs_installed() {
        git.args(["-c", "filter.lfs.process=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.clean=", "-c", "filter.lfs.required=false"]);
    }
    git.args(args)
        // never block on an editor or a credential prompt: there is no tty
        .env("GIT_EDITOR", "true")
        .env("GIT_TERMINAL_PROMPT", "0")
        // paths from the UI are names, not globs: `f[12].c` must not also match f1.c
        .env("GIT_LITERAL_PATHSPECS", "1")
        // a status read in the background takes no index.lock: a git commit run meanwhile in a terminal would fail on it
        .env("GIT_OPTIONAL_LOCKS", "0")
        // its messages are read here: in English whatever the user's language
        .env_remove("LC_ALL")
        .env("LC_MESSAGES", "C");
    askpass::env(&mut git, ask);
    // its own session, off the terminal krill may run from: ssh would wait there for a key passphrase
    #[cfg(unix)]
    unsafe { git.pre_exec(|| (libc::setsid() >= 0).then_some(()).ok_or_else(std::io::Error::last_os_error)) };
    git
}

// whether git-lfs runs here, None until asked: install_git forgets it, Git for Windows brings git-lfs
static LFS_INSTALLED: Mutex<Option<bool>> = Mutex::new(None);

/// \brief Whether git-lfs runs here, asked once a run and again after install_git: one installed by hand shows after a restart.
fn lfs_installed() -> bool {
    let mut known = LFS_INSTALLED.lock().unwrap_or_else(|e| e.into_inner());
    *known.get_or_insert_with(|| command("git").args(["lfs", "version"]).stdin(Stdio::null()).output().is_ok_and(|o| o.status.success()))
}

/// \brief How to get git here, for when it is missing.
const GIT_HELP: &str = if cfg!(windows) {
    // no link: a domain can change hands, a name to search for cannot mislead
    "Install Git for Windows, then restart Git Krill."
} else if cfg!(target_os = "macos") {
    "Run `xcode-select --install`, or install it with Homebrew, then restart Git Krill."
} else {
    "Install it with your package manager (for example `sudo apt install git`), then restart Git Krill."
};

/// \brief Install winget package `id`, behind its installer's admin prompt; blocks until it is done, then puts the first of `dirs` holding `exe` on this run's PATH.
/// \param dirs (environment variable, folder under it) where the installer puts `exe`
/// \param help how to install it by hand, said when winget is missing
#[cfg(windows)]
fn winget_install(id: &str, dirs: &[(&str, &str)], exe: &str, help: &str) -> Result<(), String> {
    let out = command("winget")
        .args(["install", "--id", id, "--exact", "--source", "winget", "--accept-package-agreements", "--accept-source-agreements"])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { format!("winget is not installed on this computer. {help}") } else { e.to_string() })?;
    // already installed but off PATH counts too: winget then fails, `exe` is there
    let found = dirs.iter().filter_map(|(var, sub)| Some(Path::new(&std::env::var_os(var)?).join(sub))).find(|d| d.join(exe).is_file());
    let Some(dir) = found else { return Err(output_text(&out)) };
    // krill's PATH predates the install
    let path = std::env::join_paths(std::iter::once(dir).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()))).map_err(|e| e.to_string())?;
    // SAFETY: std locks the environment on Windows
    unsafe { std::env::set_var("PATH", path) };
    Ok(())
}

/// \brief Install Git for Windows with winget, behind its installer's admin prompt; blocks until it is done, then puts git on this run's PATH.
#[tauri::command(async)]
fn install_git() -> Result<(), String> {
    #[cfg(windows)]
    {
        winget_install("Git.Git", &[("ProgramFiles", r"Git\cmd"), ("LOCALAPPDATA", r"Programs\Git\cmd")], "git.exe", GIT_HELP)?;
        *LFS_INSTALLED.lock().unwrap_or_else(|e| e.into_inner()) = None;
        Ok(())
    }
    #[cfg(not(windows))]
    Err(GIT_HELP.to_string())
}

/// \brief How to get gh here, for when it is missing.
const GH_HELP: &str = if cfg!(windows) {
    "Or run `winget install --id GitHub.cli`."
} else if cfg!(target_os = "macos") {
    "Or run `brew install gh`."
} else {
    "Install it with your package manager, for example `sudo apt install gh`."
};

/// \brief Install the GitHub CLI with winget, behind its installer's admin prompt; blocks until it is done, then puts gh on this run's PATH.
#[cfg(windows)]
#[tauri::command(async)]
fn install_gh() -> Result<(), String> {
    winget_install("GitHub.cli", &[("ProgramFiles", "GitHub CLI")], "gh.exe", "Install the GitHub CLI with its own installer, then click Refresh.")
}

/// \brief Install the GitHub CLI with Homebrew; blocks until it is done. Homebrew's bin is on the login shell's PATH, which krill took at startup.
#[cfg(target_os = "macos")]
#[tauri::command(async)]
fn install_gh() -> Result<(), String> {
    let out = command("brew")
        .args(["install", "gh"])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { "Homebrew is not on the login shell's PATH. Install Homebrew or add it to the PATH in ~/.zprofile. You can also get gh from the GitHub CLI installer.".to_string() } else { e.to_string() })?;
    if out.status.success() { Ok(()) } else { Err(output_text(&out)) }
}

/// \brief No install from here: a package manager needs root. How to install gh, as the error.
#[cfg(not(any(windows, target_os = "macos")))]
#[tauri::command(async)]
fn install_gh() -> Result<(), String> {
    Err(GH_HELP.to_string())
}

/// \brief Git that would not start, missing said plainly: the window keys on "Git is not installed".
fn git_spawn_error(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::NotFound { format!("Git is not installed. {GIT_HELP}") } else { e.to_string() }
}

/// \brief The file KRILL_TRACE names, opened once: git runs and the window's calls are timed into it.
fn trace_file() -> Option<&'static Mutex<std::fs::File>> {
    static FILE: OnceLock<Option<Mutex<std::fs::File>>> = OnceLock::new();
    FILE.get_or_init(|| std::env::var_os("KRILL_TRACE").and_then(|p| std::fs::OpenOptions::new().create(true).append(true).open(p).ok()).map(Mutex::new)).as_ref()
}

/// \brief A line of the trace, after the milliseconds since krill started.
fn trace(line: &str) {
    static START: OnceLock<std::time::Instant> = OnceLock::new();
    let at = START.get_or_init(std::time::Instant::now).elapsed().as_millis();
    if let Some(Ok(mut f)) = trace_file().map(|f| f.lock()) {
        // one write, one line: a commit message spans several
        let _ = f.write_all(format!("{at:>8} {}\n", line.replace(['\n', '\r'], " ")).as_bytes());
    }
}

/// \brief A git argument as the trace shows it: a URL's user and password left out, the file is meant to be shared.
fn traced(arg: &str) -> String {
    let Some((scheme, rest)) = arg.split_once("://") else { return arg.to_string() };
    match rest[..rest.find('/').unwrap_or(rest.len())].rfind('@') {
        Some(at) => format!("{scheme}://…{}", &rest[at..]),
        None => arg.to_string(),
    }
}

/// \brief Whether KRILL_TRACE is on: the window then sends its own timings.
#[tauri::command]
fn tracing() -> bool {
    trace_file().is_some()
}

// where a panic leaves what it said: the release build aborts, its terminal gone or never there; read once by last_crash
static CRASH_FILE: OnceLock<PathBuf> = OnceLock::new();

/// \brief On a panic, before the abort: what it said written to `file`, and to the trace.
fn keep_panics(file: PathBuf) {
    let _ = CRASH_FILE.set(file);
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let text = format!("Git Krill {} on {}, thread {}\n{info}\n", env!("CARGO_PKG_VERSION"), std::env::consts::OS, std::thread::current().name().unwrap_or("unnamed"));
        trace(&text);
        if let Some(file) = CRASH_FILE.get() {
            let _ = file.parent().map(std::fs::create_dir_all);
            let _ = std::fs::write(file, &text);
        }
        default(info);
    }));
}

/// \brief What the last run's panic said, once: its file is removed; "" for none.
#[tauri::command]
fn last_crash() -> String {
    let Some(file) = CRASH_FILE.get() else { return String::new() };
    let text = std::fs::read_to_string(file).unwrap_or_default();
    let _ = std::fs::remove_file(file);
    text
}

/// \brief Where the update check reads the latest published version: the landing page, KRILL_UPDATE_URL when set, an empty one for no check (the tests' default).
/// GitHub's API allows 60 requests an hour per address, shared by a whole office; GitHub Pages has no such limit.
#[tauri::command]
fn update_url() -> String {
    std::env::var("KRILL_UPDATE_URL").unwrap_or_else(|_| "https://jean-roland.github.io/git-krill/".into())
}

/// \brief A diff as compared across commits, byte for byte: whitespace, line endings, context lines and modes exact; without the hunks' line numbers and the blob ids, which shift with what came before.
fn change_key(diff: &[u8]) -> Vec<u8> {
    let mut key = Vec::new();
    // a diff's own lines are never empty: an empty one is a separator
    for line in diff.split(|&b| b == b'\n').filter(|l| !l.is_empty() && !l.starts_with(b"index ")) {
        key.extend_from_slice(if line.starts_with(b"@@ ") { b"@@" } else { line });
        key.push(b'\n');
    }
    key
}

/// \brief How many of the oldest of `commits` (oldest first) `base` already holds together: a commit of base's since the branch left it makes exactly their combined change, context and whitespace included, as a squash merge of them does. A deletion, a mode change, a move or a partial revert on top makes another change; a squash made after base changed the lines around is missed, nothing dropped. The most that do: a later commit may redo an earlier one's line.
#[tauri::command(async)]
fn already_in(repo: String, base: String, commits: Vec<String>) -> Result<usize, String> {
    let base = not_option(&base)?;
    let Some(last) = commits.last() else { return Ok(0) };
    let fork = git(&repo, &["merge-base", base, "HEAD"])?.trim().to_string();
    let diff = ["diff-tree", "-p", "--binary", "--no-renames"];
    // base's commits on the branch's files only: a long-lived base has many others
    let paths = git(&repo, &["diff-tree", "-r", "-z", "--name-only", "--no-renames", &fork, not_option(last)?])?;
    let range = format!("{fork}..{base}");
    let mut list = vec!["rev-list", "--no-merges", range.as_str(), "--"];
    list.extend(paths.split('\0').filter(|p| !p.is_empty()));
    let theirs = git(&repo, &list)?;
    if theirs.trim().is_empty() {
        return Ok(0);
    }
    // a NUL ahead of each commit's diff
    let made = git_bytes(&repo, &[&diff[..], &["--stdin", "--format=%x00"]].concat(), Some(theirs.as_bytes()))?;
    let keys: HashSet<Vec<u8>> = made.split(|&b| b == 0).map(change_key).filter(|k| !k.is_empty()).collect();
    let (mut held, mut before) = (0, Vec::new());
    for (k, c) in commits.iter().enumerate() {
        let key = change_key(&git_bytes(&repo, &[&diff[..], &[fork.as_str(), not_option(c)?]].concat(), None)?);
        // a commit changing nothing more is no part of what base holds
        if !key.is_empty() && key != before && keys.contains(&key) {
            held = k + 1;
        }
        before = key;
    }
    Ok(held)
}

/// \brief A line of the window's timings into the trace.
#[tauri::command]
fn trace_line(line: String) {
    trace(&line);
}

/// \brief Run git, `input` on its stdin.
fn git_cmd(repo: &str, args: &[&str], input: Option<&[u8]>, ask: bool) -> Result<Output, String> {
    let started = std::time::Instant::now();
    let mut git = git_command(repo, args, ask);
    git.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    // a folder gone fails to start git the same way as git gone
    let mut child = git.spawn().map_err(|e| if Path::new(repo).is_dir() { git_spawn_error(e) } else { format!("{repo} no longer exists") })?;
    if let Some(data) = input {
        // fed from aside: git answers as it reads, and with its output unread it would stop reading
        let (mut stdin, data) = (child.stdin.take().unwrap(), data.to_vec());
        std::thread::spawn(move || stdin.write_all(&data));
    }
    // off the async pool while it waits: a fetch can hang for minutes on a dead network
    let out = tokio::task::block_in_place(|| child.wait_with_output()).map_err(|e| e.to_string());
    if trace_file().is_some() {
        trace(&format!("{:>6}ms git {}", started.elapsed().as_millis(), args.iter().map(|a| traced(a)).collect::<Vec<_>>().join(" ").chars().take(160).collect::<String>()));
    }
    out
}

/// \brief All git said, stdout then stderr; a progress line it redrew after carriage returns only as it ended.
fn output_text(out: &Output) -> String {
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    text.lines().map(|l| l.rsplit('\r').find(|s| !s.trim().is_empty()).unwrap_or("")).collect::<Vec<_>>().join("\n").trim().to_string()
}

/// \brief A git progress line's step and percent: "remote: Counting objects:  42% (21/50)" gives ("Counting objects", 42).
fn progress(line: &str) -> Option<(&str, u32)> {
    let (step, rest) = line.trim_start_matches("remote: ").trim().split_once(':')?;
    Some((step, rest.trim_start().split_once('%')?.0.parse().ok()?))
}

/// \brief All git said, as the error when it failed.
fn report(out: Output) -> Result<String, String> {
    if out.status.success() { Ok(output_text(&out)) } else { Err(output_text(&out)) }
}

/// \brief Git's stdout; all it said is the error.
fn git_bytes(repo: &str, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>, String> {
    let out = git_cmd(repo, args, input, true)?;
    if out.status.success() { Ok(out.stdout) } else { Err(output_text(&out)) }
}

fn git(repo: &str, args: &[&str]) -> Result<String, String> {
    git_bytes(repo, args, None).map(|o| String::from_utf8_lossy(&o).into_owned())
}

/// \brief Like `git` but keeps stderr on success too: push and fetch report there.
fn git_with_stderr(repo: &str, args: &[&str]) -> Result<String, String> {
    report(git_cmd(repo, args, None, true)?)
}

/// \brief Let a launched app run on its own; reaped so it does not linger as a zombie.
fn reap(mut child: std::process::Child) {
    std::thread::spawn(move || child.wait());
}

/// \brief Repo-relative path, refusing anything that escapes the work tree.
fn work_path(repo: &str, path: &str) -> Result<PathBuf, String> {
    let p = Path::new(path);
    if p.is_absolute() || p.components().any(|c| c == Component::ParentDir) {
        return Err(format!("Invalid path: {path}"));
    }
    Ok(Path::new(repo).join(p))
}

/// \brief `work_path` of a file that must be there.
fn existing_path(repo: &str, path: &str) -> Result<PathBuf, String> {
    let p = work_path(repo, path)?;
    if p.exists() { Ok(p) } else { Err(format!("{path} is not in the working tree")) }
}

/// \brief Refs, hashes, remote names and URLs from the UI, refusing option injection.
fn not_option(arg: &str) -> Result<&str, String> {
    if arg.is_empty() || arg.starts_with('-') {
        return Err(format!("Invalid revision: {arg}"));
    }
    Ok(arg)
}

/// \brief The repository's git folder: a linked worktree's, or the repo tool's, is elsewhere.
fn git_dir(repo: &str) -> Result<PathBuf, String> {
    // a plain .git folder, read off the disk: a git run less on each refresh; a .git file (worktree, submodule) asks git
    let dot = Path::new(repo).join(".git");
    if dot.is_dir() {
        return Ok(dot);
    }
    Ok(PathBuf::from(git(repo, &["rev-parse", "--absolute-git-dir"])?.trim()))
}

fn current_branch(repo: &str) -> Result<String, String> {
    Ok(git(repo, &["branch", "--show-current"])?.trim().to_string())
}

/// \brief A commit from the log fields hash, parents, author and time; the caller fills the rest.
fn commit_of(f: &[&str]) -> Commit {
    Commit {
        hash: f[0].to_string(),
        parents: f[1].split_whitespace().map(String::from).collect(),
        author: f[2].to_string(),
        time: f[3].parse().unwrap_or(0),
        refs: Vec::new(),
        subject: String::new(),
        body: String::new(),
    }
}

fn op_state(repo: &str) -> Result<String, String> {
    let dir = git_dir(repo)?;
    let state = [
        ("rebase-merge", "rebase"),
        ("rebase-apply", "rebase"),
        ("MERGE_HEAD", "merge"),
        ("CHERRY_PICK_HEAD", "cherry-pick"),
        ("REVERT_HEAD", "revert"),
    ]
    .iter()
    .find(|(f, _)| dir.join(f).exists())
    .map_or("", |(_, s)| s);
    Ok(state.to_string())
}

#[tauri::command]
fn initial_repo() -> String {
    std::env::args().nth(1).unwrap_or_default()
}

#[tauri::command(async)]
fn init(path: String) -> Result<String, String> {
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    git(&path, &["init"])
}

/// \brief `p` with a leading `~/` meaning the home folder, as in a shell.
fn home_path(p: &str) -> String {
    p.strip_prefix("~/").map_or(p.to_string(), |r| home().join(r).to_string_lossy().into_owned())
}

// the clone running, for Cancel to stop; ponytail: one at a time, a second one started meanwhile takes the slot
static CLONE: Mutex<Option<u32>> = Mutex::new(None);

/// \brief Clone `url` into `parent`/`name`, creating `parent` if needed, git's progress sent as "clone-progress" [step, percent]; returns the new work tree.
#[tauri::command(async)]
fn clone(app: tauri::AppHandle, parent: String, url: String, name: String) -> Result<String, String> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') {
        return Err(format!("Invalid folder name: {name}"));
    }
    let parent = home_path(&parent);
    std::fs::create_dir_all(&parent).map_err(|e| format!("{parent}: {e}"))?;
    let (started, target) = (std::time::Instant::now(), Path::new(&parent).join(&name));
    let existed = target.exists();
    let mut git = git_command(&parent, &["clone", "--progress", "--", &url, &name], true);
    let mut child = git.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().map_err(git_spawn_error)?;
    *CLONE.lock().unwrap() = Some(child.id());
    let err = child.stderr.take().ok_or("no stderr")?;
    // git redraws a progress line after a carriage return; the other lines are what an error says
    let (said, status) = tokio::task::block_in_place(|| {
        let mut said = String::new();
        for part in std::io::BufReader::new(err).split(b'\r').map_while(Result::ok) {
            for line in String::from_utf8_lossy(&part).lines().filter(|l| !l.trim().is_empty()) {
                match progress(line) {
                    Some(step) => {
                        let _ = app.emit("clone-progress", step);
                    }
                    None => said += &format!("{line}\n"),
                }
            }
        }
        (said, child.wait())
    });
    CLONE.lock().unwrap().take_if(|id| *id == child.id());
    if trace_file().is_some() {
        trace(&format!("{:>6}ms git clone {}", started.elapsed().as_millis(), traced(&url)));
    }
    if !status.map_err(|e| e.to_string())?.success() {
        // git cleans up after itself, but not when Windows ends it
        if !existed {
            let _ = std::fs::remove_dir_all(&target);
        }
        return Err(said.trim().to_string());
    }
    Ok(target.to_string_lossy().into_owned())
}

/// \brief Stop the clone running, if any.
#[tauri::command]
fn clone_cancel() {
    kill_group(CLONE.lock().unwrap().take());
}

/// \brief The superproject's folder when `repo` is a submodule, else empty; asked once a run for each folder.
fn superproject(repo: &str) -> Result<String, String> {
    static KNOWN: OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> = OnceLock::new();
    let known = KNOWN.get_or_init(Default::default);
    if let Some(s) = known.lock().map_err(|e| e.to_string())?.get(repo) {
        return Ok(s.clone());
    }
    let s = git(repo, &["rev-parse", "--show-superproject-working-tree"])?.trim().to_string();
    known.lock().map_err(|e| e.to_string())?.insert(repo.to_string(), s.clone());
    Ok(s)
}

#[tauri::command(async)]
fn refs(repo: String) -> Result<Refs, String> {
    // all at once: on Windows each git run takes tens of milliseconds just to start
    let repo = repo.as_str();
    // off the async pool while the threads run, as each git run is
    let (remotes, out, stashes, worktrees, superproject, submodules) = tokio::task::block_in_place(|| std::thread::scope(|s| {
        let run = |args: &'static [&'static str]| s.spawn(move || git(repo, args));
        let push = s.spawn(|| push_config(repo));
        let [remotes, out, stashes, worktrees] = [
            run(&["remote"]),
            run(&["for-each-ref", "--format=%(refname)%00%(objectname)%00%(*objectname)%00%(upstream:short)%00%(upstream:track)%00%(push:remotename)%00%(push)%00%(upstream:remotename)", "refs/heads", "refs/remotes", "refs/tags"]),
            run(&["stash", "list", "--format=%gd%x00%H%x00%P%x00%gs"]),
            run(&["worktree", "list", "--porcelain"]),
        ];
        let (superproject, submodules) = (s.spawn(|| superproject(repo)), s.spawn(|| submodules(repo)));
        let gone = |_| "A git command crashed".to_string();
        (
            remotes.join().map_err(gone),
            out.join().map_err(gone).map(|out| (out, push.join().unwrap_or_default())),
            stashes.join().map_err(gone),
            worktrees.join().map_err(gone),
            superproject.join().map_err(gone),
            submodules.join().map_err(gone),
        )
    }));
    let remotes: Vec<String> = remotes??.lines().map(String::from).collect();
    // refs/remotes/<x>/ of no configured remote: the `repo` tool's m/<branch> pointer, a pull request head fetched by hand
    let stray = |name: &str| name.strip_prefix("refs/remotes/").is_some_and(|r| !remotes.iter().any(|m| r.starts_with(&format!("{m}/"))));
    let (out, push) = out?;
    let out = out?;
    let refs = out
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\0').collect();
            let push = f.get(5..8).zip(f[0].strip_prefix("refs/heads/")).and_then(|(p, b)| push_dest(p[0], p[1], p[2], b, &push));
            // annotated tags point at the tag object, the commit is the peeled one
            (f.len() == 8 && !f[0].ends_with("/HEAD") && !stray(f[0])).then(|| Ref {
                name: f[0].to_string(),
                hash: if f[2].is_empty() { f[1] } else { f[2] }.to_string(),
                upstream: f[3].to_string(),
                track: f[4].to_string(),
                push: push.map(|(remote, there)| format!("{remote}/{}", there.trim_start_matches("refs/heads/"))).unwrap_or_default(),
            })
        })
        .collect();
    // the repo tool's m/<branch>: its remote branch, symbolic, or the commit a pinned manifest names
    let strays = out.lines().filter_map(|l| l.split('\0').next()).filter(|r| stray(r) && !r.starts_with("refs/remotes/m/")).map(String::from).collect();
    let stashes = stashes??
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\0').collect();
            (f.len() == 4).then(|| Stash {
                name: f[0].to_string(),
                hash: f[1].to_string(),
                parents: f[2].split_whitespace().map(String::from).collect(),
                // the message alone: git prefixes "On <branch>: " (or "WIP on"), and a refname holds no ':'
                subject: f[3].split_once(": ").filter(|(on, _)| on.starts_with("On ") || on.starts_with("WIP on ")).map_or(f[3], |(_, msg)| msg).to_string(),
            })
        })
        .collect();
    let mut worktrees: Vec<Worktree> = worktrees??
        .split("\n\n")
        .filter_map(|block| {
            let mut w = Worktree { path: String::new(), head: String::new(), branch: String::new(), locked: false, prunable: false };
            for l in block.lines() {
                let (key, value) = l.split_once(' ').unwrap_or((l, ""));
                match key {
                    "worktree" => w.path = value.into(),
                    "HEAD" => w.head = value.into(),
                    "branch" => w.branch = value.trim_start_matches("refs/heads/").into(),
                    "locked" => w.locked = true,
                    "prunable" => w.prunable = true,
                    _ => {}
                }
            }
            (!w.path.is_empty()).then_some(w)
        })
        .collect();
    let mut repo_top = String::new();
    if let Some(main) = worktrees.first_mut() {
        (main.path, repo_top) = main_folder(&main.path);
    }
    // a clone made without git-lfs has no lfs folder yet, only the attributes
    let lfs = lfs_dir(repo).is_ok_and(|d| d.is_dir()) || std::fs::read_to_string(Path::new(repo).join(".gitattributes")).is_ok_and(|a| a.contains("filter=lfs"));
    let lfs_problem = if lfs || !lfs_installed() { lfs_problem(repo) } else { "" };
    Ok(Refs { refs, strays, stashes, remotes, worktrees, submodules: submodules??, superproject: superproject??, repo_top, lfs, lfs_problem })
}

/// \brief Why git-lfs cannot serve `repo`: "missing", "unset" or "" when it can.
fn lfs_problem(repo: &str) -> &'static str {
    if !lfs_installed() {
        return "missing";
    }
    // `git lfs install` sets its filter, for the user or this repository
    if git(repo, &["config", "--get-regexp", r"^filter\.lfs\."]).is_err() { "unset" } else { "" }
}

/// \brief The main worktree's folder from what `git worktree list` names, and the repo tool's top folder when it is one of its checkouts.
fn main_folder(listed: &str) -> (String, String) {
    // the repo tool's checkouts name their git dir <top>/.repo/projects/<path>.git, its manifest's <top>/.repo/manifests.git: their folder is <top>/<path>, <top>/.repo/manifests
    let project = listed.split_once("/.repo/projects/").map(|(top, rest)| (top, format!("{top}/{}", rest.trim_end_matches(".git"))));
    let found = project.or_else(|| listed.strip_suffix("/.repo/manifests.git").map(|top| (top, format!("{top}/.repo/manifests"))));
    if let Some((top, folder)) = found {
        if Path::new(&folder).join(".git").exists() {
            return (folder, top.to_string());
        }
    }
    (listed.to_string(), String::new())
}

/// \brief The projects of the repo tool's checkout at `top`, each with its branch and changes; asked in parallel.
#[tauri::command(async)]
fn repo_projects(top: String) -> Result<Vec<Project>, String> {
    // none before the first sync: the manifest's checkout alone
    let list = std::fs::read_to_string(Path::new(&top).join(".repo/project.list")).unwrap_or_default();
    // the manifest's checkout first: the list leaves it out, `repo sync` updates it too
    let manifest = Path::new(&top).join(".repo/manifests/.git").exists().then_some(".repo/manifests");
    let (top, paths) = (&top, manifest.into_iter().chain(list.lines().filter(|l| !l.is_empty())).collect::<Vec<_>>());
    // a few at a time: two git runs per project at once run out of file descriptors on a big manifest
    let workers = std::thread::available_parallelism().map_or(4, |n| n.get()).min(8);
    let next = AtomicUsize::new(0);
    let mut found: Vec<(usize, Project)> = tokio::task::block_in_place(|| {
        std::thread::scope(|s| {
            let jobs: Vec<_> = (0..workers)
                .map(|_| {
                    s.spawn(|| {
                        let mut mine = Vec::new();
                        loop {
                            let i = next.fetch_add(1, Ordering::Relaxed);
                            let Some(path) = paths.get(i) else { break mine };
                            mine.push((i, project(top, path)));
                        }
                    })
                })
                .collect();
            jobs.into_iter().filter_map(|j| j.join().ok()).flatten().collect()
        })
    });
    found.sort_by_key(|(i, _)| *i);
    Ok(found.into_iter().map(|(_, p)| p).collect())
}

/// \brief Project `path` of the repo tool's checkout at `top` alone: the open tab's, asked again between two asks of them all.
#[tauri::command(async)]
fn repo_project(top: String, path: String) -> Project {
    project(&top, &path)
}

/// \brief Project `path` of the repo tool's checkout at `top`: its branch, its changes and its worktrees.
fn project(top: &str, path: &str) -> Project {
    let dir = format!("{top}/{path}");
    let mut p = Project { path: path.into(), branch: String::new(), head: String::new(), ahead: None, behind: None, changed: 0, untracked: 0, worktrees: Vec::new(), error: String::new() };
    let status = match git(&dir, &["status", "--porcelain=v2", "--branch", "-z"]) {
        Ok(s) => s,
        Err(e) => {
            p.error = e.lines().next().unwrap_or("not readable").to_string();
            return p;
        }
    };
    // a rename's entry is followed by its old path, a field of its own
    let mut old_path = false;
    for e in status.split('\0') {
        if std::mem::take(&mut old_path) {
            continue;
        }
        if let Some(oid) = e.strip_prefix("# branch.oid ") {
            p.head = oid.chars().take(7).collect();
        } else if let Some(b) = e.strip_prefix("# branch.head ") {
            p.branch = if b == "(detached)" { String::new() } else { b.into() };
        } else if let Some((a, b)) = e.strip_prefix("# branch.ab ").and_then(|ab| ab.split_once(' ')) {
            p.ahead = a.trim_start_matches('+').parse().ok();
            p.behind = b.trim_start_matches('-').parse().ok();
        } else if e.starts_with("? ") {
            p.untracked += 1;
        } else if e.starts_with("1 ") || e.starts_with("u ") {
            p.changed += 1;
        } else if e.starts_with("2 ") {
            p.changed += 1;
            old_path = true;
        }
    }
    // one block per worktree, "worktree <folder>" then "branch refs/heads/<name>" or "detached"; the first is the project's own
    let listed = git(&dir, &["worktree", "list", "--porcelain"]).unwrap_or_default();
    p.worktrees = listed
        .split("\n\n")
        .skip(1)
        .filter_map(|block| {
            let folder = block.lines().find_map(|l| l.strip_prefix("worktree "))?;
            let branch = block.lines().find_map(|l| l.strip_prefix("branch refs/heads/")).unwrap_or("");
            Some((folder.to_string(), branch.to_string()))
        })
        .collect();
    p
}

/// \brief The submodules `.gitmodules` lists, with their state; git is asked again only about the ones that changed.
fn submodules(repo: &str) -> Result<Vec<Submodule>, String> {
    if !Path::new(repo).join(".gitmodules").exists() {
        return Ok(Vec::new());
    }
    let mut subs: Vec<Submodule> = Vec::new();
    // "submodule.<name>.path\n<value>", the name may hold dots and spaces; none at all fails
    for l in git(repo, &["config", "-z", "-f", ".gitmodules", "--get-regexp", r"^submodule\..*\.(path|url)$"]).unwrap_or_default().split('\0') {
        let Some((key, value)) = l.split_once('\n') else { continue };
        let Some((name, field)) = key.strip_prefix("submodule.").and_then(|k| k.rsplit_once('.')) else { continue };
        let i = subs.iter().position(|s| s.name == name).unwrap_or_else(|| {
            subs.push(Submodule { name: name.into(), path: String::new(), url: String::new(), recorded: String::new(), head: String::new(), modified: false, untracked: false, ahead: None, behind: None });
            subs.len() - 1
        });
        if field == "path" { subs[i].path = value.into() } else { subs[i].url = value.into() }
    }
    subs.retain(|s| !s.path.is_empty());
    let paths: Vec<String> = subs.iter().map(|s| s.path.clone()).collect();
    let mut args = vec!["ls-tree", "HEAD", "--"];
    args.extend(paths.iter().map(String::as_str));
    // "160000 commit <sha>\t<path>"; no HEAD yet: nothing recorded
    for l in git(repo, &args).unwrap_or_default().lines() {
        let Some((meta, path)) = l.split_once('\t') else { continue };
        if let Some(sub) = subs.iter_mut().find(|s| s.path == path) {
            sub.recorded = meta.rsplit(' ').next().unwrap_or("").into();
        }
    }
    let mut args = vec!["status", "--porcelain=v2", "-z", "--"];
    args.extend(paths.iter().map(String::as_str));
    // "1 XY S<c><m><u> ..." for a changed submodule: c its commit moved, m tracked changes, u untracked files
    let status = git(repo, &args)?;
    for e in status.split('\0').filter(|e| e.starts_with("1 ") || e.starts_with("2 ")) {
        // a rename has its score before the path
        let n = if e.starts_with("2 ") { 10 } else { 9 };
        let f: Vec<&str> = e.splitn(n, ' ').collect();
        let Some(sub) = f.get(n - 1).and_then(|p| subs.iter_mut().find(|s| s.path == *p)) else { continue };
        let (xy, flags) = (f[1], f[2].as_bytes());
        sub.modified = flags.get(2) == Some(&b'M');
        sub.untracked = flags.get(3) == Some(&b'U');
        // its checkout left the recorded commit: in the index (staged, or newly added) or in its own folder
        if xy.starts_with(['M', 'A']) || flags.get(1) == Some(&b'C') {
            sub.head = "?".into();
        }
    }
    for sub in &mut subs {
        let dir = Path::new(repo).join(&sub.path);
        if !dir.join(".git").exists() {
            sub.head.clear();
            continue;
        }
        if sub.head != "?" {
            sub.head = sub.recorded.clone();
            continue;
        }
        let d = dir.to_string_lossy();
        sub.head = git(&d, &["rev-parse", "HEAD"])?.trim().into();
        let counts = git(&d, &["rev-list", "--left-right", "--count", &format!("{}...HEAD", sub.recorded)]).ok();
        let mut counts = counts.iter().flat_map(|c| c.split_whitespace()).filter_map(|n| n.parse().ok());
        (sub.behind, sub.ahead) = (counts.next(), counts.next());
    }
    Ok(subs)
}

#[tauri::command(async)]
fn repo_root(path: String) -> Result<String, String> {
    Ok(git(&path, &["rev-parse", "--show-toplevel"])?.trim().to_string())
}

// a folder of repositories is searched this deep, as zephyr's modules/hal/nordic or a repo tool's prebuilts/clang/host/linux-x86
const FIND_DEPTH: usize = 6;
// folders read at most: a home folder opened by mistake still answers; TODO: bench
const FIND_DIRS: usize = 50_000;

/// \brief The git repositories in folder `dir`, which is none, as (path in it, full path), A-Z: a repo tool checkout's from its project list, nested ones included; else each one found is not searched further, nor hidden folders, links or names that are not UTF-8.
#[tauri::command(async)]
fn find_repos(dir: String) -> Vec<(String, String)> {
    let Ok(top) = std::fs::canonicalize(home_path(&dir)) else { return vec![] };
    let is_repo = |p: &Path| p.join(".git").exists();
    // a line leading out of the checkout, absolute or through "..", is none of its projects
    let listed: Vec<(String, PathBuf)> = std::fs::read_to_string(top.join(".repo/project.list"))
        .unwrap_or_default()
        .lines()
        .filter(|l| !l.is_empty() && Path::new(l).is_relative() && !Path::new(l).components().any(|c| c == std::path::Component::ParentDir) && is_repo(&top.join(l)))
        .map(|l| (l.to_string(), top.join(l)))
        .collect();
    // none listed or still there: the folder searched
    let mut found = if !listed.is_empty() {
        listed
    } else {
        tokio::task::block_in_place(|| {
            let (mut found, mut todo, mut read) = (vec![], vec![(top.clone(), 0)], 0);
            while let Some((folder, depth)) = todo.pop() {
                read += 1;
                if read > FIND_DIRS {
                    break;
                }
                for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
                    // the entry's own type: a link to a folder is no folder
                    let shown = entry.file_type().is_ok_and(|t| t.is_dir()) && !entry.file_name().to_string_lossy().starts_with('.');
                    if !shown {
                        continue;
                    }
                    let path = entry.path();
                    if is_repo(&path) {
                        found.push((path.strip_prefix(&top).unwrap_or(&path).to_string_lossy().into_owned(), path));
                    } else if depth + 1 < FIND_DEPTH {
                        todo.push((path, depth + 1));
                    }
                }
            }
            found
        })
    };
    found.sort();
    found.into_iter().filter_map(|(rel, path)| Some((rel, path.to_str()?.to_string()))).collect()
}

#[tauri::command(async)]
fn log(repo: String, limit: u32, hide: Vec<String>, show: Vec<String>) -> Result<Vec<Commit>, String> {
    let n = format!("-n{limit}");
    // hidden remotes and branches (ref patterns) leave the graph, stash commits drag their index/untracked parents into it
    let mut hidden: Vec<String> = hide.iter().map(|r| format!("--exclude={r}")).collect();
    // --all brings the other worktrees' HEADs too: a hidden branch checked out in one leaves with its HEAD
    if hide.iter().any(|r| r.starts_with("refs/heads/")) {
        let common = git(&repo, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
        for wt in std::fs::read_dir(Path::new(common.trim()).join("worktrees")).into_iter().flatten().flatten() {
            let head = std::fs::read_to_string(wt.path().join("HEAD")).unwrap_or_default();
            if head.strip_prefix("ref: ").is_some_and(|r| hide.iter().any(|h| h == r.trim())) {
                hidden.push(format!("--exclude=worktrees/{}/HEAD", wt.file_name().to_string_lossy()));
            }
        }
    }
    let mut args: Vec<&str> = vec!["log"];
    args.extend(hidden.iter().map(String::as_str));
    args.extend(["--exclude=refs/stash", "--all", "--topo-order", "--decorate=full", &n,
                 "--format=%H%x00%P%x00%an%x00%at%x00%D%x00%s%x00%b%x1e"]);
    // a stash base can be on no branch any more (rebased away): keep it so the stash has a row
    // a hidden remote's branches shown again: named outright, the patterns above only drop the ones --all brings
    for s in &show {
        args.push(not_option(s)?);
    }
    let bases = git(&repo, &["stash", "list", "--format=%P"])?;
    args.extend(bases.lines().filter_map(|l| l.split_whitespace().next()));
    let out = git(&repo, &args)?;
    Ok(out
        .split('\x1e')
        .filter_map(|rec| {
            let f: Vec<&str> = rec.trim_start_matches('\n').splitn(7, '\0').collect();
            (f.len() == 7).then(|| Commit {
                refs: f[4].split(", ").filter(|r| !r.is_empty()).map(String::from).collect(),
                subject: f[5].to_string(),
                body: f[6].trim().to_string(),
                ..commit_of(&f)
            })
        })
        .collect())
}

// a status this slow rehashed files whose stat changed (a checkout, a build touching them): lock-free, it never saves their new stat
const SLOW_STATUS: std::time::Duration = std::time::Duration::from_millis(300);
// repositories whose index was refreshed since their last fast status: one slow for another cause (untracked files, a network disk) takes index.lock once, not on every status
static REFRESHED: Mutex<std::collections::BTreeSet<String>> = Mutex::new(std::collections::BTreeSet::new());

#[tauri::command(async)]
fn status(repo: String) -> Result<Status, String> {
    let started = std::time::Instant::now();
    // v2 with --branch: the branch and how far it is from its upstream come in the same git run
    let out = git(&repo, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"])?;
    let slow = started.elapsed() > SLOW_STATUS;
    let first_slow = {
        let mut refreshed = REFRESHED.lock().unwrap();
        if slow {
            refreshed.insert(repo.clone())
        } else {
            refreshed.remove(&repo);
            false
        }
    };
    if first_slow {
        // saved aside, so the next statuses are fast again; it holds index.lock through its stat pass, and on another's fails harmlessly
        let repo = repo.clone();
        std::thread::spawn(move || git(&repo, &["update-index", "-q", "--refresh"]));
    }
    let (mut staged, mut unstaged) = (Vec::new(), Vec::new());
    let (mut branch, mut upstream, mut ahead, mut behind) = (String::new(), String::new(), None, None);
    let mut entries = out.split('\0').filter(|e| !e.is_empty());
    while let Some(e) = entries.next() {
        // "# branch.head main" or "(detached)"; "# branch.ab +1 -2" when it has an upstream
        if let Some(head) = e.strip_prefix("# branch.head ") {
            // a branch named "(detached)" reads the same: HEAD tells them apart
            branch = if head != "(detached)" { head.to_string() } else { git(&repo, &["symbolic-ref", "-q", "--short", "HEAD"]).map(|b| b.trim().to_string()).unwrap_or_default() };
        } else if let Some(up) = e.strip_prefix("# branch.upstream ") {
            upstream = up.to_string();
        } else if let Some(ab) = e.strip_prefix("# branch.ab ") {
            let mut n = ab.split(' ').map(|c| c.get(1..).and_then(|c| c.parse().ok()));
            (ahead, behind) = (n.next().flatten(), n.next().flatten());
        }
        if let Some(path) = e.strip_prefix("? ") {
            unstaged.push(Change { path: path.into(), old: None, code: "?".into(), conflict: None, lfs: false, sub: None });
            continue;
        }
        // "1 XY <6 fields> path", "2 XY <7 fields> path" then its old path, "u XY <8 fields> path"
        let fields = match e.as_bytes().first() {
            Some(b'1') => 9,
            Some(b'2') => 10,
            Some(b'u') => 11,
            _ => continue,
        };
        let f: Vec<&str> = e.splitn(fields, ' ').collect();
        let (Some(xy), Some(path)) = (f.get(1), f.get(fields - 1)) else { continue };
        // v1's space for "unchanged" is v2's dot
        let xy = xy.replace('.', " ");
        let (x, y, path) = (&xy[0..1], &xy[1..2], path.to_string());
        let old = if fields == 10 { entries.next().map(String::from) } else { None };
        if fields == 11 {
            unstaged.push(Change { path, old: None, code: "U".into(), conflict: Some(xy.clone()), lfs: false, sub: None });
        } else {
            if y != " " {
                unstaged.push(Change { path: path.clone(), old: None, code: y.into(), conflict: None, lfs: false, sub: None });
            }
            if x != " " {
                staged.push(Change { path, old, code: x.into(), conflict: None, lfs: false, sub: None });
            }
        }
    }
    mark_lfs(&repo, None, staged.iter_mut().chain(unstaged.iter_mut()));
    // an upstream of another name, as a repo tool's branch following main: Push counts what the branch's push destination lacks, once it has one
    if ahead.is_some() && !upstream.ends_with(&format!("/{branch}")) {
        ahead = pushed_ahead(&repo, &branch).or(ahead);
    }
    Ok(Status { branch, state: op_state(&repo)?, behind, ahead, staged, unstaged })
}

/// \brief The commits HEAD has that branch `b`'s push destination lacks, as last fetched or pushed; None when it has none or it is not here yet.
fn pushed_ahead(repo: &str, b: &str) -> Option<u32> {
    let (remote, there) = push_target(repo, b)?;
    let tracking = format!("refs/remotes/{remote}/{}", there.strip_prefix("refs/heads/")?);
    git(repo, &["rev-list", "--count", &format!("{tracking}..HEAD")]).ok()?.trim().parse().ok()
}

/// \brief Who meets whom in the operation in progress, and the message Continue commits.
#[tauri::command(async)]
fn op_info(repo: String) -> Result<OpInfo, String> {
    let state = op_state(&repo)?;
    let dir = git_dir(&repo)?;
    let read = |f: &str| std::fs::read_to_string(dir.join(f)).unwrap_or_default().trim().to_string();
    let short = |r: &str| git(&repo, &["rev-parse", "--short", r]).unwrap_or_default().trim().to_string();
    // the branch at that commit, else its short hash
    let name = |r: &str| {
        ["refs/heads/*", "refs/remotes/*"]
            .iter()
            .find_map(|refs| git(&repo, &["name-rev", "--name-only", "--no-undefined", &format!("--refs={refs}"), r]).ok())
            .map(|n| n.trim().trim_start_matches("remotes/").to_string())
            .filter(|n| !n.contains('~') && !n.contains('^'))
            .unwrap_or_else(|| short(r))
    };
    let merge_msg = || read("MERGE_MSG").lines().filter(|l| !l.starts_with('#')).collect::<Vec<_>>().join("\n").trim().to_string();
    let branch = current_branch(&repo)?;
    let incoming_commit = short(match state.as_str() {
        "rebase" => "REBASE_HEAD",
        "merge" => "MERGE_HEAD",
        "revert" => "REVERT_HEAD",
        _ => "CHERRY_PICK_HEAD",
    });
    let (current, incoming, step, message) = match state.as_str() {
        "rebase" => {
            let (d, n, end) = if dir.join("rebase-merge").exists() { ("rebase-merge", "msgnum", "end") } else { ("rebase-apply", "next", "last") };
            (
                name(&read(&format!("{d}/onto"))),
                read(&format!("{d}/head-name")).trim_start_matches("refs/heads/").to_string(),
                format!("{}/{}", read(&format!("{d}/{n}")), read(&format!("{d}/{end}"))),
                git(&repo, &["log", "-1", "--format=%B", "REBASE_HEAD"]).unwrap_or_default().trim().to_string(),
            )
        }
        "merge" => (branch, name("MERGE_HEAD"), String::new(), merge_msg()),
        "cherry-pick" => (branch, name("CHERRY_PICK_HEAD"), String::new(), merge_msg()),
        "revert" => (branch, name("REVERT_HEAD"), String::new(), merge_msg()),
        _ => (branch, String::new(), String::new(), String::new()),
    };
    let editing = state == "rebase" && at_edit_step(&repo)?;
    Ok(OpInfo { current_commit: short("HEAD"), state, current, incoming, step, message, incoming_commit, editing })
}

/// \brief The diff3 merge of a conflicted file's current, base and incoming versions; the work tree is left alone.
#[tauri::command(async)]
fn conflict_text(repo: String, path: String) -> Result<Blob, String> {
    let stages = git(&repo, &["ls-files", "-u", "-z", "--", &path])?;
    let oid = |stage: &str| {
        stages.split('\0').find_map(|e| {
            let f: Vec<&str> = e.split_once('\t')?.0.split(' ').collect();
            (f.get(2) == Some(&stage)).then(|| f[1].to_string())
        })
    };
    let (Some(cur), Some(inc)) = (oid("2"), oid("3")) else {
        return Err(format!("{path} has no version on one side of the conflict"));
    };
    // two git-lfs pointers do not merge line by line: one side is taken whole
    if git(&repo, &["check-attr", "filter", "--", &path])?.trim_end().ends_with(": lfs") {
        return Ok(BINARY);
    }
    // added on both sides: merged against an empty base
    let base = match oid("1") {
        Some(b) => b,
        None => String::from_utf8_lossy(&git_bytes(&repo, &["hash-object", "-w", "--stdin"], Some(b""))?).trim().to_string(),
    };
    let out = git_cmd(&repo, &["merge-file", "-p", "--diff3", "--object-id", "-L", "current", "-L", "base", "-L", "incoming", &cur, &base, &inc], None, true)?;
    // the exit code counts the conflicts, past 127 it is an error
    if out.status.code().is_none_or(|c| c >= 128) {
        return Err(output_text(&out));
    }
    Ok(if out.stdout.len() > MAX_TEXT { BINARY } else { blob_of(out.stdout) })
}

#[tauri::command(async)]
fn commit_info(repo: String, hash: String, parent: String) -> Result<CommitInfo, String> {
    // not show -s: it still diffs the commit, renames and all, to print nothing
    let shown = git(&repo, &["log", "-1", "--format=%ae%x00%G?%x00%B", not_option(&hash)?])?;
    let f: Vec<&str> = shown.splitn(3, '\0').collect();
    let [email, sign, message] = f[..] else { return Err(format!("No commit found for {hash}")) };
    let out = if parent.is_empty() {
        // one commit: diff-tree prints its id first unless told not to
        git(&repo, &["diff-tree", "-r", "-M", "-z", "--raw", "--no-commit-id", "--root", not_option(&hash)?])?
    } else {
        git(&repo, &["diff-tree", "-r", "-M", "-z", "--raw", not_option(&parent)?, not_option(&hash)?])?
    };
    let mut files = Vec::new();
    let mut f = out.split('\0').filter(|s| !s.is_empty());
    while let Some(raw) = f.next() {
        let (code, sub) = raw_status(raw);
        let first = f.next().unwrap_or_default().to_string();
        if code == "R" || code == "C" {
            let path = f.next().unwrap_or_default().to_string();
            files.push(Change { path, old: Some(first), code: code.into(), conflict: None, lfs: false, sub });
        } else {
            files.push(Change { path: first, old: None, code: code.into(), conflict: None, lfs: false, sub });
        }
    }
    mark_lfs(&repo, Some(&hash), files.iter_mut());
    Ok(CommitInfo { message: message.trim_end().to_string(), email: email.to_string(), sign: sign.to_string(), files })
}

/// \brief The commit where commits `a` and `b` last met: a pull request of `b` into `a` diffs from there.
#[tauri::command(async)]
fn merge_base(repo: String, a: String, b: String) -> Result<String, String> {
    Ok(git(&repo, &["merge-base", not_option(&a)?, not_option(&b)?])?.trim().to_string())
}

/// \brief The commits of `under` that `head` is built on, bottom first, but those `trunk` (the default branch) has already: the pull requests a stack of `head` would sit on.
/// One walk of `head`'s commits that `trunk` lacks, nearest first; a stack sits within its first STACK_WALK. A `head` git does not know has none; an unknown `trunk` excludes nothing.
#[tauri::command(async)]
fn commits_under(repo: String, head: String, under: Vec<String>, trunk: String) -> Result<Vec<String>, String> {
    not_option(&head)?;
    not_option(&trunk)?;
    let wanted: std::collections::HashSet<&str> = under.iter().map(String::as_str).filter(|c| *c != head).collect();
    // no prompt: in a partial clone a missing commit would fetch, and ask for credentials
    let quiet = |args: &[&str]| git_cmd(&repo, args, None, false).ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).into_owned());
    let max = format!("--max-count={STACK_WALK}");
    let not_trunk = format!("^{trunk}");
    let mut args = vec!["rev-list", "--topo-order", max.as_str(), head.as_str()];
    if quiet(&["rev-parse", "--verify", "--quiet", &format!("{trunk}^{{commit}}")]).is_some() {
        args.push(&not_trunk);
    }
    let Some(walk) = quiet(&args) else { return Ok(Vec::new()) };
    let mut found: Vec<String> = walk.lines().filter(|c| wanted.contains(c)).map(String::from).collect();
    // nearest first from the walk: the stack's bottom comes first
    found.reverse();
    Ok(found)
}

// commits walked down from a pull request's head for the ones under it
const STACK_WALK: usize = 2000;

/// \brief Lines added and deleted in git's `--shortstat` line, " 3 files changed, 10 insertions(+), 2 deletions(-)", a part left out when 0.
fn shortstat_counts(out: &str) -> (u64, u64) {
    let count = |word: &str| out.split(',').find(|p| p.contains(word)).and_then(|p| p.split_whitespace().next()?.parse().ok()).unwrap_or(0);
    (count("insertion"), count("deletion"))
}

/// \brief Lines added and deleted from `parent` to `hash`, renames followed, as a pull request counts them; an empty parent: the root commit's own.
#[tauri::command(async)]
fn line_stats(repo: String, hash: String, parent: String) -> Result<(u64, u64), String> {
    let out = if parent.is_empty() {
        git(&repo, &["diff-tree", "-r", "-M", "--shortstat", "--no-commit-id", "--root", not_option(&hash)?])?
    } else {
        git(&repo, &["diff-tree", "-r", "-M", "--shortstat", not_option(&parent)?, not_option(&hash)?])?
    };
    Ok(shortstat_counts(&out))
}

// an untracked file over this size is not read to count its lines; TODO: bench
const UNTRACKED_COUNT_MAX_BYTES: u64 = 10 << 20;

/// \brief Lines added and deleted in WIP list `list`: "staged" against HEAD, "unstaged" against the index, each untracked text file's lines counted as added, as git counts a new file.
#[tauri::command(async)]
fn wip_line_stats(repo: String, list: String) -> Result<(u64, u64), String> {
    let (added, deleted) = match list.as_str() {
        "staged" => shortstat_counts(&git(&repo, &["diff", "--cached", "--shortstat"])?),
        "unstaged" => shortstat_counts(&git(&repo, &["diff", "--shortstat"])?),
        _ => return Err(format!("There is no WIP list named {list}")),
    };
    if list == "staged" {
        return Ok((added, deleted));
    }
    // git diff leaves untracked files out: their lines read here, a binary one (a NUL byte) counting none, as git's own count
    let untracked = git(&repo, &["ls-files", "--others", "--exclude-standard", "-z"])?;
    let root = std::path::Path::new(&repo);
    let lines = |path: &str| -> u64 {
        let file = root.join(path);
        if std::fs::metadata(&file).map_or(true, |m| !m.is_file() || m.len() > UNTRACKED_COUNT_MAX_BYTES) {
            return 0;
        }
        let bytes = std::fs::read(&file).unwrap_or_default();
        if bytes.contains(&0) {
            return 0;
        }
        bytes.iter().filter(|&&b| b == b'\n').count() as u64 + u64::from(bytes.last().is_some_and(|&b| b != b'\n'))
    };
    Ok((added + untracked.split('\0').filter(|p| !p.is_empty()).map(lines).sum::<u64>(), deleted))
}

/// \brief The status letter of a `--raw` line, ":100644 160000 <sha> <sha> M", and whether either side is a submodule; a merge has none.
fn raw_status(raw: &str) -> (&str, Option<bool>) {
    let f: Vec<&str> = raw.split_whitespace().collect();
    let code = f.last().and_then(|c| c.get(0..1)).unwrap_or("M");
    (code, (!f.is_empty()).then(|| f.iter().take(2).any(|m| m.trim_start_matches(':') == "160000")))
}

/// \brief Flag the changes git-lfs stores, by their filter attribute at commit `at`, else in the worktree.
fn mark_lfs<'a>(repo: &str, at: Option<&str>, changes: impl Iterator<Item = &'a mut Change>) {
    let mut changes: Vec<_> = changes.collect();
    if changes.is_empty() {
        return;
    }
    let paths = changes.iter().map(|c| c.path.as_str()).collect::<Vec<_>>().join("\0");
    let mut args = vec!["check-attr", "-z", "--stdin", "filter"];
    if let Some(at) = at {
        args.splice(1..1, ["--source", at]);
    }
    let Ok(out) = git_bytes(repo, &args, Some(paths.as_bytes())) else { return };
    // path, attribute, value, each NUL-ended
    let fields: Vec<&[u8]> = out.split(|&b| b == 0).collect();
    let lfs: HashSet<&[u8]> = fields.chunks(3).filter(|f| f.len() == 3 && f[2] == b"lfs").map(|f| f[0]).collect();
    for c in &mut changes {
        c.lfs = lfs.contains(c.path.as_bytes());
    }
}

/// \brief The commits that touched `path` from `revs`, across renames, each with the file's name there.
#[tauri::command(async)]
fn file_log(repo: String, revs: Vec<String>, path: String) -> Result<Vec<(Commit, Change)>, String> {
    let mut args = vec!["log", "--follow", "-M", "--raw", "-z", "--format=%x1e%H%x00%P%x00%an%x00%at%x00%s"];
    for r in &revs {
        args.push(not_option(r)?);
    }
    args.extend(["--", &path]);
    let out = git(&repo, &args)?;
    // a merge lists no file: it keeps the name of the newer commit
    let mut name = path.clone();
    Ok(out
        .split('\x1e')
        .filter_map(|rec| {
            let f: Vec<&str> = rec.split('\0').collect();
            if f.len() < 5 {
                return None;
            }
            let (code, sub) = raw_status(f.get(5).copied().unwrap_or_default());
            let old = if code.starts_with('R') || code.starts_with('C') { f.get(6).map(|s| s.to_string()) } else { None };
            if let Some(p) = f.get(if old.is_some() { 7 } else { 6 }).filter(|p| !p.is_empty()) {
                name = p.to_string();
            }
            let commit = Commit { subject: f[4].to_string(), ..commit_of(&f) };
            let change = Change { path: name.clone(), old: old.clone(), code: code.into(), conflict: None, lfs: false, sub };
            // the name before a rename holds for the older commits
            if let Some(o) = old {
                name = o;
            }
            Some((commit, change))
        })
        .collect())
}

// the running blame's process group: a long history can keep git busy for minutes
static BLAME: Mutex<Option<u32>> = Mutex::new(None);

/// \brief `git blame --porcelain` of `path` at commit `at`, or of the working tree file; ends the one still running.
#[tauri::command(async)]
fn blame(repo: String, at: String, path: String) -> Result<String, String> {
    let mut args = vec!["blame", "--porcelain"];
    if at != "WORKTREE" {
        args.push(not_option(&at)?);
    }
    args.extend(["--", &path]);
    let mut git = git_command(&repo, &args, true);
    git.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // one at a time: the one before stops under the same lock this one starts
    let (child, id) = {
        let mut running = BLAME.lock().unwrap();
        kill_group(running.take());
        let child = git.spawn().map_err(|e| e.to_string())?;
        *running = Some(child.id());
        (child, *running)
    };
    let id = id.unwrap();
    let out = tokio::task::block_in_place(|| child.wait_with_output()).map_err(|e| e.to_string());
    let mut running = BLAME.lock().unwrap();
    if *running == Some(id) {
        *running = None;
    }
    let out = out?;
    if out.status.success() { Ok(String::from_utf8_lossy(&out.stdout).into_owned()) } else { Err(output_text(&out)) }
}

/// \brief The tag names on each remote; one that cannot be reached, or wants a passphrase, is left out.
#[tauri::command(async)]
fn remote_tags(repo: String) -> Result<std::collections::HashMap<String, Vec<String>>, String> {
    let mut tags = std::collections::HashMap::new();
    for remote in git(&repo, &["remote"])?.lines() {
        let out = git_cmd(&repo, &["ls-remote", "--tags", "--refs", remote], None, false)?;
        if out.status.success() {
            let names = String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.split_once("\trefs/tags/").map(|(_, t)| t.to_string())).collect();
            tags.insert(remote.to_string(), names);
        }
    }
    Ok(tags)
}

/// \brief What `host` says of commit `hash`'s signature in repo `slug` ("owner/name"), through gh: "true valid", "false unknown_key"...
#[tauri::command(async)]
fn gh_verified(host: String, slug: String, hash: String) -> Result<String, String> {
    let path = format!("repos/{}/commits/{}", not_option(&slug)?, not_option(&hash)?);
    Ok(gh_run(".", &["api", "--hostname", not_option(&host)?, &path, "--jq", r#".commit.verification | "\(.verified) \(.reason)""#], None, Some(GH_WAIT))?.trim().to_string())
}

/// \brief gh with `args` in `repo`, `input` on its standard input (`--input -`): what it printed.
#[tauri::command(async)]
fn gh(repo: String, args: Vec<String>, input: Option<String>) -> Result<String, String> {
    gh_run(&repo, &args.iter().map(String::as_str).collect::<Vec<_>>(), input.as_deref(), Some(GH_WAIT))
}

/// \brief gh's output in folder `dir`; "gh-missing" or "gh-auth" when it is not installed or signed out, for the window to say what to do.
fn gh_run(dir: &str, args: &[&str], input: Option<&str>, wait: Option<std::time::Duration>) -> Result<String, String> {
    let out = gh_output(dir, args, input, wait)?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
    }
    let err = output_text(&out);
    Err(if err.contains("gh auth login") { "gh-auth".into() } else { err })
}

/// \brief gh with `args` in folder `dir`, `input` on its standard input, as it ended, whatever its exit code; "gh-missing" when it is not installed, an error when it gave no answer within `wait`.
fn gh_output(dir: &str, args: &[&str], input: Option<&str>, wait: Option<std::time::Duration>) -> Result<Output, String> {
    let started = std::time::Instant::now();
    let mut gh = command("gh");
    // from no repository, as Settings: where krill runs, its api calls need none
    if !dir.is_empty() {
        gh.current_dir(dir);
    }
    gh.args(args).env("GH_PROMPT_DISABLED", "1").env("GH_NO_UPDATE_NOTIFIER", "1").env("GIT_TERMINAL_PROMPT", "0").stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    // the git it runs (pr checkout) asks through krill's dialog, off the terminal
    askpass::env(&mut gh, true);
    #[cfg(unix)]
    unsafe { gh.pre_exec(|| (libc::setsid() >= 0).then_some(()).ok_or_else(std::io::Error::last_os_error)) };
    let mut child = gh.spawn().map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { "gh-missing".to_string() } else { e.to_string() })?;
    // written from a thread of its own, closed at its end: a big input never waits on gh's output
    if let (Some(text), Some(mut stdin)) = (input, child.stdin.take()) {
        let text = text.to_owned();
        std::thread::spawn(move || stdin.write_all(text.as_bytes()));
    }
    let (id, (tx, rx)) = (child.id(), std::sync::mpsc::channel());
    std::thread::spawn(move || tx.send(child.wait_with_output()));
    // off the async pool while the network answers; a server that never does is given up on after `wait`
    let out = tokio::task::block_in_place(|| match wait {
        Some(w) => rx.recv_timeout(w).map_err(|_| (kill_group(Some(id)), format!("gh did not answer within {} s", w.as_secs())).1),
        None => rx.recv().map_err(|e| e.to_string()),
    });
    if trace_file().is_some() {
        trace(&format!("{:>6}ms gh {}", started.elapsed().as_millis(), args.join(" ").chars().take(160).collect::<String>()));
    }
    out?.map_err(|e| e.to_string())
}

// a gh question that is not answered by then never will be: the network or the server is down
const GH_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

// krill's own fetches leave FETCH_HEAD alone: git pull reads it, and a fetch writing it at the same time (the 5-minute fetch, a pull request's) leaves it naming several branches, which pull refuses to rebase onto
const NO_FETCH_HEAD: &str = "--no-write-fetch-head";

/// \brief Where pull request `number` starts: the merge base of its `head` commit and its base branch `base` on `remote`, from `base_sha`, where the server last saw that branch, when given: the local one may be behind. Both fetched first when missing.
#[tauri::command(async)]
fn pr_base(repo: String, remote: String, number: u64, head: String, base: String, base_sha: Option<String>) -> Result<String, String> {
    let base_ref = format!("refs/remotes/{}/{}", not_option(&remote)?, not_option(&base)?);
    let have = |rev: &str| git(&repo, &["cat-file", "-e", &format!("{rev}^{{commit}}")]).is_ok();
    let from = base_sha.filter(|s| !s.is_empty()).unwrap_or_else(|| base_ref.clone());
    if !have(&head) || !have(&from) {
        // a fork's head is on the base repository too, under its number
        let (pull, into) = (format!("refs/pull/{number}/head"), format!("+refs/heads/{base}:{base_ref}"));
        report(git_cmd(&repo, &["fetch", "--no-tags", NO_FETCH_HEAD, &remote, &pull, &into], None, true)?)?;
    }
    // the branch moved on since the server's answer: its tip, fetched
    let from = if have(&from) { from } else { base_ref };
    Ok(git(&repo, &["merge-base", not_option(&from)?, not_option(&head)?])?.trim().to_string())
}

/// \brief End the running blame, if any.
#[tauri::command]
fn stop_blame() {
    kill_group(BLAME.lock().unwrap().take());
}

/// \brief Stop process `id` and what it started: git runs in its own session, the group is git's.
fn kill_group(id: Option<u32>) {
    let Some(id) = id else { return };
    #[cfg(unix)]
    unsafe {
        libc::kill(-(id as i32), libc::SIGTERM)
    };
    // no process groups: the tree from its root
    #[cfg(windows)]
    let _ = command("taskkill").args(["/T", "/F", "/PID", &id.to_string()]).status();
}

// past this a file loads only when asked: each copy on its way to the editor costs as much
const MAX_TEXT: usize = 10 << 20;
// asked or not, past this it does not load: a bigger answer never reaches the window (it stalls past ~256 MB)
const MAX_ASKED: usize = 200 << 20;
const BINARY: Blob = Blob { text: String::new(), exists: true, binary: true, large: None, lfs: "" };
const MISSING: Blob = Blob { text: String::new(), exists: false, binary: false, large: None, lfs: "" };
const fn large(size: u64) -> Blob {
    Blob { text: String::new(), exists: true, binary: false, large: Some(size), lfs: "" }
}

/// \brief A file's bytes as text; non-UTF-8 counts as binary: a lossy round trip would corrupt it on save/stage.
fn blob_of(bytes: Vec<u8>) -> Blob {
    match String::from_utf8(bytes) {
        Ok(text) if !text.contains('\0') => Blob { text, exists: true, binary: false, large: None, lfs: "" },
        _ => BINARY,
    }
}

/// \brief Whether a file's first bytes say binary, as git judges it: a NUL early on, or text that is not UTF-8.
fn looks_binary(head: &[u8]) -> bool {
    let head = &head[..head.len().min(8000)];
    // a character cut at the end of the head is no proof
    head.contains(&0) || std::str::from_utf8(head).is_err_and(|e| e.error_len().is_some())
}

/// \brief The first bytes of the file at `p`, empty when it cannot be read.
fn file_head(p: &Path) -> Vec<u8> {
    let mut head = Vec::new();
    let _ = std::fs::File::open(p).map(|f| f.take(8000).read_to_end(&mut head));
    head
}

/// \brief Blob `spec` (rev:path) read up to `max` bytes; past them, only its size.
fn git_blob(repo: &str, spec: &str, max: usize) -> Result<Blob, String> {
    let mut child = git_command(repo, &["cat-file", "blob", spec], true).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    let mut out = child.stdout.take().unwrap().take(max as u64 + 1);
    tokio::task::block_in_place(|| out.read_to_end(&mut bytes)).map_err(|e| e.to_string())?;
    if bytes.len() > max {
        let _ = child.kill();
        let _ = child.wait();
        return Ok(Blob { binary: looks_binary(&bytes), ..large(git(repo, &["cat-file", "-s", spec])?.trim().parse().unwrap_or(0)) });
    }
    // no such file there: git says so and fails
    if !tokio::task::block_in_place(|| child.wait()).map_err(|e| e.to_string())?.success() {
        return Ok(MISSING);
    }
    match lfs_object(repo, &bytes) {
        Some((object, _)) if !object.exists() => Ok(Blob { lfs: "missing", ..BINARY }),
        Some((object, size)) if size > max as u64 => Ok(Blob { lfs: "here", binary: looks_binary(&file_head(&object)), ..large(size) }),
        Some((object, _)) => Ok(std::fs::read(object).map_or(Blob { lfs: "missing", ..BINARY }, |b| Blob { lfs: "here", ..blob_of(b) })),
        None => Ok(blob_of(bytes)),
    }
}

/// \brief The local object and size a git-lfs pointer stands for; None when `bytes` is no pointer.
fn lfs_object(repo: &str, bytes: &[u8]) -> Option<(PathBuf, u64)> {
    // the spec keeps a pointer under 1024 bytes
    let text = std::str::from_utf8((bytes.len() < 1024).then_some(bytes)?).ok()?.strip_prefix("version https://git-lfs.github.com/spec/v1\n")?;
    let oid = text.lines().find_map(|l| l.strip_prefix("oid sha256:")).filter(|o| o.len() == 64 && o.bytes().all(|b| b.is_ascii_hexdigit()))?;
    let size = text.lines().find_map(|l| l.strip_prefix("size "))?.parse().ok()?;
    Some((lfs_dir(repo).ok()?.join("objects").join(&oid[..2]).join(&oid[2..4]).join(oid), size))
}

/// \brief git-lfs's folder, which every worktree of the repository shares.
fn lfs_dir(repo: &str) -> Result<PathBuf, String> {
    // a plain .git folder is its own common one
    let dot = Path::new(repo).join(".git");
    if dot.is_dir() {
        return Ok(dot.join("lfs"));
    }
    Ok(PathBuf::from(git(repo, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim()).join("lfs"))
}

/// \brief The patterns of a .gitattributes that store files with git-lfs, each with its line.
fn lfs_rules(attributes: &str) -> Vec<(usize, &str)> {
    let rules = attributes.split_inclusive('\n').enumerate().filter_map(|(i, line)| {
        let mut words = line.split_whitespace();
        let pattern = words.next().filter(|p| !p.starts_with('#') && !p.starts_with("[attr]"))?;
        words.any(|w| w == "filter=lfs").then_some((i, pattern))
    });
    rules.collect()
}

/// \brief The LFS patterns of the top .gitattributes that match `path`, as written there: what untracking it takes.
#[tauri::command(async)]
fn lfs_patterns(repo: String, path: String) -> Result<Vec<String>, String> {
    let attributes = std::fs::read_to_string(Path::new(&repo).join(".gitattributes")).unwrap_or_default();
    let rules = lfs_rules(&attributes);
    // git matches them itself: each pattern sets an attribute of its own in a probe file
    // one file per call: two quick ones would delete each other's
    static PROBES: AtomicUsize = AtomicUsize::new(0);
    let probe = git_dir(&repo)?.join(format!("krill-attributes-{}", PROBES.fetch_add(1, Ordering::Relaxed)));
    std::fs::write(&probe, rules.iter().map(|(i, p)| format!("{p} krill-lfs-{i}\n")).collect::<String>()).map_err(|e| e.to_string())?;
    let out = git_bytes(&repo, &["-c", &format!("core.attributesFile={}", probe.display()), "check-attr", "-z", "-a", "--", &path], None);
    let _ = std::fs::remove_file(&probe);
    let out = out?;
    // path, attribute, value, each NUL-ended
    let fields: Vec<&[u8]> = out.split(|&b| b == 0).collect();
    let hits: HashSet<String> = fields.chunks(3).filter(|f| f.len() == 3 && f[2] == b"set").map(|f| String::from_utf8_lossy(f[1]).into_owned()).collect();
    Ok(rules.into_iter().filter(|(i, _)| hits.contains(&format!("krill-lfs-{i}"))).map(|(_, p)| p.to_string()).collect())
}

/// \brief Drop `patterns`, one a line, from the top .gitattributes; the files they stored show as changed.
fn lfs_untrack(repo: &str, patterns: &str) -> Result<String, String> {
    let file = Path::new(repo).join(".gitattributes");
    let attributes = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
    // `git lfs untrack` misses the patterns it escaped itself: `--filename` ones
    let gone: Vec<usize> = lfs_rules(&attributes).into_iter().filter(|(_, p)| patterns.lines().any(|q| q == *p)).map(|(i, _)| i).collect();
    let kept: String = attributes.split_inclusive('\n').enumerate().filter(|(i, _)| !gone.contains(i)).map(|(_, l)| l).collect();
    std::fs::write(&file, kept).map_err(|e| e.to_string())?;
    // the index keeps their pointers and git trusts the file times: newer ones make it read the files again
    let pointers = git(repo, &["lfs", "ls-files", "-n"])?.lines().collect::<Vec<_>>().join("\0");
    let out = git_bytes(repo, &["check-attr", "-z", "--stdin", "filter"], Some(pointers.as_bytes()))?;
    let fields: Vec<&[u8]> = out.split(|&b| b == 0).collect();
    let now = std::time::SystemTime::now();
    for f in fields.chunks(3).filter(|f| f.len() == 3 && f[2] != b"lfs") {
        if let Ok(file) = std::fs::File::options().write(true).open(Path::new(repo).join(String::from_utf8_lossy(f[0]).as_ref())) {
            let _ = file.set_modified(now);
        }
    }
    Ok(format!("Stopped tracking {} with LFS", patterns.lines().collect::<Vec<_>>().join(", ")))
}

/// \brief What tells each version (`at`, `path`) apart, far cheaper than reading it: size and time on disk, else git's object id; empty when there is none.
#[tauri::command(async)]
fn version_ids(repo: String, sides: Vec<(String, String)>) -> Vec<String> {
    let id = |at: &str, path: &str| -> Result<String, String> {
        match at {
            "" => Ok(String::new()),
            "WORKTREE" => std::fs::symlink_metadata(work_path(&repo, path)?).map(|m| format!("{} {:?}", m.len(), m.modified().ok())).map_err(|e| e.to_string()),
            "INDEX" => git(&repo, &["rev-parse", "-q", "--verify", &format!(":{path}")]),
            r => git(&repo, &["rev-parse", "-q", "--verify", &format!("{}:{path}", not_option(r)?)]),
        }
    };
    sides.iter().map(|(at, path)| id(at, path).unwrap_or_default()).collect()
}

/// \brief File content `at` a commit, "INDEX" or "WORKTREE"; past MAX_TEXT bytes only its size, unless `full`.
#[tauri::command(async)]
fn blob(repo: String, at: String, path: String, full: Option<bool>) -> Result<Blob, String> {
    let max = if full.unwrap_or(false) { MAX_ASKED } else { MAX_TEXT };
    let bytes = match at.as_str() {
        "WORKTREE" => {
            let p = work_path(&repo, &path)?;
            match std::fs::symlink_metadata(&p) {
                // git stores the link target, not what it points to
                Ok(m) if m.file_type().is_symlink() => std::fs::read_link(&p).ok().map(|t| t.to_string_lossy().into_owned().into_bytes()),
                Ok(m) if m.len() > max as u64 => return Ok(Blob { binary: looks_binary(&file_head(&p)), ..large(m.len()) }),
                Ok(_) => std::fs::read(&p).ok(),
                Err(_) => None,
            }
        }
        "INDEX" => return git_blob(&repo, &format!(":{path}"), max),
        r => return git_blob(&repo, &format!("{}:{path}", not_option(r)?), max),
    };
    Ok(bytes.map_or(MISSING, blob_of))
}

/// \brief The bytes of `path` `at` a commit, "INDEX" or "WORKTREE", a git-lfs pointer swapped for its object.
fn version_bytes(repo: &str, at: &str, path: &str) -> Result<Vec<u8>, String> {
    // a plain file within MAX_ASKED: not a link to a device that never ends, nor gigabytes into memory
    let read = |p: PathBuf| match std::fs::metadata(&p) {
        Ok(m) if !m.is_file() => Err(format!("{path} is not a regular file")),
        Ok(m) if m.len() > MAX_ASKED as u64 => Err(format!("{path} is too big to read here")),
        _ => std::fs::read(p).map_err(|e| e.to_string()),
    };
    let spec = match at {
        "WORKTREE" => return read(work_path(repo, path)?),
        "INDEX" => format!(":{path}"),
        r => format!("{}:{path}", not_option(r)?),
    };
    if git(repo, &["cat-file", "-s", &spec])?.trim().parse::<usize>().is_ok_and(|n| n > MAX_ASKED) {
        return Err(format!("{path} is too big to read here"));
    }
    let bytes = git_bytes(repo, &["cat-file", "blob", &spec], None)?;
    match lfs_object(repo, &bytes) {
        Some((object, _)) => read(object).map_err(|e| if e.contains("too big") { e } else { format!("{path} is stored with Git LFS and this version is not downloaded") }),
        None => Ok(bytes),
    }
}

/// \brief A version of a file as raw bytes, for the window to show an image.
#[tauri::command(async)]
fn file_bytes(repo: String, at: String, path: String) -> Result<tauri::ipc::Response, String> {
    version_bytes(&repo, &at, &path).map(tauri::ipc::Response::new)
}

// a hex dump comes this much at a time
const HEX_PART: usize = 64 << 10;

/// \brief Bytes `offset`.. of a version, `limit` at most, read no further: git's output is cut there; a git-lfs pointer's object in its place.
fn version_part(repo: &str, at: &str, path: &str, offset: u64, limit: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let file = |p: PathBuf, out: &mut Vec<u8>| -> std::io::Result<()> {
        let mut f = std::fs::File::open(p)?;
        f.seek(std::io::SeekFrom::Start(offset))?;
        f.take(limit as u64).read_to_end(out).map(drop)
    };
    if at == "WORKTREE" {
        file(work_path(repo, path)?, &mut out).map_err(|e| e.to_string())?;
        return Ok(out);
    }
    let spec = if at == "INDEX" { format!(":{path}") } else { format!("{}:{path}", not_option(at)?) };
    let mut child = git_command(repo, &["cat-file", "blob", &spec], true).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| e.to_string())?;
    let mut git = child.stdout.take().unwrap();
    let read = tokio::task::block_in_place(|| -> Result<(), String> {
        let mut head = Vec::new();
        (&mut git).take(1024).read_to_end(&mut head).map_err(|e| e.to_string())?;
        match lfs_object(repo, &head) {
            Some((object, _)) => file(object, &mut out).map_err(|_| format!("{path} is stored with Git LFS and this version is not downloaded")),
            None => {
                let mut all = std::io::Cursor::new(head).chain(git);
                std::io::copy(&mut (&mut all).take(offset), &mut std::io::sink()).map_err(|e| e.to_string())?;
                all.take(limit as u64).read_to_end(&mut out).map(drop).map_err(|e| e.to_string())
            }
        }
    });
    // short of `limit`, git ended: a version it could not read is an error, not an empty side
    let ended = out.len() < limit;
    if !ended {
        let _ = child.kill();
    }
    let done = child.wait();
    read?;
    if ended && !done.is_ok_and(|s| s.success()) {
        return Err(format!("Git could not read this version of {path}"));
    }
    Ok(out)
}

/// \brief A binary version as text to compare: an object file's sections and symbols when `symbols`, else a hex dump of bytes `offset`..; whether it is an object file, and whether more bytes follow.
#[tauri::command(async)]
fn binary_text(repo: String, at: String, path: String, symbols: bool, offset: u64) -> Result<(bool, String, bool), String> {
    use object::FileKind as K;
    // a byte over the part tells whether more follow
    let mut part = version_part(&repo, &at, &path, offset, HEX_PART + 1)?;
    let more = part.len() > HEX_PART;
    part.truncate(HEX_PART);
    // told by its header; a symbol listing needs the whole file
    let object = offset == 0 && matches!(K::parse(&*part), Ok(K::Elf32 | K::Elf64 | K::MachO32 | K::MachO64 | K::Pe32 | K::Pe64 | K::Coff | K::CoffBig | K::Xcoff32 | K::Xcoff64));
    if symbols && object && let Ok(f) = object::File::parse(&*version_bytes(&repo, &at, &path)?) {
        return Ok((true, symbol_text(&f), false));
    }
    Ok((object, hex_text(&part), more))
}

/// \brief Whole lines of a text version from byte `offset`: `lines` of them when given, within `budget` bytes; the text, the bytes and lines it takes, and whether the file ends there.
#[tauri::command(async)]
fn text_part(repo: String, at: String, path: String, offset: u64, lines: Option<usize>, budget: usize) -> Result<(String, u64, usize, bool), String> {
    let part = version_part(&repo, &at, &path, offset, budget)?;
    let end = part.len() < budget;
    let (cut, count) = whole_lines(&part, lines, end);
    Ok((String::from_utf8_lossy(&part[..cut]).into_owned(), cut as u64, count, end && cut == part.len()))
}

/// \brief Where `part` ends after `lines` lines, else after its last whole line (all of it at the file's `end`), and the lines up to there.
fn whole_lines(part: &[u8], lines: Option<usize>, end: bool) -> (usize, usize) {
    let ends: Vec<usize> = part.iter().enumerate().filter(|(_, b)| **b == b'\n').map(|(i, _)| i + 1).collect();
    let cut = match lines {
        Some(0) => 0,
        Some(n) if ends.len() >= n => ends[n - 1],
        _ if end => part.len(),
        // ponytail: a line longer than the budget is cut, on a character, and counted twice
        _ => ends.last().copied().unwrap_or_else(|| char_end(part)),
    };
    (cut, part[..cut].iter().filter(|b| **b == b'\n').count() + usize::from(cut > 0 && part[cut - 1] != b'\n'))
}

/// \brief Where `b` ends on a whole UTF-8 character: before a last one it cuts.
fn char_end(b: &[u8]) -> usize {
    let n = b.len();
    let Some(i) = (n.saturating_sub(4)..n).rev().find(|&i| b[i] & 0xC0 != 0x80) else { return n };
    let len = match b[i] {
        x if x >= 0xF0 => 4,
        x if x >= 0xE0 => 3,
        x if x >= 0xC0 => 2,
        _ => 1,
    };
    if i + len > n { i } else { n }
}

/// \brief Whether `line` is the `+++` line of path `new`: git ends a name holding a space with a tab, and quotes one holding a tab, a quote or a backslash.
fn new_side(line: &[u8], new: &str) -> bool {
    let quoted = format!("+++ \"b/{}\"", new.replace('\\', "\\\\").replace('"', "\\\"").replace('\t', "\\t").replace('\n', "\\n"));
    line.strip_suffix(b"\t").unwrap_or(line) == format!("+++ b/{new}").as_bytes() || line == quoted.as_bytes()
}

/// \brief The line ranges git's diff finds changed between two versions: (old start, old count, new start, new count) each, as its hunk headers say.
#[tauri::command(async)]
fn diff_hunks(repo: String, sides: Vec<(String, String)>) -> Vec<(u64, u64, u64, u64)> {
    let [(a, old), (b, new)] = <[_; 2]>::try_from(sides).unwrap_or_default();
    let mut args = vec!["-c", "core.quotePath=false", "diff", "-U0", "-M", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];
    match (not_option(&a), not_option(&b)) {
        (_, Ok("WORKTREE")) if a == "INDEX" => {}
        (Ok(x), Ok("INDEX")) => args.extend(["--cached", x]),
        (Ok(x), Ok("WORKTREE")) => args.push(x),
        (Ok(x), Ok(y)) => args.extend([x, y]),
        _ => return Vec::new(),
    }
    args.extend(["--", &old, &new]);
    let Ok(mut child) = git_command(&repo, &args, true).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() else { return Vec::new() };
    let out = std::io::BufReader::new(child.stdout.take().unwrap());
    // only the new path's own section: a rename git did not pair shows the old path's on its own
    let (mut hunks, mut on) = (Vec::new(), false);
    tokio::task::block_in_place(|| {
        for line in out.split(b'\n').map_while(Result::ok) {
            if line.starts_with(b"diff --git ") {
                on = false;
            } else if new_side(&line, &new) {
                on = true;
            } else if on && line.starts_with(b"@@ -") {
                hunks.extend(hunk(&String::from_utf8_lossy(&line)));
            }
        }
    });
    let _ = child.wait();
    hunks
}

/// \brief A hunk header's ranges, `@@ -start[,count] +start[,count] @@`.
fn hunk(line: &str) -> Option<(u64, u64, u64, u64)> {
    let range = |s: &str| -> Option<(u64, u64)> {
        let (start, count) = s.split_once(',').unwrap_or((s, "1"));
        Some((start.parse().ok()?, count.parse().ok()?))
    };
    let mut it = line.strip_prefix("@@ -")?.split(' ');
    let (os, oc) = range(it.next()?)?;
    let (ns, nc) = range(it.next()?.strip_prefix('+')?)?;
    Some((os, oc, ns, nc))
}

/// \brief Rows of 16 bytes as hex then ASCII; their offsets are the window's line numbers.
fn hex_text(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() / 16 * 67 + 64);
    for row in bytes.chunks(16) {
        let start = out.len();
        for (i, b) in row.iter().enumerate() {
            out.extend([DIGITS[(b >> 4) as usize] as char, DIGITS[(b & 15) as usize] as char, ' ']);
            if i == 7 {
                out.push(' ');
            }
        }
        // a short last row keeps its ASCII in the column
        out.extend(std::iter::repeat_n(' ', 50 - (out.len() - start)));
        out.extend(row.iter().map(|&b| if b.is_ascii_graphic() || b == b' ' { b as char } else { '.' }));
        out.push('\n');
    }
    // no empty row after the last
    out.pop();
    out
}

/// \brief An object file's loaded sections and defined symbols with their sizes, symbols by name: a diff shows what grew.
// the symbols a listing shows at most
const MAX_SYMBOLS: usize = 100_000;

fn symbol_text(f: &object::File) -> String {
    use object::{Object, ObjectSection, ObjectSymbol, SectionKind};
    let section = |s: &object::Section| s.name().unwrap_or("?").to_string();
    // debug info, notes and symbol tables change with every build and never load
    let sections: Vec<_> = f
        .sections()
        .filter(|s| s.size() > 0 && !matches!(s.kind(), SectionKind::Debug | SectionKind::DebugString | SectionKind::Metadata | SectionKind::Linker | SectionKind::Note | SectionKind::Other | SectionKind::OtherString))
        .map(|s| (section(&s), s.size(), String::new()))
        .collect();
    // a crafted file's names and counts stay bounded: 40k names of 1 MB each would fill the memory
    let name = |n: &str| if n.len() > 200 { format!("{}…", n.chars().take(200).collect::<String>()) } else { n.to_string() };
    let mut symbols: Vec<_> = f
        .symbols()
        .filter(|s| s.is_definition())
        .filter_map(|s| Some((name(s.name().ok().filter(|n| !n.is_empty())?), s.size(), s.section_index().and_then(|i| f.section_by_index(i).ok()).map_or(String::new(), |s| section(&s)))))
        .take(MAX_SYMBOLS + 1)
        .collect();
    symbols.sort();
    if symbols.len() > MAX_SYMBOLS {
        symbols.truncate(MAX_SYMBOLS);
        symbols.push((format!("… the listing stops at {MAX_SYMBOLS} symbols"), 0, String::new()));
    }
    // ponytail: a 200-character C++ name pushes its own row only
    let w = sections.iter().chain(&symbols).map(|r| r.0.len()).max().unwrap_or(0).min(48);
    let rows = |title: &str, rows: &[(String, u64, String)]| format!("{title:<w$} {:>10}\n", "Size") + &rows.iter().map(|(n, size, s)| format!("{n:<w$} {size:>10}  {s}\n")).collect::<String>();
    let head = format!("{:?} {}-bit {:?} {:?}, entry {:#x}\n\n", f.format(), if f.is_64() { 64 } else { 32 }, f.architecture(), f.kind(), f.entry());
    head + &rows("Section", &sections) + "\n" + &rows("Symbol", &symbols)
}

/// \brief Open a version of `path` with the desktop's default app: the working tree file, else a copy in a temporary folder.
#[tauri::command(async)]
fn open_version(repo: String, at: String, path: String) -> Result<(), String> {
    if at == "WORKTREE" {
        return open_default(repo, path, false);
    }
    let spec = if at == "INDEX" { format!(":{path}") } else { format!("{}:{path}", not_option(&at)?) };
    // the user's own folder, not everyone's /tmp; one per repository and version, the file under its own name for the app picked by its extension
    let mut key = std::hash::DefaultHasher::new();
    std::hash::Hash::hash(&repo, &mut key);
    let version: String = at.chars().filter(char::is_ascii_alphanumeric).take(12).collect();
    let dir = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).unwrap_or_else(std::env::temp_dir).join("git-krill").join(format!("{:x}", std::hash::Hasher::finish(&key))).join(version);
    let file = work_path(&dir.to_string_lossy(), &path)?;
    let mut dirs = std::fs::DirBuilder::new();
    dirs.recursive(true);
    #[cfg(unix)]
    dirs.mode(0o700);
    dirs.create(file.parent().unwrap_or(&dir)).map_err(|e| e.to_string())?;
    let copy = || -> Result<(), String> {
        // streamed to disk, not read whole: a video can be gigabytes
        let out = std::fs::File::create(&file).map_err(|e| e.to_string())?;
        let mut git = git_command(&repo, &["cat-file", "blob", &spec], false);
        if !tokio::task::block_in_place(|| git.stdin(Stdio::null()).stdout(out).stderr(Stdio::null()).status()).map_err(|e| e.to_string())?.success() {
            return Err(format!("{path} is not in {at}"));
        }
        // a git-lfs pointer is small: the object it stands for goes in its place
        if std::fs::metadata(&file).map_or(0, |m| m.len()) < 1024 {
            if let Some((object, _)) = lfs_object(&repo, &std::fs::read(&file).unwrap_or_default()) {
                tokio::task::block_in_place(|| std::fs::copy(object, &file)).map_err(|_| format!("{path} is stored with Git LFS and this version is not downloaded"))?;
            }
        }
        Ok(())
    };
    // no half copy left behind under the real name
    copy().inspect_err(|_| drop(std::fs::remove_file(&file)))?;
    desktop_open(&file)
}

// the file types the desktop runs as a program when asked to open them, per platform (lower case)
const PROGRAM_TYPES: &[&str] = if cfg!(windows) {
    &["application", "appref-ms", "bat", "cmd", "com", "cpl", "exe", "hta", "jar", "js", "jse", "lnk", "msc", "msi", "msp", "pif", "reg", "scr", "url", "vbe", "vbs", "ws", "wsf", "wsh"]
} else if cfg!(target_os = "macos") {
    &["app", "command", "jar", "mpkg", "pkg", "terminal", "tool", "workflow"]
} else {
    &["desktop", "jar"]
};

/// \brief Whether the desktop runs file `path` as a program when asked to open it, by its type.
fn runs_when_opened(path: &Path) -> bool {
    let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    PROGRAM_TYPES.contains(&ext.as_str())
}

/// \brief Hand `target` to the desktop's default app, saying so when none takes its type; a program is refused: a repository's file is anyone's.
fn desktop_open(target: &Path) -> Result<(), String> {
    // git's paths use /, which explorer misreads
    let target: PathBuf = target.components().collect();
    if target.is_file() && runs_when_opened(&target) {
        let name = target.file_name().unwrap_or_default().to_string_lossy();
        return Err(format!("{name} was not opened because it would run as a program. If you trust it, use Show in folder and run it from there."));
    }
    let mut child = command(opener()).arg(&target).spawn().map_err(|e| e.to_string())?;
    // explorer exits 1 whatever happens, and its own dialog says when no app takes the type
    if cfg!(windows) {
        reap(child);
        return Ok(());
    }
    // a type with no app fails at once; the opener may also wait on the app it started, so a second of quiet means it runs
    for _ in 0..20 {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            let name = target.file_name().unwrap_or_default().to_string_lossy();
            return if status.success() { Ok(()) } else { Err(format!("Your desktop has no app set to open files like {name}")) };
        }
        tokio::task::block_in_place(|| std::thread::sleep(std::time::Duration::from_millis(50)));
    }
    reap(child);
    Ok(())
}

#[tauri::command(async)]
fn write_file(repo: String, path: String, text: String) -> Result<(), String> {
    std::fs::write(work_path(&repo, &path)?, text).map_err(|e| e.to_string())
}

/// \brief Replace the index entry of `path` with `text` (partial staging).
#[tauri::command(async)]
fn stage_text(repo: String, path: String, text: String) -> Result<(), String> {
    let ls = git(&repo, &["ls-files", "-s", "--", &path])?;
    let mode = ls.split(' ').next().filter(|m| !m.is_empty()).unwrap_or("100644");
    // --path runs the file's filters, as git add would: git-lfs stores the object and stages its pointer
    let sha = git_bytes(&repo, &["hash-object", "-w", "--stdin", "--path", &path], Some(text.as_bytes()))?;
    let sha = String::from_utf8_lossy(&sha).trim().to_string();
    git(&repo, &["update-index", "--add", "--cacheinfo", &format!("{mode},{sha},{path}")]).map(|_| ())
}

/// \brief Whether `git add` would keep the CRLFs of `path`, as autocrlf, its attributes and the index decide: a probe line hashed both ways.
#[tauri::command(async)]
fn keeps_crlf(repo: String, path: String) -> Result<bool, String> {
    let hash = |text: &[u8]| git_bytes(&repo, &["hash-object", "--stdin", "--path", &path], Some(text));
    Ok(hash(b"krill\r\n")? != hash(b"krill\n")?)
}

/// \brief Every file path in the tree of commit `at`.
#[tauri::command(async)]
fn tree_files(repo: String, at: String) -> Result<Vec<String>, String> {
    let out = git_bytes(&repo, &["ls-tree", "-r", "-z", "--name-only", not_option(&at)?], None)?;
    Ok(out.split(|&b| b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()).collect())
}

#[derive(Serialize)]
struct RemoteUrls {
    fetch: String,
    push: String,
}

/// \brief Fetch and push URLs of remote `name`.
#[tauri::command(async)]
fn remote_urls(repo: String, name: String) -> Result<RemoteUrls, String> {
    let name = not_option(&name)?;
    Ok(RemoteUrls {
        fetch: git(&repo, &["remote", "get-url", name])?.trim().to_string(),
        push: git(&repo, &["remote", "get-url", "--push", name])?.trim().to_string(),
    })
}

/// \brief Rename remote `name` and set its URLs, leaving unchanged values alone.
#[tauri::command(async)]
fn edit_remote(repo: String, name: String, new_name: String, fetch: String, push: String) -> Result<(), String> {
    let old = remote_urls(repo.clone(), name.clone())?;
    let mut cur = name.clone();
    if new_name != name {
        git(&repo, &["remote", "rename", not_option(&name)?, not_option(&new_name)?])?;
        cur = new_name;
    }
    // an untouched push URL keeps following the fetch one
    if fetch != old.fetch {
        git(&repo, &["remote", "set-url", &cur, not_option(&fetch)?])?;
    }
    if push != old.push {
        git(&repo, &["remote", "set-url", "--push", &cur, not_option(&push)?])?;
    }
    Ok(())
}

/// \brief The submodule repositories under `dir`, a git dir's modules/, as (name, folder): checked out or not any more, nested ones included.
fn module_repos(dir: &Path, name: &str, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for p in entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()) {
        let n = format!("{name}{}", p.file_name().unwrap_or_default().to_string_lossy());
        // a folder without HEAD is one step of a name holding a slash
        if p.join("HEAD").is_file() {
            module_repos(&p.join("modules"), &format!("{n}/"), out);
            out.push((n, p));
        } else {
            module_repos(&p, &format!("{n}/"), out);
        }
    }
}

/// \brief What removing the worktree at `path` would lose with its submodules' repositories, which live in its git dir: the checked out ones' changes,
/// then per repository, checked out or not, its commits on no remote and its stashes; empty when nothing. Reflog-only commits are not counted.
#[tauri::command(async)]
fn worktree_losses(path: String) -> Result<String, String> {
    let path = not_option(&path)?;
    let gitdir = git(path, &["rev-parse", "--absolute-git-dir"])?;
    let mut repos = Vec::new();
    module_repos(&Path::new(gitdir.trim()).join("modules"), "", &mut repos);
    repos.sort();
    // a changed entry whose path holds a .git is a submodule's; -z: paths unquoted
    let changed = git(path, &["status", "--porcelain", "-z", "--ignore-submodules=none"])?;
    let mut out = String::new();
    let mut entries = changed.split('\0');
    while let Some(e) = entries.next() {
        // a rename's or a copy's old path follows it
        if e.starts_with('R') || e.starts_with('C') {
            entries.next();
        }
        if e.len() > 3 && Path::new(path).join(&e[3..]).join(".git").exists() {
            out += &format!("{e}\n");
        }
    }
    for (name, dir) in repos {
        let dir = dir.to_string_lossy();
        let commits = git(&dir, &["log", "--oneline", "HEAD", "--branches", "--tags", "--not", "--remotes"])?;
        // `git stash list` wants a work tree, gone with a deinit: its reflog read directly
        let stashes = if git(&dir, &["rev-parse", "-q", "--verify", "refs/stash"]).is_ok() { git(&dir, &["log", "-g", "--format=%h %gs", "refs/stash"])? } else { String::new() };
        if !commits.trim().is_empty() || !stashes.trim().is_empty() {
            out += &format!("{name}:\n{commits}{stashes}");
        }
    }
    Ok(out)
}

/// \brief Remove the clean worktree at `path`. git refuses one with checked out submodules unless forced, as forcing drops their repositories:
/// forced only when the worktree's changes, submodules included, and its submodules' losses are all none.
fn worktree_remove(repo: &str, path: &str) -> Result<String, String> {
    let path = not_option(path)?;
    match git_with_stderr(repo, &["worktree", "remove", path]) {
        Err(e) if e.contains("working trees containing submodules cannot be moved or removed") => {
            let changed = git(path, &["status", "--porcelain", "--ignore-submodules=none"])?;
            let losses = worktree_losses(path.to_string())?;
            if !changed.trim().is_empty() || !losses.trim().is_empty() {
                return Err(format!("Removing {path} would lose its changes, or submodule commits and stashes that are not on any remote:\n{changed}{losses}"));
            }
            git_with_stderr(repo, &["worktree", "remove", "--force", path])
        }
        out => out,
    }
}

/// \brief Open `path` with the desktop's default app, or the folder holding it.
#[tauri::command(async)]
fn open_default(repo: String, path: String, folder: bool) -> Result<(), String> {
    let p = existing_path(&repo, &path)?;
    desktop_open(if folder { p.parent().unwrap_or(&p) } else { &p })
}

/// \brief Delete `path` from the work tree.
#[tauri::command(async)]
fn delete_file(repo: String, path: String) -> Result<(), String> {
    std::fs::remove_file(work_path(&repo, &path)?).map_err(|e| e.to_string())
}

/// \brief The main worktree's folder when `repo` is a linked worktree, else empty.
#[tauri::command(async)]
fn worktree_main(repo: String) -> String {
    // a linked worktree's git dir sits in the shared one; a submodule's is its own
    let dirs = git(&repo, &["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]).unwrap_or_default();
    let mut dirs = dirs.lines();
    if dirs.next() == dirs.next() {
        return String::new();
    }
    let listed = git(&repo, &["worktree", "list", "--porcelain"]).unwrap_or_default();
    let mut main = listed.split("\n\n").next().unwrap_or("").lines();
    let path = main.next().and_then(|l| l.strip_prefix("worktree ")).unwrap_or("");
    // a bare repository has no checkout to go back to
    if main.any(|l| l == "bare") { String::new() } else { main_folder(path).0 }
}

/// \brief Whether `path` exists in the work tree.
#[tauri::command]
fn on_disk(repo: String, path: String) -> Result<bool, String> {
    Ok(work_path(&repo, &path)?.exists())
}

/// \brief Undo part of `commit`'s change to `path` in the working tree: `text` is the commit's version without it, none for no file.
#[tauri::command(async)]
fn revert_lines(repo: String, commit: String, path: String, text: Option<String>) -> Result<(), String> {
    let id = |bytes: &[u8]| git_bytes(&repo, &["hash-object", "-w", "--stdin"], Some(bytes)).map(|o| String::from_utf8_lossy(&o).trim().to_string());
    let at = git(&repo, &["rev-parse", "--verify", "-q", &format!("{}:{path}", not_option(&commit)?)]).ok().map(|s| s.trim().to_string());
    let from = match &at { Some(a) => a.clone(), None => id(b"")? };
    let diff = git_bytes(&repo, &["diff", "-U0", "--no-color", "--no-ext-diff", &from, &id(text.as_deref().unwrap_or_default().as_bytes())?], None)?;
    let hunks = diff.windows(3).position(|w| w == b"\n@@").ok_or("nothing to revert")? + 1;
    // git names the sides by their blob ids: the work tree file instead, /dev/null to create or delete it
    let name = |side: &str, file: bool| if file { format!("{side}/{path}") } else { "/dev/null".into() };
    let mut patch = format!("--- {}\n+++ {}\n", name("a", at.is_some()), name("b", text.is_some())).into_bytes();
    patch.extend(&diff[hunks..]);
    // no context: apply still finds the lines if later commits moved them
    git_bytes(&repo, &["apply", "--unidiff-zero", "-"], Some(&patch))?;
    Ok(())
}

/// \brief Whether a commit in `repo` has its author: a name and an email from the environment or any config git reads there (includeIf, the repository's own).
#[tauri::command(async)]
fn has_identity(repo: String) -> bool {
    let set = |key: &str, var: &str| std::env::var_os(var).is_some_and(|v| !v.is_empty()) || git(&repo, &["config", "--get", key]).is_ok_and(|v| !v.trim().is_empty());
    set("user.name", "GIT_AUTHOR_NAME") && set("user.email", "GIT_AUTHOR_EMAIL")
}

/// \brief Whether `git branch -d` takes `branch`: merged into its upstream, or into HEAD without one.
#[tauri::command(async)]
fn is_merged(repo: String, branch: String) -> Result<bool, String> {
    let into = git(&repo, &["rev-parse", "--abbrev-ref", &format!("{}@{{upstream}}", not_option(&branch)?)]).unwrap_or_else(|_| "HEAD".into());
    Ok(git_cmd(&repo, &["merge-base", "--is-ancestor", &format!("refs/heads/{branch}"), into.trim()], None, true)?.status.success())
}

/// \brief Open `path` at `line` with `editor`, a command whose {file} and {line} are filled in, else in the desktop's default app.
#[tauri::command(async)]
fn open_in_editor(repo: String, path: String, line: u32, editor: String) -> Result<(), String> {
    let p = existing_path(&repo, &path)?;
    let file = p.to_string_lossy();
    // split before filling in: a path with spaces stays one argument
    let mut words = editor.split_whitespace().map(|w| w.replace("{file}", &file).replace("{line}", &line.to_string()));
    let child = match words.next() {
        Some(cmd) => {
            let args: Vec<String> = words.collect();
            command(&cmd)
                .args(&args)
                .spawn()
                // a script on Windows, as VS Code's `code` is: only .exe names are found bare
                .or_else(|e| if cfg!(windows) { command(format!("{cmd}.cmd")).args(&args).spawn() } else { Err(e) })
                .or_else(|_| command(opener()).arg(p.components().collect::<PathBuf>()).spawn())
        }
        None => command(opener()).arg(p.components().collect::<PathBuf>()).spawn(),
    };
    reap(child.map_err(|e| e.to_string())?);
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Tools {
    // the first line of each one's version, empty when it is not found
    git: String,
    lfs: String,
    gh: String,
    // git-lfs's filter in the user's or the system's config: `git lfs install` ran
    lfs_set_up: bool,
    // found when krill started: it looks for git-lfs once a run
    lfs_in_use: bool,
    // "host (account)" for each server gh is signed in to
    gh_hosts: Vec<String>,
    // how to get git here, when it is missing
    git_help: &'static str,
    // how to get gh here, when it is missing
    gh_help: &'static str,
}

/// \brief What `gh auth status` says in `dir`, whatever its exit code: gh before 2.40 says it on stderr, a later one exits 1 when one account's sign-in fails; "" without gh.
fn gh_auth_text(dir: &Path) -> String {
    // gh as everywhere here: no prompt, no update notice
    let out = command("gh").args(["auth", "status"]).current_dir(dir).env("GH_PROMPT_DISABLED", "1").env("GH_NO_UPDATE_NOTIFIER", "1").stdin(Stdio::null()).output();
    out.map_or(String::new(), |o| format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr)))
}

/// \brief `gh auth status`'s text from `repo`'s folder, for the clone dialog's repository list (e2e/bin's gh answers from beside it); "" without gh or an answer within GH_WAIT.
#[tauri::command(async)]
fn gh_auth_status(repo: String) -> String {
    gh_output(&repo, &["auth", "status"], None, Some(GH_WAIT)).map_or(String::new(), |o| format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr)))
}

/// \brief The tools krill leans on, as they stand now.
#[tauri::command(async)]
fn tool_status() -> Tools {
    // gh asks its server: off the async pool while it waits
    tokio::task::block_in_place(tool_status_now)
}

fn tool_status_now() -> Tools {
    // out of any repository: only the user's and the system's config count
    let home = home();
    // gh as everywhere here: no prompt, no update notice
    let run = |cmd: &str, args: &[&str]| command(cmd).args(args).current_dir(&home).env("GH_PROMPT_DISABLED", "1").env("GH_NO_UPDATE_NOTIFIER", "1").stdin(Stdio::null()).output().ok();
    let first_line = |o: Option<std::process::Output>| o.filter(|o| o.status.success()).map_or(String::new(), |o| String::from_utf8_lossy(&o.stdout).lines().next().unwrap_or("").trim().to_string());
    let lfs = first_line(run("git", &["lfs", "version"]));
    // "Logged in to <host> account <user>", or "... as <user>" before gh 2.40
    let gh_hosts = gh_auth_text(&home)
        .lines()
        .filter_map(|l| {
            let words: Vec<&str> = l.split_once("Logged in to ")?.1.split_whitespace().collect();
            let user = words.iter().position(|w| *w == "account" || *w == "as").and_then(|i| words.get(i + 1))?;
            Some(format!("{} ({user})", words.first()?))
        })
        .collect();
    Tools {
        git: first_line(run("git", &["--version"])),
        lfs_set_up: !lfs.is_empty() && run("git", &["config", "--get-regexp", r"^filter\.lfs\."]).is_some_and(|o| o.status.success()),
        lfs_in_use: lfs_installed(),
        lfs,
        gh: first_line(run("gh", &["--version"])),
        gh_hosts,
        git_help: GIT_HELP,
        gh_help: GH_HELP,
    }
}

// the global git settings the Settings page edits, and nothing else
const GLOBAL_KEYS: [&str; 7] = ["user.name", "user.email", "user.signingkey", "commit.gpgsign", "rerere.enabled", "rerere.autoUpdate", "fetch.writeCommitGraph"];

/// \brief The values of GLOBAL_KEYS in ~/.gitconfig, empty when unset.
#[tauri::command(async)]
fn global_config() -> Vec<String> {
    // one git run, included files counted: on Windows each run costs tens of milliseconds
    let out = command("git").args(["config", "--global", "--includes", "--list", "-z"]).stdin(Stdio::null()).output().map(|o| o.stdout).unwrap_or_default();
    let mut values = vec![String::new(); GLOBAL_KEYS.len()];
    for entry in String::from_utf8_lossy(&out).split('\0') {
        // a key with no value at all means true
        let (key, value) = entry.split_once('\n').unwrap_or((entry, "true"));
        // the last one wins, as for --get; past the identity a yes/on/1 reads as true
        if let Some(i) = GLOBAL_KEYS.iter().position(|k| k.eq_ignore_ascii_case(key)) {
            values[i] = if key.starts_with("user.") { value.to_string() } else { matches!(value.to_ascii_lowercase().as_str(), "true" | "yes" | "on" | "1").to_string() };
        }
    }
    values
}

/// \brief Set `key`, one of GLOBAL_KEYS, in ~/.gitconfig; an empty `value` unsets it.
#[tauri::command(async)]
fn set_global_config(key: String, value: String) -> Result<(), String> {
    if !GLOBAL_KEYS.contains(&key.as_str()) {
        return Err(format!("{key} is not a setting krill can change"));
    }
    let args = if value.is_empty() { vec!["config", "--global", "--unset", &key] } else { vec!["config", "--global", &key, not_option(&value)?] };
    let out = command("git").args(&args).stdin(Stdio::null()).output().map_err(git_spawn_error)?;
    // 5: unsetting what was not set, nothing to do
    if out.status.success() || (value.is_empty() && out.status.code() == Some(5)) { Ok(()) } else { Err(output_text(&out)) }
}

/// \brief Let git work in `dir` though another user owns it, as git's refusal names it (safe.directory).
#[tauri::command(async)]
fn trust_folder(dir: String) -> Result<(), String> {
    let out = command("git").args(["config", "--global", "--add", "safe.directory", not_option(&dir)?]).stdin(Stdio::null()).output().map_err(git_spawn_error)?;
    if out.status.success() { Ok(()) } else { Err(output_text(&out)) }
}

/// \brief Reword stash `name`: git cannot, so store it again under `message`, then drop the old entry.
fn stash_message(repo: &str, name: &str, message: &str) -> Result<String, String> {
    let n: u32 = name.strip_prefix("stash@{").and_then(|s| s.strip_suffix('}')).and_then(|s| s.parse().ok()).ok_or_else(|| format!("{name} is not a stash"))?;
    let hash = git(repo, &["rev-parse", name])?;
    git(repo, &["stash", "store", "-m", message, hash.trim()])?;
    let old = format!("stash@{{{}}}", n + 1);
    if git(repo, &["rev-parse", &old])? != hash {
        return Err(format!("{old} moved, so krill kept both stash entries"));
    }
    git_with_stderr(repo, &["stash", "drop", &old])
}

/// \brief Resolve conflicted `path` with one side's version: stage 1 the base, 2 current, 3 incoming.
fn take_side(repo: &str, stage: &str, path: &str) -> Result<String, String> {
    // a side without a version of the file deleted it
    let has = git(repo, &["ls-files", "-u", "--", path])?.lines().any(|l| l.split_whitespace().nth(2) == Some(stage));
    if !has {
        return git_with_stderr(repo, &["rm", "-q", "--", path]);
    }
    git(repo, &["checkout-index", "-f", &format!("--stage={stage}"), "--", path])?;
    git_with_stderr(repo, &["add", "--", path])
}

/// \brief Apply or pop stash `name` (the latest when empty), its staged changes staged again when they still fit the index.
fn stash_restore(repo: &str, verb: &str, name: &str) -> Result<String, String> {
    let stash = if name.is_empty() { "stash@{0}" } else { not_option(name)? };
    // the index still on the stash's base takes the stash's index as is: --index would build a binary patch, minutes over big images
    if git(repo, &["diff-index", "--cached", "--quiet", &format!("{stash}^1"), "--"]).is_ok() {
        let index = git(repo, &["rev-parse", &format!("{stash}^2")])?;
        let mut out = git_with_stderr(repo, &["stash", "apply", stash])?;
        git(repo, &["reset", "-q", index.trim(), "--", "."])?;
        // dropped last: a reset that failed keeps the stash, staged half and all
        if verb == "pop" {
            out = format!("{out}\n{}", git_with_stderr(repo, &["stash", "drop", stash])?);
        }
        return Ok(out);
    }
    let mut args = vec!["stash", verb];
    // over staged changes git's --index refuses, and unstages them all on its way out
    if git(repo, &["diff", "--cached", "--quiet"]).is_ok() {
        args.push("--index");
    }
    // no name: git's own "No stash entries found." when there is none
    if !name.is_empty() {
        args.push(stash);
    }
    match git_with_stderr(repo, &args) {
        // git refuses before touching anything: everything comes back unstaged instead
        Err(e) if e.contains("without --index") => {
            args.retain(|&a| a != "--index");
            git_with_stderr(repo, &args)
        }
        r => r,
    }
}

/// \brief The index entries an apply over index tree `tree` changed, as `git diff --raw` gives them, and their paths.
fn applied(repo: &str, tree: &str) -> Result<Vec<(String, String)>, String> {
    let out = git_bytes(repo, &["diff", "--cached", "--raw", "-z", "--no-renames", not_option(tree)?, "--"], None)?;
    let fields: Vec<String> = out.split(|&b| b == 0).map(|f| String::from_utf8_lossy(f).into_owned()).collect();
    let mut entries: Vec<(String, String)> = fields.chunks_exact(2).map(|c| (c[0].clone(), c[1].clone())).collect();
    entries.dedup_by(|a, b| a.1 == b.1);
    Ok(entries)
}

/// \brief What an apply over index tree `tree` left, staged and on disk: two equal prints, nothing touched it in between.
fn wip_print(repo: &str, tree: &str) -> Result<String, String> {
    let entries = applied(repo, tree)?;
    let on_disk: Vec<&str> = entries.iter().map(|(_, p)| p.as_str()).filter(|p| Path::new(repo).join(p).is_file()).collect();
    let hashes = if on_disk.is_empty() { Vec::new() } else { git_bytes(repo, &["hash-object", "--no-filters", "--stdin-paths"], Some(on_disk.join("\n").as_bytes()))? };
    Ok(format!("{entries:?}\n{}\n{}", on_disk.join("\0"), String::from_utf8_lossy(&hashes)))
}

/// \brief The index as a tree, taken before a stash applies over it: what undoing the apply puts back.
#[tauri::command(async)]
fn index_tree(repo: String) -> Result<String, String> {
    git(&repo, &["write-tree"]).map(|t| t.trim().to_string())
}

/// \brief The print of what an apply over index tree `tree` left, taken once it stopped on conflicts.
#[tauri::command(async)]
fn stash_print(repo: String, tree: String) -> Result<String, String> {
    wip_print(&repo, &tree)
}

/// \brief Take back a stash apply that stopped on conflicts: the entries it changed as index tree `tree` had them, staged and on disk, unless `print` says they changed since.
fn stash_undo(repo: &str, tree: &str, print: &str) -> Result<String, String> {
    if wip_print(repo, tree)? != print {
        return Err("Files changed after the stash was applied, so krill cannot undo it".into());
    }
    let listed = git_bytes(repo, &["ls-tree", "-r", "-z", "--name-only", not_option(tree)?], None)?;
    let in_tree: HashSet<&[u8]> = listed.split(|&b| b == 0).collect();
    let (had, made): (Vec<String>, Vec<String>) = applied(repo, tree)?.into_iter().map(|(_, p)| p).partition(|p| in_tree.contains(p.as_bytes()));
    // only what git wrote over, which it refuses over unstaged changes: on disk these were as staged
    if !had.is_empty() {
        git_bytes(repo, &["checkout", tree, "--pathspec-from-file=-", "--pathspec-file-nul"], Some(had.join("\0").as_bytes()))?;
    }
    // ponytail: the untracked files a stash brings back stay, copies of its own
    if !made.is_empty() {
        git_bytes(repo, &["rm", "-q", "-f", "--cached", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], Some(made.join("\0").as_bytes()))?;
        for p in &made {
            let _ = std::fs::remove_file(Path::new(repo).join(p));
        }
    }
    Ok(String::new())
}

/// \brief Rename tag `old`: `to` is JSON [new name, remotes that have it...]. An annotated tag is made again with its message,
/// tagger and date (a signature is not kept); the remotes get the new name and lose the old, then the old goes here.
fn tag_rename(repo: &str, old: &str, to: &str) -> Result<String, String> {
    let to: Vec<String> = serde_json::from_str(to).map_err(|e| e.to_string())?;
    let (new, remotes) = to.split_first().ok_or("no tag name")?;
    let (old, new) = (not_option(old)?, not_option(new)?);
    let tag = format!("refs/tags/{old}");
    // a retry after a push that failed half way finds the new tag made already, on the same commit
    let peeled = |t: &str| git(repo, &["rev-parse", "-q", "--verify", &format!("{t}^{{}}")]).unwrap_or_default();
    let made = peeled(&tag) == peeled(&format!("refs/tags/{new}"));
    if !made && git(repo, &["cat-file", "-t", &tag])?.trim() == "tag" {
        let info = git(repo, &["for-each-ref", "--format=%(taggername)%00%(taggeremail:trim)%00%(taggerdate:raw)%00%(contents)%00%(contents:signature)", &tag])?;
        let f: Vec<&str> = info.splitn(5, '\0').collect();
        let [name, email, date, contents, signature] = f[..] else { return Err(format!("Could not read tag {old}")) };
        // the message as written, its signature dropped: the new tag is not signed
        let msg = contents.strip_suffix(signature.trim_end_matches('\n')).unwrap_or(contents);
        // a tag without a tagger gets the user's own
        let tagger = [("GIT_COMMITTER_NAME", name), ("GIT_COMMITTER_EMAIL", email), ("GIT_COMMITTER_DATE", date)].into_iter().filter(|(_, v)| !v.is_empty());
        let out = git_command(repo, &["tag", "-a", new, "-F", "-", &format!("{tag}^{{}}")], true)
            .envs(tagger)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .and_then(|mut c| {
                c.stdin.take().unwrap().write_all(msg.trim_end().as_bytes())?;
                tokio::task::block_in_place(|| c.wait_with_output())
            })
            .map_err(|e| e.to_string())?;
        report(out)?;
    } else if !made {
        git(repo, &["tag", new, &tag])?;
    }
    for remote in remotes {
        git_with_stderr(repo, &["push", not_option(remote)?, &format!("refs/tags/{new}"), &format!(":{tag}")])?;
    }
    git(repo, &["tag", "-d", old])
}

/// \brief Drop what changed in submodule `path`: its files, its untracked ones, then back on the recorded commit.
fn submodule_discard(repo: &str, path: &str) -> Result<String, String> {
    let dir = work_path(repo, path)?;
    // not checked out, git would find the parent and reset it instead
    if path.is_empty() || !dir.join(".git").exists() || !git(repo, &["ls-files", "-s", "--", path])?.starts_with("160000 ") {
        return Err(format!("{path} is not a checked out submodule"));
    }
    let d = dir.to_string_lossy();
    git(&d, &["reset", "-q", "--hard"])?;
    git(&d, &["clean", "-fdq"])?;
    git_with_stderr(repo, &["submodule", "update", "--", path])
}

/// \brief Remove submodule `path` (named `name` in .gitmodules): its entry and folder, staged to commit, and its clone in .git/modules.
fn submodule_delete(repo: &str, path: &str, name: &str) -> Result<String, String> {
    if name.is_empty() || Path::new(name).components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(format!("Invalid submodule name: {name}"));
    }
    let out = git_with_stderr(repo, &["rm", "-f", "--", not_option(path)?])?;
    let clone = git_dir(repo)?.join("modules").join(name);
    if clone.exists() {
        std::fs::remove_dir_all(&clone).map_err(|e| e.to_string())?;
    }
    Ok(out)
}

/// \brief Move this branch's commits above `base` to the new branch `name`, then checked out; this branch goes back to `base`, the files stay.
fn branch_move(repo: &str, name: &str, base: &str) -> Result<String, String> {
    let branch = git(repo, &["symbolic-ref", "--short", "HEAD"])?.trim().to_string();
    let out = git_with_stderr(repo, &["checkout", "-b", not_option(name)?])?;
    git_with_stderr(repo, &["branch", "-f", &branch, not_option(base)?]).map(|o| format!("{out}\n{o}"))
}

/// \brief Trade branches with the worktree at `other`, which has `theirs`: this one takes `theirs`, `other` this one's; each keeps its changes, or both go back.
fn worktree_swap(repo: &str, other: &str, theirs: &str) -> Result<String, String> {
    let theirs = not_option(theirs)?;
    let mine = git(repo, &["symbolic-ref", "--short", "HEAD"])?.trim().to_string();
    // the window's view of `other` may be stale: it must still have `theirs`
    if git(other, &["symbolic-ref", "--short", "HEAD"]).unwrap_or_default().trim() != theirs {
        return Err(format!("{theirs} is no longer checked out in {other}"));
    }
    // a branch is checked out in one worktree only: `other` lets go of it first, its files untouched
    git(other, &["checkout", "--detach"])?;
    let here = git_with_stderr(repo, &["checkout", theirs]);
    let there = match &here {
        Ok(_) => git_with_stderr(other, &["checkout", &mine]).map_err(|e| format!("In {other}:\n{e}")),
        Err(e) => Err(e.clone()),
    };
    if let (Ok(a), Ok(b)) = (&here, &there) {
        return Ok(format!("{a}\n{b}"));
    }
    // a switch git refused (changes in the way): both go back to their own branch
    if here.is_ok() {
        let _ = git(repo, &["checkout", &mine]);
    }
    match (there, git(other, &["checkout", theirs])) {
        (Err(e), Err(back)) => Err(format!("{e}\nCould not check out {theirs} again in {other}. That worktree is left on a detached HEAD.\n{back}")),
        (there, _) => there,
    }
}

#[derive(Serialize)]
struct SubCommit {
    hash: String,
    subject: String,
}

#[derive(Serialize)]
struct SubmoduleChange {
    old: Option<SubCommit>,
    new: Option<SubCommit>,
    // the commits from old to new, newest first; removed ones when new is behind
    added: Vec<SubCommit>,
    removed: Vec<SubCommit>,
    // files changed and untracked in its folder, when `to` is the working tree
    changed: u32,
    untracked: u32,
    initialized: bool,
}

/// \brief What submodule `path` went through from `from` to `to` (a commit, "INDEX" or "WORKTREE"; empty: none).
#[tauri::command(async)]
fn submodule_change(repo: String, path: String, from: String, to: String) -> Result<SubmoduleChange, String> {
    let dir = work_path(&repo, &path)?;
    let d = dir.to_string_lossy().into_owned();
    let initialized = dir.join(".git").exists();
    let at = |rev: &str| -> Option<String> {
        let sha = match rev {
            "" => return None,
            "WORKTREE" if initialized => git(&d, &["rev-parse", "HEAD"]).ok()?,
            "WORKTREE" => return None,
            "INDEX" => git(&repo, &["rev-parse", &format!(":{path}")]).ok()?,
            r => git(&repo, &["rev-parse", &format!("{}:{path}", not_option(r).ok()?)]).ok()?,
        };
        Some(sha.trim().to_string())
    };
    // its subject: only a clone that has the commit knows it; an empty folder would answer for the parent repo
    let commit = |hash: String| {
        let subject = if initialized { git(&d, &["log", "-1", "--format=%s", &hash]).unwrap_or_default().trim().to_string() } else { String::new() };
        SubCommit { hash, subject }
    };
    let range = |a: &str, b: &str| -> Vec<SubCommit> {
        if !initialized {
            return Vec::new();
        }
        git(&d, &["log", "-n200", "--format=%H%x00%s", &format!("{a}..{b}")])
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.split_once('\0').map(|(h, s)| SubCommit { hash: h.into(), subject: s.into() }))
            .collect()
    };
    let (old, new) = (at(&from), at(&to));
    let (added, removed) = match (&old, &new) {
        (Some(a), Some(b)) if a != b => (range(a, b), range(b, a)),
        _ => (Vec::new(), Vec::new()),
    };
    let (mut changed, mut untracked) = (0, 0);
    if to == "WORKTREE" && initialized {
        for l in git(&d, &["status", "--porcelain"]).unwrap_or_default().lines() {
            if l.starts_with("??") { untracked += 1 } else { changed += 1 }
        }
    }
    Ok(SubmoduleChange { old: old.map(commit), new: new.map(commit), added, removed, changed, untracked, initialized })
}

/// \brief A shell word: `s` in single quotes.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// \brief Whether the rebase in `repo` stopped at an edit step, its commit still HEAD: git leaves that commit in rebase-merge/amend.
/// Uncommitted since, as to split it, it is no longer the one to amend.
fn at_edit_step(repo: &str) -> Result<bool, String> {
    let amend = std::fs::read_to_string(git_dir(repo)?.join("rebase-merge").join("amend")).unwrap_or_default();
    Ok(!amend.trim().is_empty() && git(repo, &["rev-parse", "HEAD"])?.trim() == amend.trim())
}

/// \brief `git rebase -i` onto `base` following krill's plan: `steps` is JSON [verb, hash, message?] oldest first,
/// the verb pick, edit, fixup or drop; a message rewrites the commit made by that step and the ones before it since the last pick.
fn rebase_interactive(repo: &str, base: &str, steps: &str) -> Result<String, String> {
    let steps: Vec<Vec<String>> = serde_json::from_str(steps).map_err(|e| e.to_string())?;
    // the messages are read as the rebase goes, after a conflict too: they stay until the next plan
    let dir = git_dir(repo)?.join("krill-rebase");
    // a stopped rebase still reads its messages from there
    if !op_state(repo)?.is_empty() {
        return Err("Finish or abort the operation in progress first".into());
    }
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut todo = String::new();
    for (i, step) in steps.iter().enumerate() {
        let [verb, hash, msg @ ..] = &step[..] else { return Err("Invalid rebase step".into()) };
        if !matches!(verb.as_str(), "pick" | "edit" | "fixup" | "drop") {
            return Err(format!("Invalid rebase step: {verb}"));
        }
        if hash.is_empty() || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("Invalid rebase step: {hash}"));
        }
        todo += &format!("{verb} {hash}\n");
        // a dropped commit has no message to set: it would amend the one before
        if let ([msg], false) = (msg, verb == "drop") {
            let file = dir.join(format!("{i}.msg"));
            std::fs::write(&file, msg).map_err(|e| e.to_string())?;
            // an empty commit too, as one made with --allow-empty: git would stop the rebase on it
            todo += &format!("exec git commit --amend --only --allow-empty -q -F {}\n", sh_quote(&file.to_string_lossy()));
        }
    }
    let plan = dir.join("todo");
    std::fs::write(&plan, todo).map_err(|e| e.to_string())?;
    let mut git = git_command(repo, &["rebase", "-i", not_option(base)?], true);
    // git hands its own todo to this "editor": ours replaces it
    git.env("GIT_SEQUENCE_EDITOR", format!("cp {}", sh_quote(&plan.to_string_lossy())));
    git.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let child = git.spawn().map_err(|e| e.to_string())?;
    let out = report(tokio::task::block_in_place(|| child.wait_with_output()).map_err(|e| e.to_string())?);
    // done in one go: nothing will read the messages
    if out.is_ok() && !git_dir(repo)?.join("rebase-merge").exists() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    out
}

/// \brief Mark every conflicted file resolved, as the work tree has it.
fn resolve_all(repo: &str) -> Result<String, String> {
    let files = git(repo, &["diff", "--name-only", "--diff-filter=U", "-z"])?;
    let mut args = vec!["add", "-A", "--"];
    args.extend(files.split('\0').filter(|p| !p.is_empty()));
    git_with_stderr(repo, &args)
}

// ops that need a clean tree: the local changes are kept aside around them; reset-keep is Undo's and Redo's, refused over a changed file it moves
const AUTOSTASH_OPS: [&str; 9] = ["pull", "merge", "merge-ff", "rebase", "rebase-interactive", "reset-keep", "working-set-start", "working-set-add", "working-set-remove"];
const AUTOSTASH: &str = "krill autostash";
// told to the window: the changes would have come back with conflicts, they wait in the stash
const KEPT: &str = "krill: changes kept in the stash";

/// \brief Keep the tracked changes aside in a stash, its hash in .git/krill-autostash; git's own --autostash brings them back all unstaged.
fn autostash(repo: &str) -> Result<(), String> {
    if git(repo, &["status", "--porcelain", "--untracked-files=no"])?.trim().is_empty() {
        return Ok(());
    }
    let top = || git(repo, &["rev-parse", "-q", "--verify", "stash@{0}"]).unwrap_or_default();
    let before = top();
    git(repo, &["stash", "push", "-q", "-m", AUTOSTASH])?;
    // nothing git would stash (changes inside submodules only): the top stash is an older one, not ours
    let sha = top();
    if sha == before {
        return Ok(());
    }
    std::fs::write(git_dir(repo)?.join("krill-autostash"), sha.trim()).map_err(|e| e.to_string())
}

/// \brief Once nothing is in progress, pop the kept changes back, staged as they were, unless they would conflict; None when there is nothing to bring back yet.
fn restore_autostash(repo: &str) -> Option<Result<String, String>> {
    static RESTORING: Mutex<()> = Mutex::new(());
    let _one = RESTORING.lock().unwrap();
    let marker = git_dir(repo).ok()?.join("krill-autostash");
    let sha = std::fs::read_to_string(&marker).ok()?;
    if !op_state(repo).ok()?.is_empty() {
        return None;
    }
    let _ = std::fs::remove_file(&marker);
    // popped by hand meanwhile: nothing left to do
    let i = git(repo, &["stash", "list", "--format=%H"]).ok()?.lines().position(|h| h == sha.trim())?;
    let stash = format!("stash@{{{i}}}");
    let kept = |e: String| format!("{e}\nYour changes are kept in the stash \"{AUTOSTASH}\".");
    // other changes beside them (a merge committed by hand) cannot be put back whole: git's pop, conflicts and all
    if !git(repo, &["status", "--porcelain", "--untracked-files=no"]).ok()?.trim().is_empty() {
        return Some(stash_restore(repo, "pop", &stash).map_err(kept));
    }
    Some(match stash_restore(repo, "apply", &stash) {
        Ok(out) => git_with_stderr(repo, &["stash", "drop", &stash]).map(|d| format!("{out}\n{d}")),
        // the clean tree it applied on comes back: the changes wait in the stash for a pop by hand
        Err(e) if git(repo, &["ls-files", "-u"]).is_ok_and(|u| !u.trim().is_empty()) => git(repo, &["reset", "-q", "--hard"]).map(|_| format!("{e}\n{KEPT}")).map_err(kept),
        Err(e) => Err(kept(e)),
    })
}

#[tauri::command(async)]
fn git_op(repo: String, op: String, arg: String, arg2: Option<String>) -> Result<String, String> {
    if AUTOSTASH_OPS.contains(&op.as_str()) && op_state(&repo)?.is_empty() {
        autostash(&repo)?;
    }
    // a fetch runs beside the others: it would bring the changes back under a pull
    let fetching = op.contains("fetch") || op == "pull-branch" || op == "remote-add";
    let switching = op == "checkout" || op == "branch-create" || op == "pr-checkout";
    let concluding = op == "continue";
    // the abort of a working set's merge: its first one leaves the working set
    let leaving = op == "abort" && working_set::merging_in(&repo);
    let out = match run_op(repo.clone(), op.clone(), arg.clone(), arg2.clone()) {
        // a switch the changes in progress block, which made nothing: they are kept aside around it
        Err(e) if switching && e.contains("Your local changes to the following files would be overwritten") && op_state(&repo)?.is_empty() => {
            autostash(&repo)?;
            run_op(repo.clone(), op, arg, arg2)
        }
        out => out,
    };
    // a branch's merge into the working set concluded: one working set commit for all its branches
    let out = match out {
        Ok(o) if concluding => working_set::flatten(&repo).map(|_| o),
        Ok(o) if leaving => working_set::abandon(&repo).map(|_| o),
        out => out,
    };
    // after this op or a later one (continue, abort): the changes come back when the tree is free again
    match (out, if fetching { None } else { restore_autostash(&repo) }) {
        (Ok(o), Some(Ok(back))) => Ok(format!("{o}\n{back}").trim().to_string()),
        (Ok(_), Some(Err(e))) => Err(e),
        (out, _) => out,
    }
}

/// `b` if git takes it as a branch name as given: no `*` or `..`, and no `@{-1}`, which it would expand.
fn branch_name<'a>(repo: &str, b: &'a str) -> Result<&'a str, String> {
    match git(repo, &["check-ref-format", "--branch", not_option(b)?]) {
        Ok(name) if name.trim() == b => Ok(b),
        _ => Err(format!("{b} is not a valid branch name")),
    }
}

/// Where branch `b` pushes: `git push`'s @{push} were it checked out (push.default, pushRemote, pushDefault), its own name on its upstream's remote where git refuses an upstream of another name: (remote, full ref there), or None.
fn push_target(repo: &str, b: &str) -> Option<(String, String)> {
    let out = git(repo, &["for-each-ref", "--format=%(push:remotename)%00%(push)%00%(upstream:remotename)", &format!("refs/heads/{b}")]).ok()?;
    let mut fields = out.trim_end().split('\0');
    let (remote, tracking, upstream) = (fields.next()?, fields.next()?, fields.next()?);
    push_dest(remote, tracking, upstream, b, &push_config(repo))
}

/// How `git push` picks a branch's destination here, where @{push} leaves it to git.
struct PushConfig {
    /// push.default is simple, git's default
    simple: bool,
    /// the remotes a push refspec or mirror setting sends to instead, as a review server's refs/for/<branch>
    decided: Vec<String>,
}

impl Default for PushConfig {
    fn default() -> Self {
        PushConfig { simple: true, decided: Vec::new() }
    }
}

/// \brief This repository's push.default and the remotes whose own settings decide where a push goes.
fn push_config(repo: &str) -> PushConfig {
    // "push.default current", "remote.origin.push HEAD:refs/for/main", "remote.backup.mirror true"; none set: git exits 1
    let out = git(repo, &["config", "--get-regexp", r"^(push\.default|remote\..*\.(push|mirror))$"]).unwrap_or_default();
    let mut config = PushConfig::default();
    for line in out.lines() {
        let (key, value) = line.split_once(' ').unwrap_or((line, "true"));
        match key.strip_prefix("remote.").and_then(|k| k.rsplit_once('.')) {
            Some((_, "mirror")) if matches!(value.to_ascii_lowercase().as_str(), "false" | "no" | "off" | "0") => {}
            Some((remote, _)) => config.decided.push(remote.to_string()),
            None => config.simple = value == "simple",
        }
    }
    config
}

/// \brief Where `git push` sends branch `b`, from its %(push:remotename), %(push) and %(upstream:remotename): (remote, full ref there), or None.
fn push_dest(remote: &str, tracking: &str, upstream: &str, b: &str, push: &PushConfig) -> Option<(String, String)> {
    // @{push} names the destination's remote-tracking branch; push:remoteref is set only by a remote's push refspec
    if let Some(there) = tracking.strip_prefix(&format!("refs/remotes/{remote}/")) {
        return Some((remote.to_string(), format!("refs/heads/{there}")));
    }
    // git leaves @{push} empty for push.default simple to another remote than the upstream's, where `git push` sends the branch under its own name,
    // and to the upstream's own remote under another name, which git refuses: there krill sends it under its own name too, as a repo tool's branch following main;
    // with no upstream, git weighs the push remote against origin; "." is this repository; a remote's push refspec, as a review server's, decides alone
    if !push.simple || remote.is_empty() || remote == "." || push.decided.iter().any(|r| r == remote) {
        return None;
    }
    (!upstream.is_empty() || remote != "origin").then(|| (remote.to_string(), format!("refs/heads/{b}")))
}

/// Branch `b`'s upstream: (remote, full ref there), the remote "." for a local branch; or None.
fn upstream_target(repo: &str, b: &str) -> Option<(String, String)> {
    let out = git(repo, &["for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)", &format!("refs/heads/{b}")]).ok()?;
    let (remote, there) = out.trim_end().split_once('\0')?;
    (!remote.is_empty() && !there.is_empty()).then(|| (remote.to_string(), there.to_string()))
}

/// Push branch `b` where `git push` would, were it checked out; `flags` go first. None there, as for `git push` with an upstream of another name: refused.
fn push_branch(repo: &str, b: &str, flags: &[&str]) -> Result<String, String> {
    let b = branch_name(repo, b)?;
    let (remote, there) = push_target(repo, b).ok_or(format!("{b} has nowhere to push to. It has no upstream, or push.default does not push it anywhere. Check it out and push from there."))?;
    let spec = format!("refs/heads/{b}:{there}");
    let args: Vec<&str> = ["push"].into_iter().chain(flags.iter().copied()).chain([not_option(&remote)?, spec.as_str()]).collect();
    git_with_stderr(repo, &args)
}

/// Fast-forward branch `b` to its upstream, fetched first: git refuses any other move, and a branch a worktree has checked out.
fn pull_branch(repo: &str, b: &str) -> Result<String, String> {
    let b = branch_name(repo, b)?;
    let (remote, there) = upstream_target(repo, b).ok_or(format!("{b} has no upstream to pull from"))?;
    git_with_stderr(repo, &["fetch", NO_FETCH_HEAD, not_option(&remote)?, &format!("{there}:refs/heads/{b}")])
}

/// Push branch `b` to `remote` as `there` (`spec` is "b:there"), `flags` first: the branch named, whichever is checked out.
fn push_branch_as(repo: &str, remote: &str, spec: &str, flags: &[&str]) -> Result<String, String> {
    let (b, there) = spec.split_once(':').ok_or("Pushing to a chosen remote needs the branch and its name on that remote")?;
    let refspec = format!("refs/heads/{}:refs/heads/{}", branch_name(repo, b)?, branch_name(repo, there)?);
    let args: Vec<&str> = ["push"].into_iter().chain(flags.iter().copied()).chain([not_option(remote)?, refspec.as_str()]).collect();
    git_with_stderr(repo, &args)
}

/// Push branch `b` to `remote` under its own name, `flags` first, then make `remote` its push remote, its upstream kept for pulls:
/// set once the push went through, and not where push.default lets no push remote differ from the upstream's.
fn push_branch_remote(repo: &str, remote: &str, b: &str, flags: &[&str]) -> Result<String, String> {
    let b = branch_name(repo, b)?;
    let out = push_branch_as(repo, remote, &format!("{b}:{b}"), flags)?;
    let mode = git(repo, &["config", "push.default"]).unwrap_or_default();
    if matches!(mode.trim(), "upstream" | "nothing") {
        return Ok(format!("{out}\nLater pushes of this branch still follow push.default {}", mode.trim()));
    }
    git(repo, &["config", &format!("branch.{b}.pushRemote"), not_option(remote)?])?;
    Ok(format!("{out}\nLater pushes of this branch also go to {remote}"))
}

// a force push's flags: the lease, the remote branch where the last fetch saw it; if-includes, and that tip once in the local branch
const LEASE: &[&str] = &["--force-with-lease", "--force-if-includes"];

fn run_op(repo: String, op: String, arg: String, arg2: Option<String>) -> Result<String, String> {
    // a typed folder
    let arg = if op.starts_with("worktree-add") { home_path(&arg) } else { arg };
    let state = op_state(&repo)?;
    let arg2 = arg2.unwrap_or_default();
    let upstream = format!("HEAD:refs/heads/{arg2}");
    let tag = format!("refs/tags/{arg2}");
    // push-delete's arg2 as "<ref>:<object seen at the last fetch>": the ref goes only while the remote still has that object, else git refuses it as stale info; a bare ref goes whatever it holds
    let (doomed, lease) = match arg2.rsplit_once(':') {
        Some((r, seen)) => (r, Some(format!("--force-with-lease={r}:{seen}"))),
        None => (arg2.as_str(), None),
    };
    // git titles a merge with the name it is given: the short one when it reaches the same branch
    let short = arg.strip_prefix("refs/heads/").or_else(|| arg.strip_prefix("refs/remotes/")).unwrap_or(&arg);
    let merged = if op == "merge" && git(&repo, &["rev-parse", "--symbolic-full-name", short]).is_ok_and(|r| r.trim() == arg) { short } else { &arg };
    // the file ops' paths, NUL separated: no path holds one
    let paths = |cmd: &[&'static str]| -> Vec<&str> { cmd.iter().copied().chain(arg.split('\0')).collect() };
    match op.as_str() {
        "stash-message" => return stash_message(&repo, &arg, &arg2),
        "take-base" => return take_side(&repo, "1", &arg),
        "take-current" => return take_side(&repo, "2", &arg),
        "take-incoming" => return take_side(&repo, "3", &arg),
        "resolve-all" => return resolve_all(&repo),
        "rebase-interactive" => return rebase_interactive(&repo, &arg, &arg2),
        "working-set-start" => return working_set::start(&repo, &arg),
        "working-set-add" => return working_set::add(&repo, &arg),
        "working-set-remove" => return working_set::remove(&repo, &arg),
        // arg the branch, arg2 the message
        "commit-to" => return working_set::commit_to(&repo, &arg, &arg2),
        // arg the commit, arg2 the paths, NUL separated, none for all
        "amend-into" => return working_set::amend_into(&repo, &arg, &arg2),
        // arg the commit, arg2 the paths, NUL separated: their changes staged first, as the files have them
        "amend-files-into" => return working_set::amend_files_into(&repo, &arg, &arg2),
        // arg the commit, arg2 its new message
        "reword-into" => return working_set::reword_into(&repo, &arg, &arg2),
        "uncommit" => return working_set::uncommit(&repo, &arg),
        // arg the moves as JSON, see move_refs
        "refs-move" => return working_set::move_refs(&repo, &arg),
        "tag-rename" => return tag_rename(&repo, &arg, &arg2),
        "submodule-discard" => return submodule_discard(&repo, &arg),
        "lfs-untrack" => return lfs_untrack(&repo, &arg),
        // the LFS objects of the commits in `arg` for the files in `arg2`, comma separated; git-lfs takes refs only after a remote: the branch's own, else origin
        "lfs-fetch" => {
            // the remote by its configured name, which may hold a slash
            let head = git(&repo, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_default();
            let up = if head.trim().is_empty() { String::new() } else { git(&repo, &["for-each-ref", "--format=%(upstream:remotename)", head.trim()]).unwrap_or_default() };
            let remote = match up.trim() {
                "" => "origin",
                r => r,
            };
            let include = format!("--include={arg2}");
            let mut args = vec!["--no-literal-pathspecs", "lfs", "fetch", &include, remote];
            for rev in arg.split_whitespace() {
                args.push(not_option(rev)?);
            }
            return git_with_stderr(&repo, &args);
        }
        // arg2: JSON [new branch, commit it starts from]
        "worktree-add-new" => {
            let [branch, from]: [String; 2] = serde_json::from_str(&arg2).map_err(|e| e.to_string())?;
            return git_with_stderr(&repo, &["worktree", "add", "-b", not_option(&branch)?, not_option(&arg)?, not_option(&from)?]);
        }
        "worktree-remove" => return worktree_remove(&repo, &arg),
        "submodule-delete" => return submodule_delete(&repo, &arg, &arg2),
        // arg the other worktree's folder, arg2 its branch
        "worktree-swap" => return worktree_swap(&repo, &arg, &arg2),
        // arg the new branch, arg2 the commit this one goes back to
        "branch-move" => return branch_move(&repo, &arg, &arg2),
        "stash-apply" => return stash_restore(&repo, "apply", &arg),
        // arg the index tree before the apply, arg2 the print after it
        "stash-undo" => return stash_undo(&repo, &arg, &arg2),
        "stash-pop" => return stash_restore(&repo, "pop", &arg),
        // arg the number, arg2 the repository as host/owner/name
        // a big fetch may take long: no limit
        "pr-checkout" => return gh_run(&repo, &["pr", "checkout", not_option(&arg)?, "-R", not_option(&arg2)?], None, None),
        // in the background: a key that needs its passphrase fails quietly instead of asking
        "auto-fetch" => return report(git_cmd(&repo, &["fetch", "--all", "--prune", NO_FETCH_HEAD], None, false)?),
        "discard-all" => {
            git(&repo, &["reset", "-q", "--hard"])?;
            return git_with_stderr(&repo, &["clean", "-fd"]);
        }
        // an edit step: its commit takes the message, with the staged changes if any; `rebase --continue` alone would only add those
        "continue" if state == "rebase" && !arg.is_empty() && at_edit_step(&repo)? => {
            git(&repo, &["commit", "--amend", "-q", "--allow-empty", "-m", &arg])?;
        }
        // a reworded step: commit it here, the sequence then moves on from it
        "continue" if state != "merge" && !arg.is_empty() && git(&repo, &["diff", "--cached", "--quiet"]).is_err() => {
            git(&repo, &["commit", "-q", "-m", &arg])?;
            // a lone cherry-pick or revert ends with its commit
            if state != "rebase" && !git_dir(&repo)?.join("sequencer").exists() {
                return Ok(String::new());
            }
        }
        _ => {}
    }
    let args: Vec<&str> = match op.as_str() {
        "fetch" => vec!["fetch", "--all", "--prune", NO_FETCH_HEAD],
        "pull" => match arg.as_str() {
            "ff-only" => vec!["pull", "--ff-only"],
            "rebase" => vec!["pull", "--rebase"],
            // fast-forward when possible, else a merge commit
            _ => vec!["pull", "--no-rebase"],
        },
        "push" => vec!["push"],
        // git-lfs globs its own pathspecs: under literal ones it fetches nothing, and still succeeds
        "lfs-pull" => vec!["--no-literal-pathspecs", "lfs", "pull"],
        // arg2 "file": the path itself, its glob characters escaped
        "lfs-track" if arg2 == "file" => vec!["lfs", "track", "--filename", "--", &arg],
        "lfs-track" => vec!["lfs", "track", "--", &arg],
        "lfs-prune" => vec!["lfs", "prune"],
        // its own `git clean -- :/` of the untracked files it saved: under literal pathspecs it removes none
        "stash-push" if !arg.is_empty() => vec!["--no-literal-pathspecs", "stash", "push", "-u", "-m", &arg],
        "stash-push" => vec!["--no-literal-pathspecs", "stash", "push", "-u"],
        "stash-files" => paths(&["stash", "push", "-u", "--"]),
        "stage" => paths(&["add", "-A", "--"]),
        "unstage" => paths(&["reset", "-q", "--"]),
        "discard" => paths(&["checkout", "--"]),
        "clean" => paths(&["clean", "-f", "--"]),
        // back to HEAD in the index and the work tree: a file HEAD lacks leaves both
        "discard-staged" => paths(&["restore", "--source=HEAD", "--staged", "--worktree", "--"]),
        // ignored from now on: kept on disk, its removal staged
        "untrack" => paths(&["rm", "-q", "--cached", "--"]),
        "stage-all" => vec!["add", "-A"],
        "unstage-all" => vec!["reset", "-q"],
        "commit" => vec!["commit", "-m", &arg],
        "amend" => vec!["commit", "--amend", "-m", &arg],
        // --only with no paths rewrites the message and leaves staged changes out
        "reword" => vec!["commit", "--amend", "--only", "-m", &arg],
        "reset-soft" => vec!["reset", "--soft", not_option(&arg)?],
        "reset-keep" => vec!["reset", "--keep", not_option(&arg)?],
        "reset-mixed" => vec!["reset", "-q", "--mixed", not_option(&arg)?],
        "reset-hard" => vec!["reset", "-q", "--hard", not_option(&arg)?],
        "revert" => vec!["revert", "--no-edit", not_option(&arg)?],
        // the branch moves to the commit, then is checked out
        "checkout-reset" => vec!["checkout", "-B", not_option(&arg)?, not_option(&arg2)?],
        // arg is the new name, arg2 where it starts
        "branch-create" => vec!["checkout", "-b", not_option(&arg)?, not_option(&arg2)?],
        "branch-rename" => vec!["branch", "-m", not_option(&arg)?, not_option(&arg2)?],
        "branch-upstream" => vec!["branch", "-u", not_option(&arg2)?, not_option(&arg)?],
        "branch-unset-upstream" => vec!["branch", "--unset-upstream", not_option(&arg)?],
        // annotated, the name as message: tag.gpgSign makes git refuse a tag without one
        "tag-create" => vec!["tag", "-m", &arg, not_option(&arg)?, not_option(&arg2)?],
        "tag-delete" => vec!["tag", "-d", not_option(&arg)?],
        // a stray remote ref: arg its full name, arg2 the commit it was shown at, refused if it moved since
        "stray-delete" if arg.starts_with("refs/remotes/") => vec!["update-ref", "-d", &arg, not_option(&arg2)?],
        // arg is the remote, arg2 the tag
        "tag-push" => vec!["push", not_option(&arg)?, not_option(&arg2).map(|_| tag.as_str())?],
        // arg is the remote, arg2 the full ref on it, with the object it should still hold
        "push-delete" => match &lease {
            Some(lease) => vec!["push", not_option(&arg)?, lease, "--delete", not_option(doomed)?],
            None => vec!["push", not_option(&arg)?, "--delete", not_option(doomed)?],
        },
        "fetch-remote" => vec!["fetch", "--prune", NO_FETCH_HEAD, not_option(&arg)?],
        // added even when its fetch fails: the sidebar lists it to edit the URL
        "remote-add" => vec!["remote", "add", "-f", not_option(&arg)?, not_option(&arg2)?],
        "remote-remove" => vec!["remote", "remove", not_option(&arg)?],
        // first push of a branch: arg is the remote, arg2 the branch name there
        "push-upstream" => vec!["push", "-u", not_option(&arg)?, not_option(&arg2).map(|_| upstream.as_str())?],
        // a branch by name, checked out or not: arg is the branch
        "push-branch" => return push_branch(&repo, &arg, &[]),
        "push-branch-force" => return push_branch(&repo, &arg, LEASE),
        "pull-branch" => return pull_branch(&repo, &arg),
        // a branch's first push: arg is the remote, arg2 "branch:its name there"
        "push-branch-upstream" => return push_branch_as(&repo, &arg, &arg2, &["-u"]),
        // the same push forced, offered once one is refused as non-fast-forward (as are the -force below)
        "push-branch-upstream-force" => return push_branch_as(&repo, &arg, &arg2, &[&["-u"], LEASE].concat()),
        // a push elsewhere than its own, once: arg the remote, arg2 "branch:its name there"; its upstream and push remote stay
        "push-branch-to" => return push_branch_as(&repo, &arg, &arg2, &[]),
        "push-branch-to-force" => return push_branch_as(&repo, &arg, &arg2, LEASE),
        // arg the remote branch arg2 is pushed to under its own name, then its push remote
        "push-branch-remote" => return push_branch_remote(&repo, &arg, &arg2, &[]),
        "push-branch-remote-force" => return push_branch_remote(&repo, &arg, &arg2, LEASE),
        // worktree only: the restored file shows up unstaged, for review
        "restore-file" => vec!["restore", "--source", not_option(&arg)?, "--", &arg2],
        "checkout" => vec!["checkout", not_option(&arg)?],
        "merge" => vec!["merge", not_option(merged)?],
        "merge-ff" => vec!["merge", "--ff-only", not_option(&arg)?],
        "rebase" => vec!["rebase", not_option(&arg)?],
        "cherry-pick" => vec!["cherry-pick", not_option(&arg)?],
        "branch-delete" => vec!["branch", "-d", not_option(&arg)?],
        "branch-force-delete" => vec!["branch", "-D", not_option(&arg)?],
        // the branch names, NUL separated
        "branches-delete" => paths(&["branch", "-D", "--"]),
        "worktree-force-remove" => vec!["worktree", "remove", "--force", not_option(&arg)?],
        "worktree-prune" => vec!["worktree", "prune"],
        // a branch only on a remote gets its local tracking one
        "worktree-add" => vec!["worktree", "add", not_option(&arg)?, not_option(&arg2)?],
        "submodule-update" => vec!["submodule", "update", "--init", "--", not_option(&arg)?],
        "submodule-add" => vec!["submodule", "add", "--", &arg, not_option(&arg2)?],
        "submodule-set-url" => vec!["submodule", "set-url", "--", not_option(&arg)?, not_option(&arg2)?],
        "stash-drop" => vec!["stash", "drop", not_option(&arg)?],
        // a branch's merge into the working set: krill's own commit, its message kept, which no hook judges
        "continue" if state == "merge" && working_set::merging_in(&repo) => vec!["commit", "--no-edit", "--no-verify"],
        "continue" if state == "merge" && !arg.is_empty() => vec!["commit", "-m", &arg],
        "continue" if state == "merge" => vec!["commit", "--no-edit"],
        "skip" if state != "merge" && !state.is_empty() => vec![state.as_str(), "--skip"],
        "continue" if !state.is_empty() => vec![state.as_str(), "--continue"],
        "abort" if !state.is_empty() => vec![state.as_str(), "--abort"],
        _ => return Err(format!("{op}: nothing to do")),
    };
    git_with_stderr(&repo, &args)
}

/// \brief Open an http(s) link in the browser.
#[tauri::command(async)]
fn open_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err(format!("{url} is not a web link"));
    }
    reap(command(opener()).arg(&url).spawn().map_err(|e| e.to_string())?);
    Ok(())
}

/// \brief Whether the window may go to `url`: a web link, from a PDF's viewer say, goes to the browser instead of replacing the app.
fn stays_in_app(url: &tauri::Url) -> bool {
    // Windows serves the app from http://tauri.localhost, `tauri dev` from localhost: any other local server is the browser's
    let app = match url.host_str() {
        Some("tauri.localhost") => true,
        Some("localhost") => cfg!(debug_assertions),
        _ => false,
    };
    let web = matches!(url.scheme(), "http" | "https") && !app;
    if web {
        let _ = open_url(url.to_string());
    }
    !web
}

/// \brief The login shell's PATH: started from the Finder, an app gets launchd's bare one, without Homebrew's git-lfs and gh.
#[cfg(target_os = "macos")]
fn login_path() {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let Ok(out) = command(shell).args(["-l", "-c", "printf '\\n%s' \"$PATH\""]).stdin(Stdio::null()).output() else { return };
    // its profile may print first: the last line is ours
    if let Some(path) = String::from_utf8_lossy(&out.stdout).lines().last().filter(|p| out.status.success() && !p.is_empty()) {
        // before any other thread starts
        unsafe { std::env::set_var("PATH", path) };
    }
}

/// \brief macOS's menu bar, its default one minus Close Window and Undo: their Cmd+W and Cmd+Z would beat krill's own (close the tab, undo in git).
#[cfg(target_os = "macos")]
fn mac_menu(h: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, PredefinedMenuItem as Item, Submenu};
    let app = Submenu::with_items(h, "Git Krill", true, &[&Item::about(h, None, None)?, &Item::separator(h)?, &Item::hide(h, None)?, &Item::quit(h, None)?])?;
    // a text field copies and pastes only through these
    let edit = Submenu::with_items(h, "Edit", true, &[&Item::cut(h, None)?, &Item::copy(h, None)?, &Item::paste(h, None)?, &Item::select_all(h, None)?])?;
    Menu::with_items(h, &[&app, &edit])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    askpass::helper();
    if trace_file().is_some() {
        trace(&format!("Git Krill {} started", env!("CARGO_PKG_VERSION")));
    }
    #[cfg(target_os = "macos")]
    login_path();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri::plugin::Builder::<tauri::Wry>::new("links").on_navigation(|_, url| stays_in_app(url)).build())
        .manage(pty::Ptys::default())
        .manage(askpass::Askpass::default())
        .setup(|app| {
            if let Ok(dir) = tauri::Manager::path(app).app_data_dir() {
                keep_panics(dir.join("crash.log"));
            }
            if let Err(e) = askpass::start(app.handle()) {
                eprintln!("no passphrase prompts: {e}");
            }
            // the first launch fills the screen; later ones get the size the window-state plugin saved
            if let (Some(w), Ok(dir)) = (tauri::Manager::get_webview_window(app, "main"), tauri::Manager::path(app).app_config_dir()) {
                if !dir.join(tauri_plugin_window_state::DEFAULT_FILENAME).exists() {
                    w.maximize()?;
                }
            }
            #[cfg(target_os = "macos")]
            app.set_menu(mac_menu(app.handle())?)?;
            // WebKitGTK checks spelling only when asked, in languages given: the desktop's, and English for commit messages
            #[cfg(target_os = "linux")]
            if let Some(w) = tauri::Manager::get_webview_window(app, "main") {
                w.with_webview(|w| {
                    use webkit2gtk::{WebContextExt, WebViewExt};
                    let Some(c) = w.inner().context() else { return };
                    let mut langs: Vec<String> = webkit2gtk::glib::language_names().iter().map(|l| l.to_string()).collect();
                    if !langs.iter().any(|l| l == "en_US") {
                        langs.push("en_US".into());
                    }
                    c.set_spell_checking_languages(&langs.iter().map(String::as_str).collect::<Vec<_>>());
                    c.set_spell_checking_enabled(true);
                })?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            already_in,
            working_set::working_set_branches,
            initial_repo, init, clone, repo_root, log, status, refs, op_info, conflict_text, commit_info, line_stats, wip_line_stats, merge_base, commits_under, blob, file_log, blame, stop_blame, gh_verified, gh, pr_base, remote_tags, submodule_change, write_file, stage_text, git_op, tree_files, open_in_editor, on_disk, worktree_main, lfs_patterns, version_ids, keeps_crlf,
            is_merged, has_identity, gh_auth_status, find_repos, revert_lines, index_tree, stash_print, clone_cancel, tracing, last_crash, update_url, trace_line, open_default, open_version, file_bytes, binary_text, text_part, diff_hunks, tool_status, install_git, install_gh, repo_projects, repo_project, global_config, set_global_config, trust_folder, delete_file, open_url, remote_urls, edit_remote, worktree_losses,
            pty::pty_spawn, pty::pty_write, pty::pty_resize, pty::pty_kill, askpass::askpass_reply
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_, _| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn push_destinations() {
        let dest = |remote: &str, tracking: &str, upstream: &str, simple: bool| push_dest(remote, tracking, upstream, "topic", &PushConfig { simple, decided: Vec::new() });
        let own = Some(("origin".to_string(), "refs/heads/topic".to_string()));
        // @{push} as git names it
        assert_eq!(dest("origin", "refs/remotes/origin/topic", "origin", true), own);
        assert_eq!(dest("origin", "refs/remotes/origin/main", "origin", false), Some(("origin".to_string(), "refs/heads/main".to_string())));
        // an upstream of another name on the same remote, which git refuses: under its own name
        assert_eq!(dest("origin", "", "origin", true), own);
        // to another remote than the upstream's: under its own name, as git does
        assert_eq!(dest("fork", "", "origin", true), Some(("fork".to_string(), "refs/heads/topic".to_string())));
        // no upstream, push.default nothing, a local upstream: nowhere
        assert_eq!(dest("origin", "", "", true), None);
        assert_eq!(dest("origin", "", "origin", false), None);
        assert_eq!(dest(".", "", ".", true), None);
        // a remote's push refspec decides, as refs/for/<branch> on a review server
        assert_eq!(push_dest("origin", "", "origin", "topic", &PushConfig { simple: true, decided: vec!["origin".into()] }), None);
    }

    #[test]
    fn krills_fetches_leave_fetch_head_to_pull() {
        let dir = std::env::temp_dir().join(format!("krill-fetch-head-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let script = "git init -q --bare -b main origin.git && git init -q -b main repo && cd repo && git -c user.name=t -c user.email=t@t -c commit.gpgSign=false commit -q --allow-empty -m a && git remote add origin ../origin.git && git push -q origin main";
        assert!(std::process::Command::new("sh").current_dir(&dir).args(["-c", script]).env("HOME", &dir).status().unwrap().success());
        let repo = dir.join("repo").to_string_lossy().to_string();
        for (op, arg) in [("fetch", ""), ("auto-fetch", ""), ("fetch-remote", "origin")] {
            let (repo, op_name) = (repo.clone(), op.to_string());
            tauri::async_runtime::block_on(tauri::async_runtime::spawn(async move { git_op(repo, op_name, arg.into(), None) })).unwrap().unwrap();
            assert!(!dir.join("repo/.git/FETCH_HEAD").exists(), "{op} wrote FETCH_HEAD");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn panic_kept_once() {
        let file = std::env::temp_dir().join(format!("krill-crash-{}.log", std::process::id()));
        keep_panics(file.clone());
        let _ = std::panic::catch_unwind(|| panic!("boom"));
        let _ = std::panic::take_hook();
        let text = last_crash();
        assert!(text.contains("boom") && text.contains("lib.rs"), "{text}");
        assert!(!file.exists() && last_crash().is_empty());
    }

    #[test]
    fn progress_lines() {
        let out = Output { status: Default::default(), stdout: Vec::new(), stderr: b"Preparing worktree\nUpdating files:  67% (2/3)\rUpdating files: 100% (3/3)\rUpdating files: 100% (3/3), done.\r\nHEAD is now at abc fix\n".to_vec() };
        assert_eq!(output_text(&out), "Preparing worktree\nUpdating files: 100% (3/3), done.\nHEAD is now at abc fix");
        assert_eq!(progress("remote: Counting objects:  42% (21/50)"), Some(("Counting objects", 42)));
        assert_eq!(progress("Receiving objects: 100% (5/5), done."), Some(("Receiving objects", 100)));
        assert_eq!(progress("Cloning into 'x'..."), None);
        assert_eq!(progress("warning: redirecting to https://x/"), None);
    }

    #[test]
    fn program_types() {
        let program = if cfg!(windows) { "build.BAT" } else if cfg!(target_os = "macos") { "run.command" } else { "app.desktop" };
        assert!(runs_when_opened(Path::new(program)));
        assert!(!runs_when_opened(Path::new("README.md")));
        assert!(!runs_when_opened(Path::new("Makefile")));
    }

    #[test]
    fn binary_listings() {
        assert_eq!(hex_text(b"\x7fELF hi\0"), "7f 45 4c 46 20 68 69 00                           .ELF hi.");
        assert_eq!(hex_text(&[b'a'; 17]).lines().map(str::len).collect::<Vec<_>>(), [66, 51]);
        // this test's own executable: ELF, PE or Mach-O
        let exe = std::fs::read(std::env::current_exe().unwrap()).unwrap();
        let text = symbol_text(&object::File::parse(&*exe).unwrap());
        assert!(text.contains("binary_listings") && text.contains("\nSection ") && text.contains("\nSymbol "), "{}", &text[..500]);
    }

    #[test]
    fn text_parts() {
        // a long line cut on a character, names with a space or a quote matched
        assert_eq!(whole_lines("aé".as_bytes().get(..2).unwrap(), None, false), (1, 1));
        assert_eq!(char_end("aé".as_bytes()), 3);
        assert!(new_side(b"+++ b/my file.txt\t", "my file.txt"));
        assert!(new_side(b"+++ \"b/a\\\"b.txt\"", "a\"b.txt"));
        assert!(!new_side(b"+++ b/other.txt", "my file.txt"));
        assert_eq!(whole_lines(b"a\nbb\nccc", None, false), (5, 2));
        assert_eq!(whole_lines(b"a\nbb\nccc", None, true), (8, 3));
        assert_eq!(whole_lines(b"a\nbb\nccc", Some(1), false), (2, 1));
        assert_eq!(whole_lines(b"a\nbb\nccc", Some(5), true), (8, 3));
        assert_eq!(whole_lines(b"a\nbb\n", Some(0), false), (0, 0));
        assert_eq!(hunk("@@ -12,0 +13,4 @@ fn x"), Some((12, 0, 13, 4)));
        assert_eq!(hunk("@@ -7 +7 @@"), Some((7, 1, 7, 1)));
    }
}
