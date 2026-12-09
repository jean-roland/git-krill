import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { launch, repo } from "./driver.mjs";

let k, gh, top;
const git = (...args) => execFileSync("git", args, { cwd: top }).toString();
before(async () => {
  const dir = repo(({ dir, git, commit, write }) => {
    write("tide.rs", "fn tide() -> u32 {\n    12\n}\n");
    git("add", ".");
    commit("Start the tide table");
    git("checkout", "-qb", "feature/moon");
    write("tide.rs", "fn tide() -> u32 {\n    // a lunar day\n    12 * 2 + 1\n}\n");
    write("moon.md", "# Moon\n\nPulls the tide.\n");
    git("add", ".");
    commit("Follow the moon");
    git("checkout", "-qb", "docs/tides", "main");
    write("README.md", "# Tides\n");
    git("add", ".");
    commit("Document the tides");
    git("checkout", "-qb", "fix/typo", "main");
    write("tide.rs", "fn tide() -> u32 {\n    12 // hours\n}\n");
    git("add", ".");
    commit("Say what the tide counts");
    git("checkout", "-q", "main");
    git("worktree", "add", "-q", join(dir, "..", "moon"), "feature/moon");
    // the remote as a fetch left it: no network, its server where nothing answers
    git("remote", "add", "origin", "https://github.invalid/krill/tides.git");
    for (const b of ["main", "feature/moon", "docs/tides", "fix/typo"]) git("update-ref", `refs/remotes/origin/${b}`, b);
    git("config", "branch.fix/typo.remote", "origin");
    git("config", "branch.fix/typo.merge", "refs/heads/fix/typo");
    const sha = (b) => git("rev-parse", b).trim();
    gh = join(dir, "..", "gh");
    mkdirSync(gh);
    const at = (day, h) => `2026-01-0${day}T${String(h).padStart(2, "0")}:00:00Z`;
    const pr = (number, branch, title, more) => ({
      number, title, body: "", author: { login: "octo" }, createdAt: at(2, 9), url: `https://github.invalid/krill/tides/pull/${number}`,
      isDraft: false, isCrossRepository: false, headRefName: branch, headRefOid: sha(branch), baseRefName: "main", statusCheckRollup: [], ...more,
    });
    const run = (name, conclusion) => ({ __typename: "CheckRun", name, workflowName: "CI", status: "COMPLETED", conclusion, detailsUrl: "https://github.invalid/krill/tides/actions/1" });
    writeFileSync(join(gh, "prs.json"), JSON.stringify([
      pr(7, "feature/moon", "Follow the moon", { body: "The tide **follows** the moon:\n\n- a lunar day\n- `12 * 2 + 1`", statusCheckRollup: [run("build", "SUCCESS"), run("test", "FAILURE")] }),
      // into another branch than main, for the target branch filter
      pr(8, "docs/tides", "Document the tides", { baseRefName: "feature/moon", isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", name: "build", workflowName: "CI", status: "IN_PROGRESS", conclusion: "" }], reviewRequests: [{ login: "krill-e2e" }] }),
      // a fork's main: not this clone's main
      pr(6, "main", "From a fork", { isCrossRepository: true, headRefOid: sha("fix/typo"), assignees: [{ login: "krill-e2e" }] }),
    ]));
    const user = (login) => ({ login });
    writeFileSync(join(gh, "issues-7-comments.json"), JSON.stringify([{ id: 1, user: user("reef"), body: "Does it hold at neap tide?", created_at: at(3, 10) }]));
    writeFileSync(join(gh, "pulls-7-reviews.json"), JSON.stringify([
      { id: 20, user: user("reef"), body: "", state: "COMMENTED", submitted_at: at(3, 11) },
      { id: 21, user: user("octo"), body: "", state: "COMMENTED", submitted_at: at(3, 12) },
      { id: 22, user: user("reef"), body: "Ship it.", state: "APPROVED", submitted_at: at(4, 9) },
      // one's own draft: no date yet
      { id: 23, user: user("tester"), body: "", state: "PENDING" },
    ]));
    const hunk = "@@ -1,3 +1,4 @@\n fn tide() -> u32 {\n-    12\n+    // a lunar day\n+    12 * 2 + 1";
    writeFileSync(join(gh, "pulls-7-comments.json"), JSON.stringify([
      { id: 30, pull_request_review_id: 20, user: user("reef"), path: "tide.rs", line: 3, original_line: 3, diff_hunk: hunk, body: "Why plus one?", created_at: at(3, 11) },
      { id: 31, in_reply_to_id: 30, pull_request_review_id: 21, user: user("octo"), path: "tide.rs", line: 3, original_line: 3, diff_hunk: hunk, body: "The moon rises later each day.", created_at: at(3, 12) },
    ]));
  });
  top = dir;
  k = await launch(dir);
});
after(() => k?.quit());

test("the open pull requests are listed, their numbers on their branches", async () => {
  await k.until(() => document.querySelectorAll('#sidebar [data-key="pulls"] .item').length === 3);
  assert.match(await k.js(() => document.querySelector('#sidebar [data-key="pulls"] .item.draft').textContent), /Document the tides#8/);
  assert.equal(await k.js(() => document.querySelector('#graph .ref[title*="feature/moon"] .pr-n')?.textContent), "#7");
  // the sidebar's branches carry it too, local and remote
  assert.equal(await k.js(() => document.querySelector('#sidebar [data-key="local"] .item[title="feature/moon"] .pr-n')?.textContent), "#7");
  await k.click('#sidebar [data-key="remote/origin"] summary');
  assert.equal(await k.until(() => document.querySelector('#sidebar [data-key="remote/origin"] .item[title="feature/moon"] .pr-n')?.textContent), "#7");
  await k.click('#sidebar [data-key="remote/origin"] summary');
  // another remote's branch of the same name, elsewhere: not the pull request's
  git("remote", "add", "backup", "https://github.invalid/krill/backup.git");
  git("update-ref", "refs/remotes/backup/feature/moon", "main");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.click('#sidebar [data-key="remote/backup"] summary');
  await k.until(() => document.querySelector('#sidebar [data-key="remote/backup"] .item[title="feature/moon"]'));
  assert.equal(await k.js(() => document.querySelector('#sidebar [data-key="remote/backup"] .item[title="feature/moon"] .pr-n')), null);
  git("remote", "remove", "backup");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.until(() => !document.querySelector('#sidebar [data-key="remote/backup"]'));
});

test("Mine lists only the pull requests the signed-in account is asked to review or assigned to, its + by the count as in the other sections", async () => {
  assert.ok(await k.js(() => document.querySelector('#sidebar [data-key="pulls"] summary .n').nextElementSibling.matches(".add.a")));
  // the filters, off, take no room at rest: the title stays whole
  assert.ok(await k.js(() => [...document.querySelectorAll('#sidebar [data-key="pulls"] summary .add.user, #sidebar [data-key="pulls"] summary .add.branch')].every((b) => !b.getClientRects().length)));
  // filtered at the click: the login came with the list
  assert.equal(await k.js(() => (document.querySelector('#sidebar [data-key="pulls"] summary .add.user').click(), document.querySelector('#sidebar [data-key="pulls"] summary .n').textContent)), "2");
  assert.equal(await k.until(() => document.querySelector('#sidebar [data-key="pulls"] summary .n').textContent === "2" && document.querySelector('#sidebar [data-key="pulls"] summary .add.user.on') && [...document.querySelectorAll('#sidebar [data-key="pulls"] .item .label')].map((l) => l.textContent).join(", ")), "Document the tides, From a fork");
  await k.js(() => document.querySelector('#sidebar [data-key="pulls"] summary .add.user').click());
  await k.until(() => document.querySelector('#sidebar [data-key="pulls"] summary .n').textContent === "3" && !document.querySelector('#sidebar [data-key="pulls"] .add.user.on'));
});

test("the target branch menu lists only the pull requests into the branch picked, Mine cutting them further", async () => {
  await k.js(() => document.querySelector('#sidebar [data-key="pulls"] summary .add.branch').click());
  assert.deepEqual(await k.until(() => !document.querySelector("#menu").hidden && [...document.querySelectorAll("#menu button")].map((b) => b.textContent)), ["Every branch (3)  ✓", "feature/moon (1)", "main (2)"]);
  await k.click("#menu button", "main (2)");
  assert.equal(await k.until(() => document.querySelector('#sidebar [data-key="pulls"] summary .n').textContent === "2" && document.querySelector('#sidebar [data-key="pulls"] summary .add.branch.on') && [...document.querySelectorAll('#sidebar [data-key="pulls"] .item .label')].map((l) => l.textContent).join(", ")), "Follow the moon, From a fork");
  // Mine as well: the counts are of what each choice would list
  await k.js(() => document.querySelector('#sidebar [data-key="pulls"] summary .add.user').click());
  assert.equal(await k.until(() => document.querySelector('#sidebar [data-key="pulls"] summary .n').textContent === "1" && document.querySelector('#sidebar [data-key="pulls"] summary .add.user').title), "Show everyone's pull requests (2)");
  await k.js(() => document.querySelector('#sidebar [data-key="pulls"] summary .add.branch').click());
  assert.deepEqual(await k.until(() => !document.querySelector("#menu").hidden && [...document.querySelectorAll("#menu button")].map((b) => b.textContent)), ["Every branch (2)", "feature/moon (1)", "main (1)  ✓"]);
  await k.click("#menu button", "Every branch");
  await k.js(() => document.querySelector('#sidebar [data-key="pulls"] summary .add.user').click());
  await k.until(() => document.querySelector('#sidebar [data-key="pulls"] summary .n').textContent === "3" && !document.querySelector('#sidebar [data-key="pulls"] summary .add.on'));
});

test("a pull request shows its checks, description, review thread and files, the page and the files in one frame", async () => {
  // the frame each first shows in
  await k.js(() => {
    const seen = (window.prSeen = {});
    let frame = 0;
    const tick = () => ((frame += 1), requestAnimationFrame(tick));
    requestAnimationFrame(tick);
    new MutationObserver(() => {
      seen.page ??= document.querySelector("#pr-page .thread") ? frame : undefined;
      seen.files ??= document.querySelector('#commit-files .file[data-path="moon.md"]') ? frame : undefined;
    }).observe(document.body, { childList: true, subtree: true });
  });
  await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
  await k.until(() => !!document.querySelector("#pr-page .thread .reply + .reply"));
  await k.until(() => document.querySelectorAll("#commit-files .file").length === 2);
  const seen = await k.js(() => window.prSeen);
  assert.equal(seen.page, seen.files, JSON.stringify(seen));
  const text = await k.js(() => document.getElementById("pr-page").textContent);
  for (const t of ["1 of 2 checks failed", "The tide follows the moon", "Does it hold at neap tide?", "Why plus one?", "The moon rises later each day.", "approved", "started a review, not submitted yet"]) assert.ok(text.includes(t), t);
  assert.ok(!text.includes("NaN"));
  // undated, it comes last in any locale
  assert.match(await k.js(() => [...document.querySelectorAll("#pr-page .card")].pop().textContent), /started a review/);
  await k.shot("pull-request");
});

test("a pull request whose commits come by a slow fetch shows its page first, its files after", async () => {
  // the remote answering after 6 s, then failing: past the page's wait for its files
  git("config", "protocol.ext.allow", "always");
  git("config", "url.ext::sh -c sleep% 6% #.insteadOf", "https://github.invalid/");
  const prs = readFileSync(join(gh, "prs.json"), "utf8");
  const far = { ...JSON.parse(prs)[0], number: 9, title: "Chart the far shore", headRefName: "far/shore", headRefOid: "0123456789abcdef0123456789abcdef01234567", statusCheckRollup: [] };
  writeFileSync(join(gh, "prs.json"), JSON.stringify([...JSON.parse(prs), far]));
  await k.click("#pr-refresh");
  const failed = () => [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("Files of #9 not found"));
  await k.click('#sidebar [data-key="pulls"] .item', "Chart the far shore");
  await k.until(() => document.querySelector("#pr-page h1")?.textContent.includes("#9"));
  assert.equal(await k.js(failed), false);
  await k.until(failed);
  git("config", "--unset", "protocol.ext.allow");
  git("config", "--remove-section", "url.ext::sh -c sleep% 6% #");
  writeFileSync(join(gh, "prs.json"), prs);
  await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
  await k.click("#pr-refresh");
  await k.until(() => document.querySelectorAll('#sidebar [data-key="pulls"] .item').length === 3);
});

test("a pull request opened again on the same commit shows its page and files at once, then asks again", async () => {
  await k.click('#sidebar [data-key="pulls"] .item', "Document the tides");
  await k.until(() => document.querySelector("#pr-page h1")?.textContent.includes("#8"));
  // gh slow from here: what shows within a second comes from the last look
  writeFileSync(join(gh, "slow"), "");
  try {
    await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
    assert.ok(await k.js(() => document.querySelector("#pr-page h1")?.textContent.includes("#7")));
    const files = await k.js(
      () =>
        new Promise((done) => {
          const end = performance.now() + 1000;
          const look = () => {
            if (document.querySelectorAll("#commit-files .file").length === 2) return done(true);
            if (performance.now() > end) return done(false);
            requestAnimationFrame(look);
          };
          look();
        }),
    );
    assert.ok(files);
  } finally {
    rmSync(join(gh, "slow"));
  }
});

test("a thread's file opens in the diff, without reverting; Esc steps back out", async () => {
  await k.click("#pr-page .thread a", "tide.rs:3");
  await k.until(() => !document.getElementById("diff").hidden && document.getElementById("diff-path").textContent.includes("tide.rs"));
  await k.until(() => !!document.querySelector("#diff-editor .hunk-bar"));
  assert.equal(await k.js(() => document.querySelector("#diff-editor .hunk-revert")), null);
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("diff").hidden && !document.getElementById("pr").hidden);
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("pr").hidden && !document.getElementById("commit-head").textContent.includes("pull request"));
});

test("a fork's pull request from a branch named like one here still checks out", async () => {
  await k.menu('#sidebar [data-key="pulls"] .item', "From a fork");
  assert.equal(await k.js(() => [...document.querySelectorAll("#menu button")].find((b) => b.textContent === "Checkout branch").classList.contains("off")), false);
  await k.keys("\uE00C");
});

test("a pull request's last commit shows in the graph", async () => {
  await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
  await k.click("#pr-graph");
  await k.until(() => document.getElementById("pr").hidden && document.querySelector("#graph .row.sel")?.textContent.includes("Follow the moon"));
});

test("a draft pull request comes from a branch's menu, its title from the last commit, its base picked from the remote's branches", async () => {
  await k.menu("#graph .ref", "fix/typo");
  await k.click("#menu button", "Create pull request");
  assert.equal(await k.js(() => document.querySelector("#dialog input").value), "Say what the tide counts");
  assert.deepEqual(await k.js(() => [...document.querySelectorAll("#dialog select option")].map((o) => o.value)), ["", "docs/tides", "feature/moon", "main"]);
  await k.type("#dialog textarea", "Hours, **not** tides.");
  // its label names the text: a click on it leaves the button beside it alone
  await k.js(() => document.querySelector("#dialog textarea").previousElementSibling.click());
  assert.ok(await k.js(() => document.querySelector("#dialog .dlg-preview").hidden));
  // the description's Markdown previewed, then written on
  await k.click("#dialog .dlg-tab", "Preview");
  assert.equal(await k.until(() => document.querySelector("#dialog .dlg-preview strong")?.textContent), "not");
  assert.ok(await k.js(() => document.querySelector("#dialog textarea").hidden));
  await k.click("#dialog .dlg-tab", "Write");
  assert.ok(await k.js(() => document.querySelector("#dialog .dlg-preview").hidden && document.activeElement === document.querySelector("#dialog textarea")));
  // the lines it adds and deletes, from where it left the base picked: none for a default branch the fetch did not name
  assert.equal(await k.js(() => document.querySelector("#dialog .dlg-lines").textContent), "");
  await k.js(() => {
    const base = document.querySelector("#dialog select");
    base.value = "main";
    base.dispatchEvent(new Event("change"));
  });
  assert.equal(await k.until(() => document.querySelector("#dialog .dlg-lines").textContent), "+1 −1");
  // the default branch as a clone or a fetch names it
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  await k.js(() => {
    const base = document.querySelector("#dialog select");
    base.value = "";
    base.dispatchEvent(new Event("change"));
  });
  assert.equal(await k.until(() => document.querySelector("#dialog .dlg-lines").textContent), "+1 −1");
  git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  await k.js(() => (document.querySelector("#dialog select").value = "docs/tides"));
  await k.click("#dialog button", "Create draft");
  await k.until(() => [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("Created pull request #9")));
  const args = JSON.parse(readFileSync(join(gh, "created"), "utf8"));
  for (const a of ["--head=fix/typo", "--title=Say what the tide counts", "--body=Hours, **not** tides.", "--base=docs/tides", "--draft"]) assert.ok(args.includes(a), a);
});

test("a fork remote's branch opens a pull request too, its owner naming the head, the same name a base", async () => {
  git("remote", "add", "mine", "https://github.invalid/reef/tides.git");
  git("update-ref", "refs/remotes/mine/main", "main");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.click('#sidebar [data-key="remote/mine"] summary');
  await k.menu('#sidebar [data-key="remote/mine"] .item[title="main"]');
  await k.click("#menu button", "Create pull request");
  assert.equal(await k.js(() => document.querySelector("#dialog .dlg-head b").textContent), "Create a pull request from mine/main");
  await k.js(() => (document.querySelector("#dialog select").value = "main"));
  // each pull request created, a line of gh/created: the one before this test's toast may be gone already
  const created = () => (existsSync(join(gh, "created")) ? readFileSync(join(gh, "created"), "utf8").trim().split("\n") : []);
  const before = created().length;
  try {
    await k.click("#dialog button.primary", "Create");
    for (let i = 0; i < 100 && created().length === before; i++) await new Promise((r) => setTimeout(r, 100));
    const args = JSON.parse(created().at(-1));
    for (const a of ["--head=reef:main", "--base=main"]) assert.ok(args.includes(a), a);
    assert.ok(!args.includes("--draft"));
  } finally {
    git("remote", "remove", "mine");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.until(() => !document.querySelector('#sidebar [data-key="remote/mine"]'));
  }
});

test("a pull request checks out from its page, its button then greyed with why", async () => {
  await k.click('#sidebar [data-key="pulls"] .item', "Document the tides");
  await k.click("#pr-checkout");
  await k.until(() => document.getElementById("branch").textContent === "docs/tides");
  await k.until(() => document.getElementById("pr-checkout").disabled && document.getElementById("pr-checkout").title === "docs/tides is checked out already");
});

test("a running check's page asks again on its own, its card redrawn unfolded as it was", async () => {
  await k.click("#pr-page details.checks summary");
  const prs = JSON.parse(readFileSync(join(gh, "prs.json"), "utf8"));
  Object.assign(prs.find((p) => p.number === 8).statusCheckRollup[0], { status: "COMPLETED", conclusion: "SUCCESS" });
  writeFileSync(join(gh, "prs.json"), JSON.stringify(prs));
  // asked every 30 s
  await new Promise((r) => setTimeout(r, 20_000));
  await k.until(() => document.querySelector("#pr-page details.checks summary.pass")?.parentElement.open);
});

test("Refresh asks the page again: a new comment shows", async () => {
  writeFileSync(join(gh, "issues-8-comments.json"), JSON.stringify([{ id: 9, user: { login: "reef" }, body: "It holds at neap tide.", created_at: "2026-01-05T10:00:00Z" }]));
  await k.click("#pr-refresh");
  await k.until(() => document.getElementById("pr-page").textContent.includes("It holds at neap tide."));
});

test("a pull request whose branch another worktree has opens that worktree, its page still open", async () => {
  // the filters are the GitHub repository's: the worktree's tab has this one too
  await k.js(() => document.querySelector('#sidebar [data-key="pulls"] summary .add.branch').click());
  await k.click("#menu button", "main (2)");
  await k.until(() => document.querySelector('#sidebar [data-key="pulls"] summary .n').textContent === "2");
  await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
  await k.until(() => !!document.querySelector("#pr-page .thread"));
  await k.menu('#sidebar [data-key="pulls"] .item', "Follow the moon");
  const lists = () => readFileSync(join(gh, "calls"), "utf8").split("\n").filter((l) => l.startsWith("pr list")).length;
  const asked = lists();
  assert.match(await k.js(() => [...document.querySelectorAll("#menu button")].find((b) => b.textContent === "Checkout branch").title), /checked out in the worktree .*moon: this opens it/);
  await k.click("#menu button", "Checkout branch");
  await k.until(() => document.getElementById("branch").textContent === "feature/moon");
  await k.until(() => !document.getElementById("pr").hidden && document.getElementById("pr-checkout").disabled && document.querySelector("#pr-page h1")?.textContent.includes("#7"));
  // checked out here, in a worktree: its icon stays
  assert.ok(await k.js(() => !!document.querySelector("#pr-checkout .ico")));
  // the worktree's list is the repository's, asked a moment ago
  await k.settle();
  assert.equal(lists(), asked);
  assert.equal(await k.js(() => document.querySelector('#sidebar [data-key="pulls"] summary .add.branch.on') && document.querySelector('#sidebar [data-key="pulls"] summary .n').textContent), "2");
  await k.js(() => document.querySelector('#sidebar [data-key="pulls"] summary .add.branch').click());
  await k.click("#menu button", "Every branch");
  await k.until(() => document.querySelector('#sidebar [data-key="pulls"] summary .n').textContent === "3");
});

test("signed out, the section says to sign in; signed in again, the next look lists the pull requests", async () => {
  writeFileSync(join(gh, "signed-out"), "");
  await k.click("#pr-refresh");
  await k.until(() => document.querySelector('#sidebar [data-key="pulls"] .item.off')?.textContent.includes("gh auth login"));
  rmSync(join(gh, "signed-out"));
  // back to the window: gh is asked again at once, not a minute later
  await k.js(() => dispatchEvent(new Event("focus")));
  await k.until(() => document.querySelectorAll('#sidebar [data-key="pulls"] .item:not(.off)').length === 3);
});

test("a stacked pull request shows its stack top first, each one's readiness, whether it merges as a stack; another of it opens here", async () => {
  const entry = (position, number, title, headRefName, mergeStateStatus, reviewDecision, state = "OPEN") => ({
    position, pullRequest: { number, title, url: `https://github.invalid/krill/tides/pull/${number}`, headRefName, state, mergeStateStatus, reviewDecision },
  });
  const nodes = [entry(1, 5, "Start the moon", "moon-base", "CLEAN", "APPROVED", "MERGED"), entry(2, 8, "Document the tides", "docs/tides", "DRAFT", null), entry(3, 7, "Follow the moon", "feature/moon", "BLOCKED", "REVIEW_REQUIRED")];
  writeFileSync(join(gh, "stack-7.json"), JSON.stringify({ data: { repository: { pullRequest: { stack: { number: 6, baseRefName: "main", entries: { nodes } } } } } }));
  try {
    await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
    await k.click("#pr-refresh");
    // each row's mark, title, where and readiness
    const rows = await k.until(() => [...document.querySelectorAll("#pr-page .stack li")].map((l) => [...l.querySelectorAll(".mark, .st-title, .dim, .pill, code")].map((e) => e.textContent).join(" | ")).join("\n"));
    assert.equal(rows, ["− | Follow the moon | #7 · feature/moon · review required | Not ready", "− | Document the tides | #8 · docs/tides | Draft", "✓ | Start the moon | #5 · moon-base | Merged", "○ | main"].join("\n"));
    assert.equal(await k.js(() => document.querySelector("#pr-page .st-head").textContent), "Stack #6");
    assert.equal(await k.js(() => document.querySelector("#pr-page .st-sum").textContent), "Unable to merge as a stack#7, #8 not ready");
    assert.ok(await k.js(() => document.querySelector("#pr-page .st-sum .mark svg")), "the summary has its icon");
    assert.equal(await k.js(() => document.querySelector("#pr-page .stack li.on .st-title").textContent), "Follow the moon");
    await k.click("#pr-page .stack a", "Document the tides");
    await k.until(() => document.getElementById("pr-title").textContent.includes("#8"));
    // a pull request in no stack: no card
    await k.until(() => document.querySelector("#pr-page .card") && !document.querySelector("#pr-page .stack"));
  } finally {
    rmSync(join(gh, "stack-7.json"));
  }
});
