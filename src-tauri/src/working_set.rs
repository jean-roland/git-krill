//! The working set: branches merged in one commit to work on at once, and staged changes moved into the commits of those branches.

use super::{branch_name, git, git_bytes, git_command, git_dir, git_with_stderr, not_option, op_state, output_text};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::process::Stdio;

/// The working set commit's subject: krill, and a terminal user, tell it from any other merge by it.
pub const SUBJECT: &str = "krill working set";
/// The branch krill keeps the working set commit on.
const BRANCH: &str = "krill/working-set";
// a diff `git apply` reads back whatever the user's diff settings: no textconv, context, submodules as their commits
const PATCH: [&str; 11] = ["diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "-U3", "--submodule=short", "--ignore-submodules=none", "--src-prefix=a/", "--dst-prefix=b/"];
// the line a rewrite ends its output with: the branches it moved, for Undo, as JSON [[full name, before, after]]
const MOVED: &str = "krill moved ";
// the file in the git folder naming the branch, or the commit, the last working set started from
const STARTED_FROM: &str = "krill-working-set-from";

/// A temporary index and patch file in the git folder, removed with it: trees made without touching the real index.
struct Scratch {
    index: PathBuf,
    patch: PathBuf,
}

impl Scratch {
    fn new(repo: &str, patch: &[u8]) -> Result<Self, String> {
        let dir = git_dir(repo)?;
        let s = Scratch { index: dir.join(format!("krill-index-{}", std::process::id())), patch: dir.join(format!("krill-patch-{}", std::process::id())) };
        std::fs::write(&s.patch, patch).map_err(|e| e.to_string())?;
        Ok(s)
    }

    /// \brief Tree `tree` with the patch applied, reversed when `reverse`: the new tree, or git apply's complaint.
    fn apply(&self, repo: &str, tree: &str, reverse: bool) -> Result<String, String> {
        let on = [("GIT_INDEX_FILE", self.index.to_string_lossy().into_owned())];
        git_with(repo, &["read-tree", not_option(tree)?], &on, b"")?;
        let patch = self.patch.to_string_lossy();
        let args = if reverse { vec!["apply", "--cached", "--whitespace=nowarn", "-R", &patch] } else { vec!["apply", "--cached", "--whitespace=nowarn", &patch] };
        git_with(repo, &args, &on, b"")?;
        git_with(repo, &["write-tree"], &on, b"")
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.index);
        let _ = std::fs::remove_file(&self.patch);
    }
}

/// \brief Git with `envs` set and `input` on its stdin: its stdout trimmed, all it said as the error.
fn git_with(repo: &str, args: &[&str], envs: &[(&str, String)], input: &[u8]) -> Result<String, String> {
    let mut cmd = git_command(repo, args, true);
    cmd.envs(envs.iter().map(|(k, v)| (*k, v.as_str()))).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    // a commit message at most: git reads it whole before it writes
    child.stdin.take().unwrap().write_all(input).map_err(|e| e.to_string())?;
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if out.status.success() { Ok(String::from_utf8_lossy(&out.stdout).trim().to_string()) } else { Err(output_text(&out)) }
}

/// \brief The object `name` names, or an error saying it was not found.
fn rev(repo: &str, name: &str) -> Result<String, String> {
    Ok(git(repo, &["rev-parse", "--verify", "-q", not_option(name)?]).map_err(|_| format!("{name} not found"))?.trim().to_string())
}

/// A commit as git stores it: what making it again needs.
struct Raw {
    tree: String,
    parents: Vec<String>,
    // GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL and GIT_AUTHOR_DATE (raw "<seconds> <zone>")
    // ponytail: read as UTF-8, a Latin-1 name comes back with U+FFFD; bytes on unix if one shows up
    author: [(&'static str, String); 3],
    // the message's encoding header, empty for UTF-8: the bytes are kept in it
    encoding: String,
    message: Vec<u8>,
}

/// \brief Commit `c` read from its object: tree, parents, author and the message byte for byte.
fn raw(repo: &str, c: &str) -> Result<Raw, String> {
    let bytes = git_bytes(repo, &["cat-file", "commit", not_option(c)?], None)?;
    let split = bytes.windows(2).position(|w| w == b"\n\n").map_or(bytes.len(), |i| i + 2);
    let head = String::from_utf8_lossy(&bytes[..split]);
    let field = |key: &str| head.lines().filter_map(|l| l.strip_prefix(key)).map(String::from).collect::<Vec<_>>();
    let author = field("author ").pop().ok_or(format!("{c} has no author"))?;
    // "Name <email> 1700000000 +0100": the name may hold spaces, never "<"
    let (name, rest) = author.split_once(" <").ok_or(format!("{c}'s author is unreadable"))?;
    let (email, date) = rest.split_once("> ").ok_or(format!("{c}'s author is unreadable"))?;
    Ok(Raw {
        tree: field("tree ").pop().ok_or(format!("{c} has no tree"))?,
        parents: field("parent "),
        // "@": seconds since 1970 however few, as git reads a raw date
        author: [("GIT_AUTHOR_NAME", name.to_string()), ("GIT_AUTHOR_EMAIL", email.to_string()), ("GIT_AUTHOR_DATE", format!("@{date}"))],
        encoding: field("encoding ").pop().unwrap_or_default(),
        message: bytes[split..].to_vec(),
    })
}

/// \brief A commit of `tree` on `parents` with `message` in `encoding` ("" for UTF-8), by `author` when given, else the user; signed when commit.gpgSign asks, as `git commit` does and commit-tree does not.
fn commit_tree(repo: &str, tree: &str, parents: &[String], message: &[u8], encoding: &str, author: &[(&str, String)]) -> Result<String, String> {
    let encoded = format!("i18n.commitEncoding={}", if encoding.is_empty() { "UTF-8" } else { encoding });
    let mut args = vec!["-c", &encoded, "commit-tree", not_option(tree)?];
    for p in parents {
        args.extend(["-p", not_option(p)?]);
    }
    let signs = git(repo, &["config", "--bool", "commit.gpgSign"]).is_ok_and(|v| v.trim() == "true");
    if signs {
        args.push("-S");
    }
    git_with(repo, &args, author, message)
}

/// \brief "<short hash> <subject>" of commit `c`, for messages; empty when unreadable.
fn subject_of(repo: &str, c: &str) -> String {
    git(repo, &["log", "-1", "--format=%h %s", c]).map(|s| s.trim().to_string()).unwrap_or_default()
}

/// \brief The first of `branches` (full names) another worktree has checked out, with its folder: moving it would change its HEAD under its files.
/// Git keeps a branch in one worktree only: HEAD's own is the one checked out here, whatever folder a repo tool checkout lists.
fn held_elsewhere(repo: &str, branches: &[&str]) -> Result<Option<(String, String)>, String> {
    let mine = git(repo, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_default();
    let list = git(repo, &["worktree", "list", "--porcelain"])?;
    let mut folder = "";
    for line in list.lines() {
        if let Some(f) = line.strip_prefix("worktree ") {
            folder = f;
        } else if let Some(name) = line.strip_prefix("branch ") {
            if name != mine.trim() && branches.contains(&name) {
                return Ok(Some((name.trim_start_matches("refs/heads/").to_string(), folder.to_string())));
            }
        }
    }
    Ok(None)
}

/// \brief Whether HEAD is a working set commit.
fn on_working_set(repo: &str) -> Result<bool, String> {
    Ok(git(repo, &["log", "-1", "--format=%s", "HEAD"])?.trim() == SUBJECT)
}

/// \brief The shared branch the others start from: origin's HEAD, another remote's, else origin's main or master; None without a remote. A local main is no shared history: its commits may change.
pub fn trunk(repo: &str) -> Option<String> {
    let out = git(repo, &["for-each-ref", "--format=%(refname) %(symref)", "refs/remotes"]).ok()?;
    // a remote's HEAD is a symbolic ref: a branch named HEAD is none
    let names: Vec<&str> = out.lines().filter_map(|l| l.split_once(' ')).filter(|(n, s)| !n.ends_with("/HEAD") || !s.is_empty()).map(|(n, _)| n).collect();
    let remote_heads = names.iter().copied().filter(|n| n.ends_with("/HEAD"));
    // a clone has origin/HEAD; a repository pushed from here has none until `git remote set-head`
    let fallbacks = ["refs/remotes/origin/main", "refs/remotes/origin/master"];
    std::iter::once("refs/remotes/origin/HEAD").chain(remote_heads).chain(fallbacks).find(|n| names.contains(n)).map(String::from)
}

/// \brief Where a new branch starts from: the trunk, else the local main or master; None without any.
fn start_of_branches(repo: &str) -> Option<String> {
    trunk(repo).or_else(|| ["refs/heads/main", "refs/heads/master"].into_iter().find(|b| rev(repo, b).is_ok()).map(String::from))
}

/// \brief The local branches a commit to the working set may go to: those in HEAD's history and not on the trunk, the working set's own aside; the ones it merges first.
#[tauri::command(async)]
pub fn working_set_branches(repo: String) -> Result<Vec<String>, String> {
    let mut args = vec!["for-each-ref", "--merged", "HEAD", "--format=%(refname:short) %(objectname)"];
    let trunk = trunk(&repo);
    if let Some(t) = trunk.as_deref() {
        args.extend(["--no-merged", t]);
    }
    args.push("refs/heads");
    let parents = git(&repo, &["rev-parse", "HEAD^@"]).unwrap_or_default();
    let mut found: Vec<(bool, String)> = git(&repo, &args)?
        .lines()
        .filter_map(|l| l.split_once(' '))
        .filter(|(name, _)| *name != BRANCH)
        .map(|(name, tip)| (!parents.lines().any(|p| p == tip), name.to_string()))
        .collect();
    found.sort();
    Ok(found.into_iter().map(|(_, name)| name).collect())
}

/// \brief Work on branch `b` beside the checked out one: a working set commit on both, checked out on krill/working-set; the files stay, b's changes come in.
pub fn start(repo: &str, b: &str) -> Result<String, String> {
    if on_working_set(repo)? {
        return add(repo, b);
    }
    let set = format!("refs/heads/{BRANCH}");
    if let Some((_, folder)) = held_elsewhere(repo, &[&set])? {
        return Err(format!("The worktree {folder} works in {BRANCH}: one working set per repository"));
    }
    // a working set left earlier is taken over, unless commits were made on it
    let left = rev(repo, &set).ok();
    if let Some(tip) = &left {
        if git(repo, &["log", "-1", "--format=%s", tip])?.trim() != SUBJECT {
            return Err(format!("{BRANCH} holds commits of its own: rename or delete it first"));
        }
    }
    let head = rev(repo, "HEAD")?;
    let branch = git(repo, &["symbolic-ref", "-q", "HEAD"]).map(|b| b.trim().to_string()).ok();
    // where it started: an abort of its first merge goes back there, see abandon
    std::fs::write(git_dir(repo)?.join(STARTED_FROM), branch.as_deref().unwrap_or(&head)).map_err(|e| e.to_string())?;
    let tree = format!("{head}^{{tree}}");
    let w = commit_tree(repo, &tree, std::slice::from_ref(&head), SUBJECT.as_bytes(), "", &[])?;
    // the same tree: HEAD moves over without touching the index or the files
    git(repo, &["update-ref", "-m", "krill: start the working set", &set, &w])?;
    git(repo, &["symbolic-ref", "-m", "krill: start the working set", "HEAD", &set])?;
    match add(repo, b) {
        // refused before it merged anything: back where it was; a merge stopped on conflicts goes on in the working set
        Err(e) if op_state(repo)?.is_empty() => {
            let _ = match &branch {
                Some(b) => git(repo, &["symbolic-ref", "HEAD", b]),
                None => git(repo, &["update-ref", "--no-deref", "HEAD", &head]),
            };
            let _ = match &left {
                Some(tip) => git(repo, &["update-ref", &set, tip]),
                None => git(repo, &["update-ref", "-d", &set]),
            };
            Err(e)
        }
        out => out,
    }
}

/// \brief Branch `b` merged into the working set, conflicts resolved there as for any merge; then one working set commit on all its branches.
pub fn add(repo: &str, b: &str) -> Result<String, String> {
    if !on_working_set(repo)? {
        return Err("HEAD is not a working set commit".into());
    }
    let name = format!("refs/heads/{}", branch_name(repo, b)?);
    // krill's own commit, kept here: no hook judges its message
    let out = git_with_stderr(repo, &["merge", "--no-ff", "--no-edit", "--no-verify", "-m", SUBJECT, &name])?;
    flatten(repo)?;
    Ok(out)
}

/// \brief After the abort of a working set's first merge: HEAD back on the branch, or the commit, the working set started from, the working set gone. Any other working set stays.
pub fn abandon(repo: &str) -> Result<(), String> {
    let w = git(repo, &["log", "-1", "--format=%H%x00%P%x00%s", "HEAD"])?;
    let [w, parents, subject] = w.trim().splitn(3, '\0').collect::<Vec<_>>()[..] else { return Ok(()) };
    let from = std::fs::read_to_string(git_dir(repo)?.join(STARTED_FROM)).unwrap_or_default();
    // its one parent the commit it started from: no branch merged yet
    if subject != SUBJECT || parents.split_whitespace().count() != 1 || from.is_empty() {
        return Ok(());
    }
    // the same tree: HEAD goes back without touching the index or the files
    if from.starts_with("refs/") {
        git(repo, &["symbolic-ref", "-m", "krill: back from the working set", "HEAD", &from])?;
    } else {
        git(repo, &["update-ref", "--no-deref", "-m", "krill: back from the working set", "HEAD", &from])?;
    }
    git(repo, &["update-ref", "-d", &format!("refs/heads/{BRANCH}"), w])?;
    let _ = std::fs::remove_file(git_dir(repo)?.join(STARTED_FROM));
    Ok(())
}

/// \brief Whether the merge in progress is a branch's into the working set, from its message.
pub fn merging_in(repo: &str) -> bool {
    git_dir(repo).and_then(|d| std::fs::read_to_string(d.join("MERGE_MSG")).map_err(|e| e.to_string())).is_ok_and(|m| m.lines().next() == Some(SUBJECT))
}

/// \brief A working set commit merged into the one under it, as adding a branch makes: one commit on all their branches instead, a branch stacked on another in place of it.
pub fn flatten(repo: &str) -> Result<(), String> {
    let log = git(repo, &["log", "-2", "--first-parent", "--format=%H%x00%P%x00%s", "HEAD"])?;
    let rows: Vec<Vec<&str>> = log.lines().map(|l| l.split('\0').collect()).collect();
    let [top, under] = rows.as_slice() else { return Ok(()) };
    let added: Vec<&str> = top[1].split_whitespace().skip(1).collect();
    if top[2] != SUBJECT || under[2] != SUBJECT || added.is_empty() {
        return Ok(());
    }
    let all: Vec<&str> = under[1].split_whitespace().chain(added).collect();
    // a parent another one holds, as a branch now stacked on it, is no parent of its own
    let tips = git(repo, &[&["merge-base", "--independent"][..], &all].concat())?;
    let mut parents: Vec<String> = Vec::new();
    for p in all.iter().filter(|p| tips.lines().any(|t| t == **p)) {
        if !parents.iter().any(|q| q == p) {
            parents.push(p.to_string());
        }
    }
    let w = commit_tree(repo, &format!("{}^{{tree}}", top[0]), &parents, SUBJECT.as_bytes(), "", &[])?;
    git(repo, &["update-ref", "-m", "krill: one working set commit", "HEAD", &w, top[0]]).map(|_| ())
}

/// \brief Branch `b` out of the working set: its changes leave the files, the branch stays as it is; the local changes stay.
pub fn remove(repo: &str, b: &str) -> Result<String, String> {
    if !on_working_set(repo)? {
        return Err("HEAD is not a working set commit".into());
    }
    let tip = rev(repo, &format!("refs/heads/{}", branch_name(repo, b)?))?;
    let parents: Vec<String> = git(repo, &["rev-parse", "HEAD^@"])?.lines().map(String::from).collect();
    if !parents.contains(&tip) {
        return Err(format!("{b} is not on top of the working set: remove the branch stacked on it, or it moved since it joined"));
    }
    let others: Vec<String> = parents.into_iter().filter(|p| *p != tip).collect();
    if others.is_empty() {
        return Err(format!("{b} is the working set's last branch: check out a branch to leave the working set"));
    }
    // b's own changes: from where it left the others to its tip
    let base = git(repo, &[&["merge-base", tip.as_str()][..], &others.iter().map(String::as_str).collect::<Vec<_>>()].concat())?.trim().to_string();
    let scratch = Scratch::new(repo, &git_bytes(repo, &[&PATCH[..], &[base.as_str(), tip.as_str()]].concat(), None)?)?;
    let tree = scratch.apply(repo, "HEAD^{tree}", true).map_err(|e| format!("{b}'s changes do not come off the working set cleanly, a resolution or another branch changed their lines:\n{e}"))?;
    let w = commit_tree(repo, &tree, &others, SUBJECT.as_bytes(), "", &[])?;
    git_with_stderr(repo, &["reset", "--keep", &w])
}

/// \brief Hook `name` run as `git commit` runs it, `args` after it: its report, or its refusal; none before git 2.36, which has no `git hook`.
fn hook(repo: &str, name: &str, args: &[&str]) -> Result<String, String> {
    match git_with_stderr(repo, &[&["hook", "run", "--ignore-missing", name, "--"][..], args].concat()) {
        Err(e) if e.contains("is not a git command") => Ok(String::new()),
        out => out,
    }
}

/// \brief `message` through the commit-msg hook, which may refuse it or rewrite it in its file, as `git commit` does.
fn message_hook(repo: &str, message: &str) -> Result<String, String> {
    let file = git_dir(repo)?.join("COMMIT_EDITMSG");
    std::fs::write(&file, format!("{}\n", message.trim_end())).map_err(|e| e.to_string())?;
    hook(repo, "commit-msg", &[&file.to_string_lossy()])?;
    std::fs::read_to_string(&file).map_err(|e| e.to_string())
}

/// \brief Commit the staged changes on branch `b` of the working set, as `message`: the commits stacked on b, and the working set commit, take them too.
/// The pre-commit and commit-msg hooks run first, as for `git commit`.
pub fn commit_to(repo: &str, b: &str, message: &str) -> Result<String, String> {
    if !on_working_set(repo)? {
        return Err("HEAD is not a working set commit".into());
    }
    let b = not_option(branch_name(repo, b)?)?;
    let checked = hook(repo, "pre-commit", &[])?;
    let message = message_hook(repo, message)?;
    let name = format!("refs/heads/{b}");
    let done = if rev(repo, &name).is_ok() {
        rewrite(repo, &name, Change::Commit(b, &message))
    } else {
        // a new branch starts where the working set leaves the trunk, and goes if its commit cannot be made
        let start = start_of_branches(repo).ok_or(format!("{b} does not exist, and no main branch says where to start it"))?;
        let base = git(repo, &["merge-base", "HEAD", &start])?.trim().to_string();
        git(repo, &["branch", "--no-track", b, &base])?;
        rewrite(repo, &name, Change::Commit(b, &message)).inspect_err(|_| drop(git(repo, &["branch", "-D", b])))
    };
    done.map(|out| format!("{checked}\n{out}").trim().to_string())
}

/// \brief Amend commit `c`, in HEAD's history, with the staged changes to `paths`, NUL separated, all of them when empty; the pre-commit hook run first: the commits after it take them too.
pub fn amend_into(repo: &str, c: &str, paths: &str) -> Result<String, String> {
    let checked = hook(repo, "pre-commit", &[])?;
    let paths: Vec<&str> = paths.split('\0').filter(|p| !p.is_empty()).collect();
    rewrite(repo, c, Change::Amend(&paths)).map(|out| format!("{checked}\n{out}").trim().to_string())
}

/// \brief The changes of the files at `paths` (NUL separated), staged as they are now, amended into commit `c`; refused, their index entries come back as they were.
pub fn amend_files_into(repo: &str, c: &str, paths: &str) -> Result<String, String> {
    let list: Vec<&str> = paths.split('\0').filter(|p| !p.is_empty()).collect();
    let before = git_bytes(repo, &[&["ls-files", "-s", "-z", "--"][..], &list].concat(), None)?;
    git(repo, &[&["add", "-A", "--"][..], &list].concat())?;
    amend_into(repo, c, paths).inspect_err(|_| {
        // a path not in the index before leaves it again
        let _ = git(repo, &[&["rm", "-q", "--cached", "--ignore-unmatch", "--"][..], &list].concat());
        let _ = git_with(repo, &["update-index", "-z", "--index-info"], &[], &before);
    })
}

/// \brief Give commit `c`, in HEAD's history, `message`, through the commit-msg hook: the commits after it are made again on it, merges included.
pub fn reword_into(repo: &str, c: &str, message: &str) -> Result<String, String> {
    let message = message_hook(repo, message)?;
    rewrite(repo, c, Change::Reword(&message))
}

/// \brief Move branches as Undo and Redo of a rewrite do: `moves` is JSON [[full name, hash now, hash then]], "" for none; all at once, and none if one moved since.
/// HEAD's branch moves without its index or files, as a soft reset: the changes the rewrite took are staged again.
pub fn move_refs(repo: &str, moves: &str) -> Result<String, String> {
    let moves: Vec<[String; 3]> = serde_json::from_str(moves).map_err(|e| e.to_string())?;
    if let Some((b, folder)) = held_elsewhere(repo, &moves.iter().map(|[name, ..]| name.as_str()).collect::<Vec<_>>())? {
        return Err(format!("{b} is checked out in the worktree {folder} now: nothing changed"));
    }
    let mut stdin = String::new();
    for [name, now, then] in &moves {
        let hash = |h: &str| h.chars().all(|c| c.is_ascii_hexdigit());
        if !(name == "HEAD" || name.starts_with("refs/heads/")) || name.contains(char::is_whitespace) || !hash(now) || !hash(then) {
            return Err(format!("Not a branch move: {name} {now} {then}"));
        }
        stdin.push_str(&match (now.as_str(), then.as_str()) {
            (_, "") => format!("delete {name} {now}\n"),
            ("", _) => format!("create {name} {then}\n"),
            _ => format!("update {name} {then} {now}\n"),
        });
    }
    git_with(repo, &["update-ref", "-m", "krill: undo a rewrite", "--stdin"], &[], stdin.as_bytes()).map_err(|e| format!("A branch moved since: nothing changed\n{e}"))
}

/// \brief Take commit `c`, in HEAD's history, out: its changes come back staged, the commits after it are made again without them.
pub fn uncommit(repo: &str, c: &str) -> Result<String, String> {
    rewrite(repo, c, Change::Uncommit)
}

/// What a rewrite changes at its target; the commits after it are made again on top.
enum Change<'a> {
    /// the staged changes to these paths, all when empty, go into the target
    Amend(&'a [&'a str]),
    /// the staged changes go in a new commit right after the target: (the branch whose tip it is, the message)
    Commit(&'a str, &'a str),
    /// the target takes this message
    Reword(&'a str),
    /// the target goes, its changes out of the commits after it: staged, since the index stays
    Uncommit,
}

/// \brief Apply `change` to `target`, in HEAD's history. The commits from there to HEAD are made again, the staged changes in them too, author and message kept,
/// and the branches on them follow, HEAD's with them; the index and the files stay, the other staged changes still staged.
/// A new commit on a branch the trunk holds, one with no commits of its own yet, joins the working set commit as a parent of its own.
fn rewrite(repo: &str, target: &str, change: Change) -> Result<String, String> {
    if !op_state(repo)?.is_empty() {
        return Err("Finish the operation in progress first".into());
    }
    let t = rev(repo, &format!("{}^{{commit}}", not_option(target)?))?;
    if git(repo, &["merge-base", "--is-ancestor", &t, "HEAD"]).is_err() {
        return Err(format!("{} is not in HEAD's history", subject_of(repo, &t)));
    }
    let new = matches!(change, Change::Commit(..));
    // made again with each branch it merges, its message its name: it holds nothing of its own
    if !new && git(repo, &["log", "-1", "--format=%s", &t])?.trim() == SUBJECT {
        return Err("The working set commit is on no branch: change a commit of one of its branches".into());
    }
    let trunk = trunk(repo);
    let shared = trunk.as_deref().is_some_and(|tr| git(repo, &["merge-base", "--is-ancestor", &t, tr]).is_ok());
    if shared && !new {
        return Err(format!("{} is on {}: changing it would rewrite shared history", subject_of(repo, &t), trunk.unwrap_or_default().trim_start_matches("refs/remotes/").trim_start_matches("refs/heads/")));
    }
    let first = raw(repo, &t)?;
    // what goes into each commit: the staged changes, none for a reword, the target's own changes taken out for an uncommit
    let reverse = matches!(change, Change::Uncommit);
    let patch = match change {
        Change::Amend(paths) => git_bytes(repo, &[&PATCH[..], &["--cached", "HEAD", "--"], paths].concat(), None)?,
        Change::Commit(..) => git_bytes(repo, &[&PATCH[..], &["--cached", "HEAD"]].concat(), None)?,
        Change::Reword(_) => Vec::new(),
        Change::Uncommit if first.parents.len() == 1 => git_bytes(repo, &[&PATCH[..], &[first.parents[0].as_str(), t.as_str()]].concat(), None)?,
        Change::Uncommit => return Err(format!("{} is a merge or a root commit: it cannot be taken out", subject_of(repo, &t))),
    };
    if patch.is_empty() && matches!(change, Change::Amend(_) | Change::Commit(..)) {
        return Err("Nothing is staged".into());
    }
    // the commits from target to HEAD, oldest first, each with its parents: one line "commit parent..."; only HEAD after a branch the others start from too
    let path = if shared { git(repo, &["rev-list", "--parents", "-1", "HEAD"])? } else { git(repo, &["rev-list", "--parents", "--topo-order", "--reverse", "--ancestry-path", &format!("{t}..HEAD")])? };
    let moved: Vec<&str> = path.lines().filter_map(|l| l.split_whitespace().next()).collect();
    let tips = git(repo, &["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads"])?;
    // in a working set, every branch on these commits follows them; elsewhere HEAD's only, as a rebase moves it, the others with rebase.updateRefs
    let all_follow = on_working_set(repo)? || git(repo, &["config", "--bool", "rebase.updateRefs"]).is_ok_and(|v| v.trim() == "true");
    let head_ref = git(repo, &["symbolic-ref", "-q", "HEAD"]).map(|r| r.trim().to_string()).ok();
    let follows = |tip: &str, name: &str| {
        // the target's branches follow it, but for a new commit only the branch it goes on
        let on_path = moved.contains(&tip) || (tip == t && !matches!(change, Change::Commit(b, _) if name != format!("refs/heads/{b}")));
        on_path && (all_follow || head_ref.as_deref() == Some(name))
    };
    let branches: Vec<(&str, &str)> = tips.lines().filter_map(|l| l.split_once(' ')).filter(|(tip, name)| follows(tip, name)).collect();
    if let Some((b, folder)) = held_elsewhere(repo, &branches.iter().map(|(_, name)| *name).collect::<Vec<_>>())? {
        return Err(format!("{b} is checked out in the worktree {folder}: its commits cannot move from here"));
    }
    let scratch = Scratch::new(repo, &patch)?;
    // a commit's tree with the patch in, or out; as it was for a reword
    let changed = |tree: &str| if patch.is_empty() { Ok(tree.to_string()) } else { scratch.apply(repo, tree, reverse) };
    let mut made: HashMap<String, String> = HashMap::new();
    let tree = if reverse { first.tree.clone() } else { changed(&first.tree).map_err(|e| format!("The staged changes do not apply on {}: they need lines it does not have\n{e}", subject_of(repo, &t)))? };
    let landed = match change {
        Change::Commit(_, message) => commit_tree(repo, &tree, std::slice::from_ref(&t), message.as_bytes(), "", &[])?,
        Change::Amend(_) => commit_tree(repo, &tree, &first.parents, &first.message, &first.encoding, &first.author)?,
        Change::Reword(message) => commit_tree(repo, &tree, &first.parents, message.as_bytes(), "", &first.author)?,
        // its branches go back to its parent
        Change::Uncommit => first.parents[0].clone(),
    };
    made.insert(t.clone(), landed.clone());
    for line in path.lines() {
        let mut ids = line.split_whitespace();
        let Some(c) = ids.next() else { continue };
        let old = raw(repo, c)?;
        let mut parents: Vec<String> = ids.map(|p| made.get(p).cloned().unwrap_or_else(|| p.to_string())).collect();
        if shared {
            parents.push(landed.clone());
        }
        let why = if reverse { "changes the same lines after it: take that one out first" } else { "changes their lines too: put them there instead" };
        let tree = changed(&old.tree).map_err(|e| format!("The changes do not apply on {}, which {why}\n{e}", subject_of(repo, c)))?;
        made.insert(c.to_string(), commit_tree(repo, &tree, &parents, &old.message, &old.encoding, &old.author)?);
    }
    // all the branches at once, each only from where it was read; a detached HEAD by itself
    let mut refs: Vec<[String; 3]> = branches.iter().map(|(tip, name)| [name.to_string(), tip.to_string(), made[*tip].clone()]).collect();
    if git(repo, &["symbolic-ref", "-q", "HEAD"]).is_err() {
        let head = moved.last().copied().unwrap_or(&t);
        refs.push(["HEAD".into(), head.to_string(), made[head].clone()]);
    }
    let moves: String = refs.iter().map(|[name, old, new]| format!("update {name} {new} {old}\n")).collect();
    let what = match change {
        Change::Commit(b, _) => format!("Committed on {b}"),
        Change::Amend(_) => format!("Amended {}", subject_of(repo, &t)),
        Change::Reword(_) => format!("Reworded {}", subject_of(repo, &t)),
        Change::Uncommit => format!("Took {} out, its changes staged", subject_of(repo, &t)),
    };
    git_with(repo, &["update-ref", "-m", &format!("krill: {what}"), "--stdin"], &[], moves.as_bytes())?;
    let n = moved.len();
    let said = if n == 0 { what } else { format!("{what}; {n} commit{} after it made again", if n == 1 { "" } else { "s" }) };
    Ok(format!("{said}\n{MOVED}{}", serde_json::to_string(&refs).map_err(|e| e.to_string())?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    /// A repository in a temporary folder: main with a.txt, as origin's too, branches one and two each changing their own file, three stacked on two.
    fn fixture(name: &str) -> String {
        let dir = std::env::temp_dir().join(format!("krill-set-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let repo = dir.to_string_lossy().into_owned();
        let sh = |script: &str| assert!(Command::new("sh").current_dir(&dir).args(["-c", script]).env("HOME", &dir).status().unwrap().success(), "{script}");
        sh("git init -q -b main && git config user.name T && git config user.email t@t && git config commit.gpgSign false \
            && printf 'a\\nb\\nc\\n' > a.txt && git add . && git commit -qm base \
            && git switch -qc one && echo 1 > one.txt && git add . && git commit -qm one \
            && git switch -q main && git switch -qc two && echo 2 > two.txt && git add . && git commit -qm two \
            && git switch -qc three && echo 3 > three.txt && git add . && git commit -qm three && git switch -q one \
            && git update-ref refs/remotes/origin/main main");
        repo
    }

    /// `f` on a worker of the runtime: git() blocks in place, which only a worker may do.
    fn on_runtime<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
        tauri::async_runtime::block_on(tauri::async_runtime::spawn(async move { f() })).unwrap()
    }

    fn show(repo: &str, args: &[&str]) -> String {
        String::from_utf8(Command::new("git").current_dir(repo).args(args).output().unwrap().stdout).unwrap().trim().to_string()
    }

    #[test]
    fn working_set_commits_go_to_their_branches() {
        let repo = fixture("commit");
        on_runtime({
            let repo = repo.clone();
            move || {
                start(&repo, "three").unwrap();
                // one commit on one and three, two held by three
                assert_eq!(show(&repo, &["log", "-1", "--format=%s %P", "HEAD"]), format!("{SUBJECT} {} {}", show(&repo, &["rev-parse", "one"]), show(&repo, &["rev-parse", "three"])));
                assert_eq!(show(&repo, &["branch", "--show-current"]), BRANCH);
                assert_eq!(working_set_branches(repo.clone()).unwrap(), ["one", "three", "two"]);
                // a change on two, the lower branch of a stack: three is made again on top of it
                std::fs::write(format!("{repo}/two.txt"), "2\n2b\n").unwrap();
                std::fs::write(format!("{repo}/one.txt"), "1\n1b\n").unwrap();
                show(&repo, &["add", "two.txt"]);
                commit_to(&repo, "two", "two more").unwrap();
                assert_eq!(show(&repo, &["log", "--format=%s", "three"]), "three\ntwo more\ntwo\nbase");
                assert_eq!(show(&repo, &["show", "three:two.txt"]), "2\n2b");
                assert_eq!(show(&repo, &["log", "-1", "--format=%P", "HEAD"]), format!("{} {}", show(&repo, &["rev-parse", "one"]), show(&repo, &["rev-parse", "three"])));
                // staged changes gone into history, the unstaged one still there
                assert_eq!(show(&repo, &["status", "--porcelain"]), "M one.txt");
                // amended into one's only commit
                show(&repo, &["add", "one.txt"]);
                amend_into(&repo, "one", "").unwrap();
                assert_eq!(show(&repo, &["log", "--format=%s", "one"]), "one\nbase");
                assert_eq!(show(&repo, &["show", "one:one.txt"]), "1\n1b");
                assert_eq!(show(&repo, &["status", "--porcelain"]), "");
                // a new branch, from the base everyone shares: its first commit joins the working set
                std::fs::write(format!("{repo}/four.txt"), "4\n").unwrap();
                show(&repo, &["add", "four.txt"]);
                commit_to(&repo, "four", "four").unwrap();
                assert_eq!(show(&repo, &["log", "--format=%s", "four"]), "four\nbase");
                assert_eq!(show(&repo, &["rev-list", "--count", "--no-walk", "HEAD^@"]), "3");
                // two leaves: three held it, so three is still on top
                assert!(remove(&repo, "two").is_err());
                remove(&repo, "three").unwrap();
                assert!(!std::path::Path::new(&format!("{repo}/three.txt")).exists() && !std::path::Path::new(&format!("{repo}/two.txt")).exists());
                assert_eq!(show(&repo, &["rev-list", "--count", "--no-walk", "HEAD^@"]), "2");
                add(&repo, "three").unwrap();
                assert_eq!(show(&repo, &["show", "HEAD:three.txt"]), "3");
            }
        });
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn commits_pass_the_hooks() {
        let repo = fixture("hooks");
        let hooks = format!("{repo}/.git/hooks");
        std::fs::write(format!("{hooks}/pre-commit"), "#!/bin/sh\nif git diff --cached | grep -q forbidden; then echo 'no forbidden words' >&2; exit 1; fi\n").unwrap();
        std::fs::write(format!("{hooks}/commit-msg"), "#!/bin/sh\ngrep -q '^[a-z]*: ' \"$1\" || exit 1\nprintf '\\nSigned-off-by: T\\n' >> \"$1\"\n").unwrap();
        Command::new("chmod").args(["+x", &format!("{hooks}/pre-commit"), &format!("{hooks}/commit-msg")]).status().unwrap();
        on_runtime({
            let repo = repo.clone();
            move || {
                // the working set's own message is no conventional commit: its merge runs no hook
                start(&repo, "two").unwrap();
                std::fs::write(format!("{repo}/one.txt"), "forbidden\n").unwrap();
                show(&repo, &["add", "one.txt"]);
                assert!(commit_to(&repo, "one", "refused").unwrap_err().contains("no forbidden words"));
                assert_eq!(show(&repo, &["log", "-1", "--format=%s", "one"]), "one");
                std::fs::write(format!("{repo}/one.txt"), "fine\n").unwrap();
                show(&repo, &["add", "one.txt"]);
                commit_to(&repo, "one", "feat: kept").unwrap();
                assert_eq!(show(&repo, &["log", "-1", "--format=%B", "one"]), "feat: kept\n\nSigned-off-by: T");
            }
        });
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn amend_takes_only_the_paths_given() {
        let repo = fixture("paths");
        on_runtime({
            let repo = repo.clone();
            move || {
                // on a plain branch: no working set needed
                std::fs::write(format!("{repo}/one.txt"), "1\n1b\n").unwrap();
                std::fs::write(format!("{repo}/a.txt"), "a\nb\nc\nd\n").unwrap();
                show(&repo, &["add", "."]);
                amend_into(&repo, "one", "one.txt").unwrap();
                assert_eq!(show(&repo, &["show", "one:one.txt"]), "1\n1b");
                assert_eq!(show(&repo, &["show", "one:a.txt"]), "a\nb\nc");
                assert_eq!(show(&repo, &["status", "--porcelain"]), "M  a.txt");
            }
        });
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn guards_hold() {
        let repo = fixture("guards");
        on_runtime({
            let repo = repo.clone();
            move || {
                // a merge refused before it starts, an untracked file in its way: HEAD back on one, no working set left
                std::fs::write(format!("{repo}/two.txt"), "mine\n").unwrap();
                assert!(start(&repo, "two").is_err());
                assert_eq!(show(&repo, &["branch", "--show-current"]), "one");
                assert_eq!(show(&repo, &["branch", "--list", BRANCH]), "");
                std::fs::remove_file(format!("{repo}/two.txt")).unwrap();
                // a file shown through a textconv still moves as its bytes
                std::fs::write(format!("{repo}/.gitattributes"), "*.up diff=upper\n").unwrap();
                show(&repo, &["config", "diff.upper.textconv", "tr a-z A-Z <"]);
                start(&repo, "two").unwrap();
                std::fs::write(format!("{repo}/x.up"), "low\n").unwrap();
                show(&repo, &["add", "x.up", ".gitattributes"]);
                let out = commit_to(&repo, "one", "feat: up").unwrap();
                assert_eq!(show(&repo, &["show", "one:x.up"]), "low");
                assert!(out.lines().last().unwrap().starts_with(MOVED), "{out}");
                // the working set commit itself is no place for changes
                std::fs::write(format!("{repo}/x.up"), "lower\n").unwrap();
                show(&repo, &["add", "x.up"]);
                assert!(amend_into(&repo, "HEAD", "").unwrap_err().contains("no branch"));
                // another worktree's working set is its own
                show(&repo, &["worktree", "add", "-q", "--detach", &format!("{repo}-wt"), "main"]);
                show(&repo, &["-C", &format!("{repo}-wt"), "switch", "-q", "two"]);
                let wt = format!("{repo}-wt");
                assert!(start(&wt, "three").unwrap_err().contains("one working set per repository"));
                let _ = std::fs::remove_dir_all(&wt);
            }
        });
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn rewords_go_past_the_merge() {
        let repo = fixture("reword");
        on_runtime({
            let repo = repo.clone();
            move || {
                start(&repo, "three").unwrap();
                let tree = show(&repo, &["rev-parse", "HEAD^{tree}"]);
                reword_into(&repo, "two", "two, said better").unwrap();
                assert_eq!(show(&repo, &["log", "--format=%s", "three"]), "three\ntwo, said better\nbase");
                // only messages changed: the files are the same, HEAD's branch on the new merge
                assert_eq!(show(&repo, &["rev-parse", "HEAD^{tree}"]), tree);
                assert_eq!(show(&repo, &["log", "-1", "--format=%s %P"]), format!("{SUBJECT} {} {}", show(&repo, &["rev-parse", "one"]), show(&repo, &["rev-parse", "three"])));
                assert!(reword_into(&repo, "HEAD", "mine").unwrap_err().contains("no branch"));
            }
        });
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn uncommit_stages_the_changes_back() {
        let repo = fixture("uncommit");
        on_runtime({
            let repo = repo.clone();
            move || {
                start(&repo, "three").unwrap();
                // two's commit, under three's: out of both, its file staged
                uncommit(&repo, "two").unwrap();
                assert_eq!(show(&repo, &["log", "--format=%s", "three"]), "three\nbase");
                assert_eq!(show(&repo, &["rev-parse", "two"]), show(&repo, &["rev-parse", "main"]));
                assert_eq!(show(&repo, &["status", "--porcelain"]), "A  two.txt");
                assert!(uncommit(&repo, "HEAD").unwrap_err().contains("no branch"));
            }
        });
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn changes_needing_another_branch_are_refused() {
        let repo = fixture("refuse");
        on_runtime({
            let repo = repo.clone();
            move || {
                start(&repo, "two").unwrap();
                // two.txt is two's: a line added to it cannot go on one
                std::fs::write(format!("{repo}/two.txt"), "2\nmore\n").unwrap();
                show(&repo, &["add", "two.txt"]);
                let e = commit_to(&repo, "one", "wrong place").unwrap_err();
                assert!(e.contains("do not apply"), "{e}");
                // nothing moved
                assert_eq!(show(&repo, &["log", "--format=%s", "one"]), "one\nbase");
                assert_eq!(show(&repo, &["status", "--porcelain"]), "M  two.txt");
            }
        });
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn outside_a_working_set_only_heads_branch_follows() {
        let repo = fixture("follow");
        on_runtime({
            let repo = repo.clone();
            move || {
                // a backup of one stays where it is, as a rebase leaves it
                show(&repo, &["branch", "backup", "one"]);
                let was = show(&repo, &["rev-parse", "backup"]);
                std::fs::write(format!("{repo}/one.txt"), "1\n1b\n").unwrap();
                show(&repo, &["add", "one.txt"]);
                amend_into(&repo, "one", "").unwrap();
                assert_eq!(show(&repo, &["rev-parse", "backup"]), was);
                assert_eq!(show(&repo, &["show", "one:one.txt"]), "1\n1b");
                // with rebase.updateRefs it follows, as that rebase moves it
                show(&repo, &["config", "rebase.updateRefs", "true"]);
                show(&repo, &["branch", "-f", "backup", "one"]);
                std::fs::write(format!("{repo}/one.txt"), "1\n1b\n1c\n").unwrap();
                show(&repo, &["add", "one.txt"]);
                amend_into(&repo, "one", "").unwrap();
                assert_eq!(show(&repo, &["rev-parse", "backup"]), show(&repo, &["rev-parse", "one"]));
            }
        });
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn a_local_main_is_no_shared_history() {
        let repo = fixture("local");
        on_runtime({
            let repo = repo.clone();
            move || {
                // no remote: main's own commits may change, as on a branch
                show(&repo, &["update-ref", "-d", "refs/remotes/origin/main"]);
                show(&repo, &["switch", "-q", "main"]);
                std::fs::write(format!("{repo}/a.txt"), "a\nb\nc\nd\n").unwrap();
                show(&repo, &["add", "a.txt"]);
                amend_into(&repo, "main", "").unwrap();
                assert_eq!(show(&repo, &["show", "main:a.txt"]), "a\nb\nc\nd");
                // with origin's main it is shared, refused
                show(&repo, &["update-ref", "refs/remotes/origin/main", "main"]);
                std::fs::write(format!("{repo}/a.txt"), "a\nb\nc\nd\ne\n").unwrap();
                show(&repo, &["add", "a.txt"]);
                assert!(amend_into(&repo, "main", "").unwrap_err().contains("shared history"));
            }
        });
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn an_unstaged_file_refused_keeps_its_staging() {
        let repo = fixture("restage");
        on_runtime({
            let repo = repo.clone();
            move || {
                // one line staged, another not; the amend into origin's main is refused
                std::fs::write(format!("{repo}/a.txt"), "a\nb\nc\nd\n").unwrap();
                show(&repo, &["add", "a.txt"]);
                std::fs::write(format!("{repo}/a.txt"), "a\nb\nc\nd\ne\n").unwrap();
                assert!(amend_files_into(&repo, "main", "a.txt").unwrap_err().contains("shared history"));
                assert_eq!(show(&repo, &["status", "--porcelain"]), "MM a.txt");
                assert_eq!(show(&repo, &["show", ":a.txt"]), "a\nb\nc\nd");
                // into one, the files' version goes in whole
                amend_files_into(&repo, "one", "a.txt").unwrap();
                assert_eq!(show(&repo, &["show", "one:a.txt"]), "a\nb\nc\nd\ne");
                assert_eq!(show(&repo, &["status", "--porcelain"]), "");
            }
        });
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn an_aborted_first_merge_leaves_the_working_set() {
        let repo = fixture("abort");
        on_runtime({
            let repo = repo.clone();
            move || {
                // two and one change a.txt's same line: the start stops on the conflict
                show(&repo, &["switch", "-q", "two"]);
                std::fs::write(format!("{repo}/a.txt"), "x\nb\nc\n").unwrap();
                show(&repo, &["commit", "-qam", "two a"]);
                show(&repo, &["switch", "-q", "one"]);
                std::fs::write(format!("{repo}/a.txt"), "y\nb\nc\n").unwrap();
                show(&repo, &["commit", "-qam", "one a"]);
                let _ = start(&repo, "two");
                assert_eq!(op_state(&repo).unwrap(), "merge");
                assert!(merging_in(&repo));
                show(&repo, &["merge", "--abort"]);
                abandon(&repo).unwrap();
                assert_eq!(show(&repo, &["branch", "--show-current"]), "one");
                assert_eq!(show(&repo, &["branch", "--list", BRANCH]), "");
                assert_eq!(show(&repo, &["status", "--porcelain"]), "");
            }
        });
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn an_old_author_date_is_kept() {
        let repo = fixture("date");
        on_runtime({
            let repo = repo.clone();
            move || {
                // a day after 1970: too few digits for git to read as seconds without "@"
                std::fs::write(format!("{repo}/one.txt"), "old\n").unwrap();
                assert!(Command::new("git").current_dir(&repo).args(["commit", "-qam", "old"]).env("GIT_AUTHOR_DATE", "@86400 +0000").status().unwrap().success());
                std::fs::write(format!("{repo}/one.txt"), "old\nnew\n").unwrap();
                show(&repo, &["add", "one.txt"]);
                amend_into(&repo, "one", "").unwrap();
                assert_eq!(show(&repo, &["log", "-1", "--format=%at %s", "one"]), "86400 old");
            }
        });
        let _ = std::fs::remove_dir_all(&repo);
    }
}
