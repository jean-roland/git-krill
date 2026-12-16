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
    // a change at its top, the lines under it away from the change
    const days = Array.from({ length: 11 }, (_, i) => `// day ${i + 1}\n`).join("");
    write("moon.rs", `// the moon\n${days}`);
    git("add", ".");
    commit("Start the tide table");
    git("checkout", "-qb", "feature/moon");
    write("tide.rs", "fn tide() -> u32 {\n    // a lunar day\n    12 * 2 + 1\n}\n");
    write("moon.rs", `// the moon's pull\n${days}`);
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
      // a reply after the approval: a review of its own, which keeps the approval
      { id: 24, user: user("reef"), body: "", state: "COMMENTED", submitted_at: at(4, 10) },
      // one's own draft: no date yet
      { id: 23, user: user("tester"), body: "", state: "PENDING" },
    ]));
    // a CRLF file's, as the server sends it: each line ends in a CR
    const hunk = `@@ -1,3 +1,4 @@\r\n fn tide() -> u32 {\r\n-    12\r\n+    // a lunar day${", the moon rising later each day".repeat(6)}\r\n+    12 * 2 + 1`;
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
  assert.deepEqual(await k.until(() => !document.querySelector("#menu").hidden && [...document.querySelectorAll("#menu button")].map((b) => b.textContent)), ["All branches (3)  ✓", "feature/moon (1)", "main (2)"]);
  await k.click("#menu button", "main (2)");
  assert.equal(await k.until(() => document.querySelector('#sidebar [data-key="pulls"] summary .n').textContent === "2" && document.querySelector('#sidebar [data-key="pulls"] summary .add.branch.on') && [...document.querySelectorAll('#sidebar [data-key="pulls"] .item .label')].map((l) => l.textContent).join(", ")), "Follow the moon, From a fork");
  // Mine as well: the counts are of what each choice would list
  await k.js(() => document.querySelector('#sidebar [data-key="pulls"] summary .add.user').click());
  assert.equal(await k.until(() => document.querySelector('#sidebar [data-key="pulls"] summary .n').textContent === "1" && document.querySelector('#sidebar [data-key="pulls"] summary .add.user').title), "Show everyone's pull requests (2)");
  await k.js(() => document.querySelector('#sidebar [data-key="pulls"] summary .add.branch').click());
  assert.deepEqual(await k.until(() => !document.querySelector("#menu").hidden && [...document.querySelectorAll("#menu button")].map((b) => b.textContent)), ["All branches (2)", "feature/moon (1)", "main (1)  ✓"]);
  await k.click("#menu button", "All branches");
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
      // modified by the pull request: the checked out commit adds it
      seen.files ??= document.querySelector('#commit-files .file[data-path="moon.rs"] .code-m') ? frame : undefined;
    }).observe(document.body, { childList: true, subtree: true });
  });
  await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
  await k.until(() => !!document.querySelector("#pr-page .thread .reply + .reply"));
  await k.until(() => document.querySelectorAll("#commit-files .file").length === 2);
  const seen = await k.js(() => window.prSeen);
  assert.equal(seen.page, seen.files, JSON.stringify(seen));
  const text = await k.js(() => document.getElementById("pr-page").textContent);
  for (const t of ["1 of 2 checks failed", "The tide follows the moon", "Does it hold at neap tide?", "Why plus one?", "The moon rises later each day.", "approved", "started a review but has not submitted it yet"]) assert.ok(text.includes(t), t);
  assert.ok(!text.includes("NaN"));
  // reef's approval stays over the reply after it; octo opened it: not a reviewer
  assert.equal(await k.js(() => [...document.querySelectorAll("#pr-page .reviewers li")].map((l) => l.textContent).join("\n")), "reef approved ↻");
  // the thread's excerpt, a line each: no CR breaking them again
  assert.equal(await k.js(() => document.querySelector("#pr-page pre.hunk").textContent.split("\n").length), 4);
  // its long line wraps: no sideways scrollbar over the reply under it
  assert.ok(await k.js(() => {
    const p = document.querySelector("#pr-page pre.hunk");
    return p.scrollWidth <= p.clientWidth && p.nextElementSibling.getBoundingClientRect().top >= p.getBoundingClientRect().bottom - 0.5;
  }));
  // undated, it comes last in any locale
  assert.match(await k.js(() => [...document.querySelectorAll("#pr-page .card:not(.new-comment, .merge-box)")].pop().textContent), /started a review/);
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
  const failed = () => [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("Could not find the files of #9"));
  await k.click('#sidebar [data-key="pulls"] .item', "Chart the far shore");
  await k.until(() => document.querySelector("#pr-page h1")?.textContent.includes("#9"));
  assert.equal(await k.js(failed), false);
  await k.until(failed);
  // dismissed: it would lie over the next pages' links
  await k.js(() => [...document.querySelectorAll("#toasts .toast")].find((t) => t.textContent.includes("Could not find the files of #9")).querySelector(".x").click());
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

test("a pull request's file shows its threads under their lines, the old side's in the old text side by side; a link there opens in the browser", async () => {
  const file = join(gh, "pulls-7-comments.json"), was = readFileSync(file, "utf8"), [root] = JSON.parse(was);
  // a thread on the line the pull request removes, a link in it
  writeFileSync(file, JSON.stringify([...JSON.parse(was), { ...root, id: 32, line: 2, original_line: 2, side: "LEFT", body: "Was it ever [twelve](https://github.invalid/twelve)?" }]));
  try {
    await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
    await k.until(() => document.querySelectorAll("#pr-page .thread").length === 2);
    await k.click("#pr-page .thread a", "tide.rs:2");
    // each zone's text and the line it follows, in one editor's order
    const read = (side) =>
      k.js((side) => {
        const ed = document.querySelector(`#diff-editor .${side}-in-monaco-diff-editor`), lines = [...(ed?.querySelectorAll(".view-line") ?? [])];
        return [...(ed?.querySelectorAll(".pr-zone") ?? [])].map((z) => {
          const top = z.getBoundingClientRect().top, above = lines.filter((l) => l.getBoundingClientRect().bottom <= top + 1).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).pop();
          return [above?.textContent.replace(/\s+/g, " ").trim(), z.textContent.includes("Why plus one?") ? "new" : "old"];
        });
      }, side);
    // once Monaco's diff lands: zones placed before it move then
    const zones = async (side, want) => {
      for (const end = Date.now() + 5000; ; await new Promise((r) => setTimeout(r, 100))) {
        const got = await read(side);
        if (JSON.stringify(got) === JSON.stringify(want) || Date.now() > end) return assert.deepEqual(got, want);
      }
    };
    // one text: the removed line's thread after the change's new lines
    await zones("modified", [["12 * 2 + 1", "new"], ["12 * 2 + 1", "old"]]);
    await k.click('[data-mode="split"]');
    await zones("original", [["12", "old"]]);
    await zones("modified", [["12 * 2 + 1", "new"]]);
    // its text selects as a page's does
    const [x, y, w] = await k.js(() => {
      const r = [...document.querySelectorAll("#diff-editor .pr-zone .md p")].find((p) => p.textContent.startsWith("Was it")).getBoundingClientRect();
      return [Math.round(r.left + 1), Math.round(r.top + r.height / 2), Math.round(r.width)];
    });
    const drag = [{ type: "pointerMove", x, y }, { type: "pointerDown", button: 0 }, { type: "pointerMove", x: x + w - 2, y, duration: 100 }, { type: "pointerUp", button: 0 }];
    await k.cmd("POST", "actions", { actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: drag }] });
    await k.cmd("DELETE", "actions");
    assert.match(await k.js(() => getSelection().toString()), /Was it ever twelve/);
    await k.click("#diff-editor .pr-zone a", "twelve");
    const opened = join(k.home, "run", "opened");
    for (let i = 0; i < 50 && !existsSync(opened); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(readFileSync(opened, "utf8").trim(), "https://github.invalid/twelve");
    await k.click('[data-mode="hunk"]');
    await k.keys("\uE00C");
    await k.until(() => document.getElementById("diff").hidden);
    await k.keys("\uE00C");
    await k.until(() => document.getElementById("pr").hidden);
  } finally {
    writeFileSync(file, was);
  }
});

test("suggestions show as changed lines, commit on their own or as a batch on the server, crediting their authors, and resolve their threads", async () => {
  const file = join(gh, "pulls-7-comments.json"), was = readFileSync(file, "utf8"), [root] = JSON.parse(was);
  const hunk2 = root.diff_hunk.split("\r\n").slice(0, 4).join("\r\n");
  const reef = { login: "reef", id: 101 }, octo = { login: "octo", id: 102 };
  // one on line 3, one on lines 1-2 of the same file, by two authors; the server's head the shown one
  writeFileSync(file, JSON.stringify([
    ...JSON.parse(was),
    { ...root, id: 50, user: reef, body: "One more:\r\n```suggestion\r\n    12 * 2 + 2\r\n```", created_at: "2026-01-05T10:00:00Z" },
    { ...root, id: 51, user: octo, line: 2, original_line: 2, start_line: 1, diff_hunk: hunk2, body: "```suggestion\nfn tide_hours() -> u32 {\n    // a day of the moon\n```", created_at: "2026-01-05T11:00:00Z" },
  ]));
  const acts = (id) => k.js((id) => [...document.querySelectorAll(`#pr-page .sugg-acts a[data-arg="${id}"]`)].map((a) => a.textContent).join(" · "), id);
  const act = (id, text) => k.js((id, text) => [...document.querySelectorAll(`#pr-page .sugg-acts a[data-arg="${id}"]`)].find((a) => a.textContent === text).click(), id, text);
  try {
    await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
    await k.until(() => document.querySelectorAll("#pr-page pre.suggestion").length === 2);
    // the lines replaced, then the suggested ones
    assert.equal(await k.js(() => [...document.querySelectorAll("#pr-page pre.suggestion")[0].children].map((l) => `${l.className} ${l.textContent}`).join("|")), "del     12 * 2 + 1|add     12 * 2 + 2");
    assert.equal(await acts(50), "Commit suggestion · Add to batch");
    await act(50, "Add to batch");
    await k.until(() => document.querySelector('#pr-page .sugg-acts a[data-arg="51"]')?.parentElement.textContent === "Add to batch");
    assert.equal(await acts(50), "Commit 1 suggestion · Remove from batch");
    await act(51, "Add to batch");
    await k.until(() => document.querySelector('#pr-page .sugg-acts a[data-arg="51"]')?.textContent === "Commit 2 suggestions");
    await act(51, "Commit 2 suggestions");
    // GitHub's message offered, any other written: a repository's rules may ask for one of a form; offered again next time
    await k.until(() => document.querySelector("#dialog input")?.value === "Apply suggestions from code review");
    await k.js(() => (document.querySelector("#dialog input").value = ""));
    await k.type("#dialog input", "fix(tide): apply review suggestions");
    await k.click("#dialog button.primary", "Commit");
    for (let i = 0; i < 100 && !existsSync(join(gh, "commits.json")); i++) await new Promise((r) => setTimeout(r, 100));
    const [input] = JSON.parse(readFileSync(join(gh, "commits.json"), "utf8"));
    const head = git("rev-parse", "feature/moon").trim(), lines = git("show", "feature/moon:tide.rs").split("\n");
    lines.splice(0, 3, "fn tide_hours() -> u32 {", "    // a day of the moon", "    12 * 2 + 2");
    assert.deepEqual([input.branch, input.expectedHeadOid, input.message.headline], [{ repositoryNameWithOwner: "krill/tides", branchName: "feature/moon" }, head, "fix(tide): apply review suggestions"]);
    assert.equal(input.message.body, "Co-authored-by: reef <101+reef@users.noreply.github.invalid>\nCo-authored-by: octo <102+octo@users.noreply.github.invalid>");
    assert.deepEqual(input.fileChanges.additions.map((f) => [f.path, Buffer.from(f.contents, "base64").toString()]), [["tide.rs", lines.join("\n")]]);
    // its remote fetched for the graph to show the commit: asked, though its server does not answer here
    await k.until(() => [...document.querySelectorAll("#toasts .toast.err")].some((t) => t.textContent.startsWith("Fetch remote failed")));
    await k.js(() => [...document.querySelectorAll("#toasts .toast.err")].find((t) => t.textContent.startsWith("Fetch remote failed")).querySelector(".x").click());
    // their thread resolved; the batch emptied
    await k.until(() => document.querySelectorAll("#pr-page .thread.resolved").length === 2);
    assert.deepEqual(JSON.parse(readFileSync(join(gh, "resolved.json"), "utf8")).sort(), ["T50", "T51"]);
    assert.equal(await acts(50), "Commit suggestion · Add to batch");
    await act(50, "Commit suggestion");
    await k.until(() => document.querySelector("#dialog input")?.value === "fix(tide): apply review suggestions");
    await k.keys("\uE00C");
  } finally {
    await k.js(() => localStorage.removeItem("suggestion-message:github.invalid/krill/tides"));
    writeFileSync(file, was);
    rmSync(join(gh, "commits.json"), { force: true });
    rmSync(join(gh, "resolved.json"), { force: true });
    await k.keys("\uE00C");
  }
});

test("a code thread is resolved from its line in the diff and unresolved on the page, folded while resolved", async () => {
  try {
    await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
    await k.click("#pr-page .thread a", "tide.rs:3");
    await k.click("#diff-editor .pr-zone .act", "Resolve");
    await k.until(() => document.querySelector("#diff-editor .pr-zone .act")?.textContent === "Unresolve");
    assert.ok(readFileSync(join(gh, "calls"), "utf8").includes("-f id=T30\n"));
    assert.equal(await k.js(() => document.querySelector("#diff-editor .pr-zone details")?.open), false);
    await k.keys("\uE00C");
    await k.until(() => document.getElementById("diff").hidden);
    assert.equal(await k.js(() => document.querySelector("#pr-page .thread.resolved details")?.open), false);
    await k.click("#pr-page .thread .act", "Unresolve");
    await k.until(() => document.querySelector("#pr-page .thread .act")?.textContent === "Resolve" && !document.querySelector("#pr-page .thread.resolved"));
    await k.keys("\uE00C");
    await k.until(() => document.getElementById("pr").hidden);
  } finally {
    rmSync(join(gh, "resolved.json"), { force: true });
  }
});

test("a comment goes to the pull request from the box at its page's end, to a line from the + in its file's gutter, written under it; one's own are edited in place", async () => {
  const files = ["issues-7-comments.json", "pulls-7-comments.json", "prs.json"].map((f) => join(gh, f)), was = files.map((f) => readFileSync(f, "utf8")), prsWas = was[2];
  const sent = () => readFileSync(join(gh, "calls"), "utf8").split("\n").filter((l) => / -X (POST|PATCH) /.test(l));
  try {
    await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
    await k.until(() => !!document.querySelector("#pr-page .thread"));
    // the bar's Comment goes to the box at the page's end; gh failing, the text stays there to send again
    const newBox = "#pr-page .new-comment textarea";
    await k.click("#pr-comment");
    await k.until((box) => document.activeElement === document.querySelector(box), newBox);
    // the scroll there ends in sight
    await k.until((box) => {
      const r = document.querySelector(box).getBoundingClientRect(), still = window.boxTop === r.top;
      window.boxTop = r.top;
      return still && r.bottom <= innerHeight;
    }, newBox);
    await k.type(newBox, "Neap tides too?");
    writeFileSync(join(gh, "signed-out"), "");
    await k.click("#pr-page .new-comment button.primary", "Comment");
    await k.until(() => [...document.querySelectorAll("#toasts .toast.err")].some((t) => t.textContent.includes("Could not send the comment")));
    rmSync(join(gh, "signed-out"));
    // out of the way of the page's links under it
    await k.js(() => [...document.querySelectorAll("#toasts .toast")].find((t) => t.textContent.includes("Could not send the comment")).querySelector(".x").click());
    assert.equal(await k.js((box) => document.querySelector(box).value, newBox), "Neap tides too?");
    await k.click("#pr-page .new-comment button.primary", "Comment");
    await k.until((box) => document.getElementById("pr-page").textContent.includes("Neap tides too?") && document.querySelector(box)?.value === "", newBox);
    assert.equal(sent().at(-1), "api --hostname github.invalid -X POST repos/krill/tides/issues/7/comments -f body=Neap tides too?");
    // edited on the page, in place of its text
    await k.settle();
    const editBox = "#pr-page .card:not(.new-comment) .composer textarea";
    await k.click("#pr-page .edit");
    await k.until((box) => document.querySelector(box)?.value === "Neap tides too?", editBox);
    await k.type(editBox, "Spring tides too?");
    await k.click("#pr-page .composer button", "Save");
    await k.until((box) => document.getElementById("pr-page").textContent.includes("Spring tides too?") && !document.querySelector(box), editBox);
    assert.match(sent().at(-1), /^api --hostname github\.invalid -X PATCH repos\/krill\/tides\/issues\/comments\/\d+ -f body=Spring tides too\?$/);
    // one's own pull request: its description edited in place too
    const long = `Follow **it**.\n${"\nA line of the description.".repeat(30)}`;
    writeFileSync(join(gh, "prs.json"), JSON.stringify(JSON.parse(prsWas).map((p) => (p.number === 7 ? { ...p, author: { login: "krill-e2e" }, body: long } : p))));
    await k.click("#pr-refresh");
    await k.click('#pr-page [data-edit="pulls/7"]');
    await k.until((box, long) => document.querySelector(box)?.value === long, editBox, long);
    // as tall as its text; its Preview as the server shows it
    await k.until((box) => { const t = document.querySelector(box); return t.scrollHeight <= t.clientHeight + 1 && t.clientHeight > 300; }, editBox);
    await k.click("#pr-page .card:not(.new-comment) .composer button", "Preview");
    assert.equal(await k.until(() => document.querySelector("#pr-page .composer .dlg-preview:not([hidden]) strong")?.textContent), "it");
    await k.click("#pr-page .card:not(.new-comment) .composer button", "Write");
    await k.type(editBox, "Follow the moon's pull.");
    await k.click("#pr-page .composer button", "Save");
    await k.until(() => document.getElementById("pr-page").textContent.includes("Follow the moon's pull."));
    assert.equal(sent().at(-1), "api --hostname github.invalid -X PATCH repos/krill/tides/pulls/7 -f body=Follow the moon's pull.");

    // the page asked again: its links are the new page's once it is idle
    await k.settle();
    await k.click("#pr-page .thread a", "tide.rs:3");
    await k.until(() => !document.getElementById("diff").hidden && document.getElementById("diff-path").textContent.includes("tide.rs"));
    // the glyph margin's middle, at a line of one side
    const gutterAt = (side, text) =>
      k.until(
        (side, text) => {
          const ed = document.querySelector(`#diff-editor .${side}-in-monaco-diff-editor`), glyph = ed?.querySelector(".glyph-margin");
          const line = [...(ed?.querySelectorAll(".view-line") ?? [])].find((l) => l.textContent.replace(/\s+/g, " ").trim() === text);
          if (!glyph || !line) return null;
          const g = glyph.getBoundingClientRect(), r = line.getBoundingClientRect();
          return [Math.round(g.left + g.width / 2), Math.round(r.top + r.height / 2)];
        },
        side,
        text,
      );
    // the + shows on the hovered line, a press on it opens the comment
    const press = async ([x, y]) => {
      const act = (steps) => k.cmd("POST", "actions", { actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: steps }] });
      await act([{ type: "pointerMove", x, y }]);
      await k.until(() => document.querySelector("#diff-editor .line-act.comment")?.getBoundingClientRect().width > 0);
      await act([{ type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }]);
      await k.cmd("DELETE", "actions");
    };
    // the sidebar folds as the diff shows: its lines move until then
    await k.settle();
    await press(await gutterAt("modified", "12 * 2 + 1"));
    // written under the line, focused; the text kept through a switch of view and a send that failed
    const box = "#diff-editor .modified-in-monaco-diff-editor .pr-zone .composer textarea";
    await k.until((box) => document.activeElement === document.querySelector(box), box);
    // Suggest puts the line in a suggestion block, for its new text
    await k.click("#diff-editor .pr-zone .composer button", "Suggest");
    await k.until((box) => document.querySelector(box)?.value === "```suggestion\n    12 * 2 + 1\n```\n", box);
    assert.equal(await k.js((box) => document.querySelector(box).selectionStart, box), "```suggestion\n    12 * 2 + 1".length);
    await k.js((box) => (document.querySelector(box).value = ""), box);
    await k.type(box, "Twenty-five hours?");
    await k.click('[data-mode="inline"]');
    await k.until((box) => document.querySelector(box)?.value === "Twenty-five hours?", box);
    writeFileSync(join(gh, "signed-out"), "");
    await k.click("#diff-editor .pr-zone .composer button", "Comment");
    await k.until(() => [...document.querySelectorAll("#toasts .toast.err")].some((t) => t.textContent.includes("Could not send the comment")));
    rmSync(join(gh, "signed-out"));
    assert.equal(await k.js((box) => document.querySelector(box)?.value, box), "Twenty-five hours?");
    await k.click("#diff-editor .pr-zone .composer button", "Comment");
    // a box just opened takes the focus once Monaco shows its zone: typed into then
    const typeIn = async (box, text) => {
      await k.until((box) => document.activeElement === document.querySelector(box), box);
      await k.type(box, text);
    };
    const zoneWith = (text) => k.until((text) => [...document.querySelectorAll("#diff-editor .pr-zone")].some((z) => z.textContent.includes(text)) && !document.querySelector("#diff-editor .composer"), text);
    await zoneWith("Twenty-five hours?");
    const head = git("rev-parse", "feature/moon").trim();
    assert.equal(sent().at(-1), `api --hostname github.invalid -X POST repos/krill/tides/pulls/7/comments -f body=Twenty-five hours? -f commit_id=${head} -f path=tide.rs -F line=3 -f side=RIGHT`);
    // the signed-in account's comments have Edit, others' none; edited in the diff's thread, in place
    assert.equal(await k.js(() => [...document.querySelectorAll("#pr-page .who")].filter((w) => w.querySelector("[data-edit]")).map((w) => w.querySelector("b").textContent).join()), "krill-e2e,krill-e2e,krill-e2e");
    await k.click("#diff-editor .pr-zone .edit");
    await k.until(() => document.querySelector("#diff-editor .pr-zone .composer textarea")?.value === "Twenty-five hours?");
    await typeIn("#diff-editor .pr-zone .composer textarea", "Twenty-four hours fifty?");
    await k.click("#diff-editor .pr-zone .composer button", "Save");
    await zoneWith("Twenty-four hours fifty?");
    assert.match(sent().at(-1), /^api --hostname github\.invalid -X PATCH repos\/krill\/tides\/pulls\/comments\/\d+ -f body=Twenty-four hours fifty\?$/);
    // the old text's lines side by side
    await k.click('[data-mode="split"]');
    await k.settle();
    await press(await gutterAt("original", "12"));
    const oldBox = "#diff-editor .original-in-monaco-diff-editor .pr-zone .composer textarea";
    await typeIn(oldBox, "Twelve before?");
    // the old side's lines: GitHub applies no suggestion there
    assert.ok(!(await k.js(() => [...document.querySelectorAll("#diff-editor .original-in-monaco-diff-editor .composer button")].some((b) => b.textContent === "Suggest"))));
    await k.click("#diff-editor .pr-zone .composer button", "Comment");
    await k.until(() => [...document.querySelectorAll("#diff-editor .original-in-monaco-diff-editor .pr-zone")].some((z) => z.textContent.includes("Twelve before?")));
    assert.match(sent().at(-1), / -f path=tide\.rs -F line=2 -f side=LEFT$/);
    // a line away from the changes, in the whole text: the comment goes on its file, quoting the line, and shows above its first line
    await k.click('[data-mode="inline"]');
    await k.click('#commit-files .file[data-path="moon.rs"]');
    await k.until(() => document.getElementById("diff-path").textContent.includes("moon.rs"));
    await k.settle();
    await press(await gutterAt("modified", "// day 9"));
    await typeIn(box, "Day nine?");
    await k.click("#diff-editor .pr-zone .composer button", "Comment");
    await zoneWith("Day nine?");
    const posted = JSON.parse(readFileSync(join(gh, "pulls-7-comments.json"), "utf8")).at(-1);
    assert.deepEqual([posted.path, posted.subject_type, posted.line, posted.body], ["moon.rs", "file", undefined, "Line 10:\n```\n// day 9\n```\n\nDay nine?"]);
    assert.equal(await k.js(() => {
      const z = [...document.querySelectorAll("#diff-editor .pr-zone")].find((x) => x.textContent.includes("Day nine?")).getBoundingClientRect();
      const first = [...document.querySelectorAll("#diff-editor .modified-in-monaco-diff-editor .view-line")].find((l) => l.textContent.replace(/\s+/g, " ").includes("the moon's pull")).getBoundingClientRect();
      return z.bottom <= first.top + 1;
    }), true);
    await k.click('[data-mode="hunk"]');
    await k.keys("\uE00C");
    await k.until(() => document.getElementById("diff").hidden);
    await k.keys("\uE00C");
    await k.until(() => document.getElementById("pr").hidden);
  } finally {
    files.forEach((f, i) => writeFileSync(f, was[i]));
  }
});

test("a pull request goes ready and back to draft, gets and loses reviewers from a picker, and stacks on the ones its branch is built on, from its page", async () => {
  const prs = join(gh, "prs.json"), was = readFileSync(prs, "utf8");
  const acts = () => readFileSync(join(gh, "calls"), "utf8").split("\n").filter((l) => / -X (POST|DELETE) |^pr ready /.test(l));
  const git = (...args) => execFileSync("git", args, { cwd: top }).toString();
  try {
    await k.click('#sidebar [data-key="pulls"] .item', "Document the tides");
    await k.until(() => document.querySelector("#pr-page .state")?.textContent === "Draft");
    await k.click("#pr-page .act", "Ready for review");
    await k.until(() => document.querySelector("#pr-page .state")?.textContent === "Open");
    await k.click("#pr-page .act", "Convert to draft");
    await k.until(() => document.querySelector("#pr-page .state")?.textContent === "Draft");
    assert.deepEqual(acts().slice(-2), ["pr ready 8 -R github.invalid/krill/tides", "pr ready 8 --undo -R github.invalid/krill/tides"]);

    // the reviewer asked loses the request; another is asked from the menu, the author and the ones asked left out of it
    const reviewers = () => k.js(() => [...document.querySelectorAll("#pr-page .reviewers li")].map((l) => l.textContent).join("\n"));
    assert.equal(await reviewers(), "krill-e2e review requested ×");
    await k.click("#pr-page .reviewers .act", "×");
    await k.until(() => !document.querySelector("#pr-page .reviewers li"));
    // GitHub suggests tester: first in the picker
    writeFileSync(join(gh, "suggested-8.json"), JSON.stringify(["tester"]));
    const picker = () => k.until(() => !document.getElementById("menu").hidden && document.querySelector("#menu .menu-title")?.textContent === "Ask for a review" && [...document.querySelectorAll("#menu .menu-list button")].map((b) => b.textContent).join());
    await k.click("#pr-page .reviewers .act", "Add");
    assert.equal(await picker(), "tester,Copilot,reef");
    // typed into, the names narrow down; Enter asks the first left
    await k.until(() => document.activeElement === document.querySelector("#menu .menu-filter"));
    await k.type("#menu .menu-filter", "re");
    // under its organization's name, filtered and without lists too
    await k.until(() => [...document.querySelectorAll("#menu .menu-list > *")].map((e) => e.textContent).join() === "krill,reef");
    assert.equal(await k.until(() => [...document.querySelectorAll("#menu .menu-list button")].map((b) => b.textContent).join() === "reef" && "reef"), "reef");
    await k.keys("\uE007");
    await k.until(() => document.querySelector("#pr-page .reviewers li")?.textContent === "reef review requested ×");
    assert.deepEqual(acts().slice(-2), ["api --hostname github.invalid -X DELETE repos/krill/tides/pulls/8/requested_reviewers -f reviewers[]=krill-e2e", "api --hostname github.invalid -X POST repos/krill/tides/pulls/8/requested_reviewers -f reviewers[]=reef"]);
    // the picker stays for the next one, through the page's refresh, its field emptied
    await k.until(() => [...document.querySelectorAll("#menu .menu-list button")].map((b) => b.textContent).join() === "tester,Copilot");
    assert.ok(await k.js(() => document.activeElement === document.querySelector("#menu .menu-filter") && !document.activeElement.value));
    await k.click("#menu .menu-list button", "tester");
    await k.until(() => document.querySelectorAll("#pr-page .reviewers li").length === 2);
    // the reviewers on the card saved as a list of the repository's owner
    await k.click("#menu .menu-foot button", "Save the 2 reviewers as a list…");
    await k.type("#menu input.ask:not(.menu-filter)", "tide crew");
    await k.keys("\uE007");
    assert.deepEqual(JSON.parse(await k.until(() => localStorage.getItem("reviewer-lists"))), [{ host: "github.invalid", owner: "krill", name: "tide crew", logins: ["reef", "tester"] }]);
    await k.until(() => [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("Reviewer list krill/tide crew saved")));
    // the repository's users read once, however many pickers open
    const reads = () => readFileSync(join(gh, "calls"), "utf8").split("\n").filter((l) => l.includes("assignableUsers")).length, read = reads();
    await k.click("#pr-page .reviewers .act", "×");
    await k.until(() => document.querySelectorAll("#pr-page .reviewers li").length === 1);
    await k.click("#pr-page .reviewers .act", "×");
    await k.until(() => !document.querySelector("#pr-page .reviewers li"));
    // the list comes first; picked, all its own are asked at once
    await k.click("#pr-page .reviewers .act", "Add");
    assert.equal(await picker(), "krill/tide crew,tester,Copilot,reef");
    await k.click("#menu .menu-list button", "krill/tide crew");
    await k.until(() => document.querySelectorAll("#pr-page .reviewers li").length === 2);
    await k.keys("\uE00C");
    assert.equal(acts().at(-1), "api --hostname github.invalid -X POST repos/krill/tides/pulls/8/requested_reviewers -f reviewers[]=reef -f reviewers[]=tester");
    assert.equal(reads(), read);

    // its branch made from main, not on #7's: nothing to stack it on
    assert.equal(await k.js(() => document.querySelector("#pr-page .stack-on")), null);
    // a commit built on #7's, a pull request of it into main: offered to stack on #7, its base then #7's branch
    const phase = git("-c", "user.name=e2e", "-c", "user.email=e2e@krill.invalid", "commit-tree", "feature/moon^{tree}", "-p", "feature/moon", "-m", "Mark the phases").trim();
    writeFileSync(prs, JSON.stringify([...JSON.parse(readFileSync(prs, "utf8")), { ...JSON.parse(was)[0], number: 10, title: "Mark the phases", headRefName: "feature/phase", headRefOid: phase, baseRefName: "main", statusCheckRollup: [] }]));
    await k.click("#pr-refresh");
    await k.click('#sidebar [data-key="pulls"] .item', "Mark the phases");
    await k.click("#pr-page .stack-on .act", "Stack it on #7");
    await k.until(() => !document.getElementById("dialog").hidden && document.querySelector("#dialog").textContent.includes("#10 will then merge into feature/moon"));
    await k.click("#dialog button.primary", "Stack");
    await k.until(() => document.querySelector("#pr-page .st-head")?.textContent.startsWith("Stack #1"));
    assert.equal(acts().at(-1), "api --hostname github.invalid -X POST repos/krill/tides/stacks -F pull_requests[]=7 -F pull_requests[]=10 -H X-GitHub-Api-Version: 2026-03-10");
    assert.ok(readFileSync(join(gh, "calls"), "utf8").includes("api --hostname github.invalid -X PATCH repos/krill/tides/pulls/10 -f base=feature/moon\n"));
    assert.equal(await k.js(() => document.querySelector("#pr-page .stack-on")), null);
    await k.click("#pr-page .st-head .act", "Unstack all");
    await k.click("#dialog button.primary", "Unstack");
    await k.until(() => !document.querySelector("#pr-page .stack") && document.querySelector("#pr-page .stack-on"));
    await k.keys("\uE00C");
    await k.until(() => document.getElementById("pr").hidden);
  } finally {
    writeFileSync(prs, was);
    await k.js(() => localStorage.removeItem("reviewer-lists"));
    for (const f of ["stacks.json", "stack-7.json", "stack-8.json", "stack-10.json", "suggested-8.json"]) rmSync(join(gh, f), { force: true });
    // the list asked again: #10 gone, #8 a draft again, for the next tests
    await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
    await k.click("#pr-refresh");
    await k.until(() => document.querySelectorAll('#sidebar [data-key="pulls"] .item').length === 3);
    await k.keys("\uE00C");
    await k.until(() => document.getElementById("pr").hidden);
  }
});

test("the reviewer picker greys who reviewed already, saying why; a list skips them, and serves its organization's repositories only; the card asks a reviewer again", async () => {
  const prs = join(gh, "prs.json"), was = readFileSync(prs, "utf8");
  const asks = () => readFileSync(join(gh, "calls"), "utf8").split("\n").filter((l) => l.includes(" -X POST ") && l.includes("/requested_reviewers"));
  writeFileSync(join(gh, "pulls-8-reviews.json"), JSON.stringify([{ id: 81, user: { login: "reef" }, body: "", state: "APPROVED", submitted_at: "2026-01-05T10:00:00Z" }]));
  try {
    // its logins the repository lacks left out, another organization's list not shown
    const crew = { host: "github.invalid", owner: "krill", name: "crew", logins: ["reef", "nobody", "tester", "Copilot"] }, other = { host: "github.invalid", owner: "reef-co", name: "crew", logins: ["tester"] };
    await k.js((lists) => localStorage.setItem("reviewer-lists", lists), JSON.stringify([crew, other]));
    await k.click('#sidebar [data-key="pulls"] .item', "Document the tides");
    await k.until(() => [...document.querySelectorAll("#pr-page .reviewers li")].some((l) => l.textContent === "reef approved ↻"));
    await k.click("#pr-page .reviewers .act", "Add");
    const rows = () => k.js(() => [...document.querySelectorAll("#menu .menu-list button")].map((b) => (b.classList.contains("off") ? `${b.textContent} (${b.title})` : b.textContent)).join("\n"));
    await k.until(() => !document.getElementById("menu").hidden && document.querySelector("#menu .menu-list button"));
    assert.equal(await rows(), "krill/crew\nCopilot\nreef (Already reviewed: approved)\ntester");
    // lists apart from people, a list's members as its tooltip; a member's name finds the lists too
    assert.equal(await k.js(() => [...document.querySelectorAll("#menu .menu-group")].map((g) => g.textContent).join()), "Lists,krill");
    assert.equal(await k.js(() => document.querySelector("#menu .menu-list button").title), "reef, tester, Copilot");
    await k.type("#menu .menu-filter", "tester");
    await k.until(() => [...document.querySelectorAll("#menu .menu-list > *")].map((e) => e.textContent).join() === "Lists,krill/crew,krill,tester");
    // Enter asks the one named, not the list found by their name; a second Enter at once, the row under them neither
    const press = [{ type: "keyDown", value: "\uE007" }, { type: "keyUp", value: "\uE007" }];
    await k.cmd("POST", "actions", { actions: [{ type: "key", id: "keyboard", actions: [...press, ...press] }] });
    await k.until(() => document.querySelectorAll("#pr-page .reviewers li").length === 3);
    assert.equal(asks().at(-1), "api --hostname github.invalid -X POST repos/krill/tides/pulls/8/requested_reviewers -f reviewers[]=tester");
    assert.ok(!readFileSync(join(gh, "calls"), "utf8").includes("copilot-code-review"));
    // the list then asks Copilot alone, through its own endpoint, then on the card; reef, who reviewed, is skipped
    await k.click("#menu .menu-list button", "krill/crew");
    await k.until(() => [...document.querySelectorAll("#pr-page .reviewers li")].map((l) => l.textContent).join("\n") === "krill-e2e review requested ×\ntester review requested ×\nCopilot review requested\nreef approved ↻");
    assert.equal(asks().at(-1), "api --hostname github.invalid -X POST repos/krill/tides/pulls/8/requested_reviewers -f reviewers[]=tester");
    assert.ok(readFileSync(join(gh, "calls"), "utf8").includes("api --hostname github.invalid -X POST repos/krill/tides/pulls/8/copilot-code-review\n"));
    // everyone on it asked or reviewed: the list stays, greyed
    const greyed = "krill/crew (Everyone on this list has already been asked or has reviewed)\nreef (Already reviewed: approved)";
    await k.until((greyed) => [...document.querySelectorAll("#menu .menu-list button")].map((b) => (b.classList.contains("off") ? `${b.textContent} (${b.title})` : b.textContent)).join("\n") === greyed, greyed);
    // saved under the name of a list, it updates that one in its place
    await k.click("#menu .menu-foot button", "Save the 3 reviewers as a list…");
    await k.type("#menu input.ask:not(.menu-filter)", "crew");
    await k.keys("\uE007");
    // only the names a list can ask: krill-e2e, asked but no user of the repository, is left out
    assert.deepEqual(JSON.parse(await k.until(() => localStorage.getItem("reviewer-lists").includes('"Copilot","reef"') && localStorage.getItem("reviewer-lists"))), [{ ...crew, logins: ["tester", "Copilot", "reef"] }, other]);
    // asked again from its row, as on GitHub: reef shows as asked
    await k.click('#pr-page .reviewers .act[data-act="rerequest"]');
    await k.until(() => [...document.querySelectorAll("#pr-page .reviewers li")].some((l) => l.textContent === "reef review requested ×"));
    assert.equal(asks().at(-1), "api --hostname github.invalid -X POST repos/krill/tides/pulls/8/requested_reviewers -f reviewers[]=reef");
    // Copilot asked already, as the card reads it: a new picker no longer offers it
    await k.click("#pr-page .reviewers .act", "Add");
    await k.until(() => !document.getElementById("menu").hidden && document.querySelector("#menu .menu-title")?.textContent === "Ask for a review");
    assert.ok(!(await k.js(() => [...document.querySelectorAll("#menu .menu-list button")].some((b) => b.textContent === "Copilot"))));
    await k.keys("\uE00C");
  } finally {
    writeFileSync(prs, was);
    rmSync(join(gh, "pulls-8-reviews.json"), { force: true });
    rmSync(join(gh, "bots-8.json"), { force: true });
    await k.js(() => localStorage.removeItem("reviewer-lists"));
    await k.click("#pr-refresh");
    await k.until(() => document.querySelectorAll("#pr-page .reviewers li").length === 1);
    await k.keys("\uE00C");
    await k.until(() => document.getElementById("pr").hidden);
  }
});

test("an approval stands until withdrawn from its row, every one of them dismissed; Approve in the comment box then approves, its text as the approval's comment; a draft and one's own have none", async () => {
  const prs = join(gh, "prs.json"), prsWas = readFileSync(prs, "utf8"), was = readFileSync(join(gh, "pulls-7-reviews.json"), "utf8");
  const approve = () => k.js(() => { const b = document.querySelector("#pr-page .new-comment button.approve"); return b && !b.hidden ? b.textContent : ""; });
  const row = (text) => k.until((text) => [...document.querySelectorAll("#pr-page .reviewers li")].some((l) => l.textContent === text), text);
  try {
    await k.click('#sidebar [data-key="pulls"] .item', "Document the tides");
    await k.until(() => document.querySelector("#pr-page .new-comment textarea"));
    assert.equal(await approve(), "");
    // one's own: GitHub refuses its author's approval
    writeFileSync(prs, JSON.stringify(JSON.parse(prsWas).map((p) => (p.number === 7 ? { ...p, author: { login: "krill-e2e" } } : p))));
    await k.click("#pr-refresh");
    await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
    await k.until(() => document.querySelector("#pr-page p")?.textContent.includes("krill-e2e wants to merge"));
    assert.equal(await approve(), "");
    // another's, approved twice already, a reply after: the approval stands, no Approve
    writeFileSync(prs, prsWas);
    const mine = (id, state) => ({ id, user: { login: "krill-e2e" }, body: "", state, submitted_at: `2026-01-0${id - 66}T10:00:00Z` });
    writeFileSync(join(gh, "pulls-7-reviews.json"), JSON.stringify([...JSON.parse(was), mine(70, "APPROVED"), mine(71, "APPROVED"), mine(72, "COMMENTED")]));
    await k.click("#pr-refresh");
    await row("krill-e2e approved ×");
    assert.equal(await approve(), "");
    // withdrawn: each approval dismissed, Approve back
    await k.click('#pr-page .reviewers .act[data-act="withdraw"]');
    await row("krill-e2e dismissed ↻");
    assert.equal(await approve(), "Approve");
    const calls = readFileSync(join(gh, "calls"), "utf8");
    for (const id of [70, 71]) assert.ok(calls.includes(`api --hostname github.invalid -X PUT repos/krill/tides/pulls/7/reviews/${id}/dismissals -f message=Approval withdrawn -f event=DISMISS\n`), `review ${id} dismissed`);
    // with text: the text and the approval as one review
    await k.type("#pr-page .new-comment textarea", "LGTM");
    assert.equal(await approve(), "Comment and approve");
    await k.click("#pr-page .new-comment button.approve");
    await row("krill-e2e approved ×");
    assert.equal(await approve(), "");
    assert.equal(await k.js(() => document.querySelector("#pr-page .new-comment textarea").value), "");
    assert.ok(readFileSync(join(gh, "calls"), "utf8").includes("pr review 7 --approve --body LGTM -R github.invalid/krill/tides\n"));
  } finally {
    writeFileSync(prs, prsWas);
    writeFileSync(join(gh, "pulls-7-reviews.json"), was);
    await k.click("#pr-refresh");
    await k.until(() => ![...document.querySelectorAll("#pr-page .reviewers li")].some((l) => l.textContent.startsWith("krill-e2e")));
    await k.keys("\uE00C");
  }
});

// the fake gh's calls, one a line; the file's last newline ends no call
const ghCalls = () => readFileSync(join(gh, "calls"), "utf8").split("\n").filter(Boolean);

/** Wait until the page holds `css` in one drawing that stays 600 ms: the page's load and a refresh each draw it again, which a click meanwhile misses. */
async function settledPage(css) {
  const drawing = () => k.js((css) => {
    const page = document.querySelector("#pr-page .pr-in");
    return page?.querySelector(css) ? (page.dataset.drawing ??= String(Math.random())) : "";
  }, css);
  for (let i = 0; i < 40; i++) {
    const first = await drawing();
    await new Promise((r) => setTimeout(r, 600));
    if (first && first === (await drawing())) return;
  }
  assert.fail(`the page never settled with ${css}`);
}

/** Wait until `count` gh calls starting with `verb` came after call `from`, then pull request 7's page asked for its reviews: the action and its refresh are through. */
async function waitActed(from, verb, count) {
  const through = () => {
    const after = ghCalls().slice(from), acts = after.filter((l) => l.startsWith(verb)).length, last = after.findLastIndex((l) => l.startsWith(verb));
    return acts >= count && after.slice(last + 1).some((l) => l.includes("pulls/7/reviews"));
  };
  for (let i = 0; i < 100 && !through(); i++) await new Promise((r) => setTimeout(r, 100));
}

test("Re-run failed jobs on the checks card runs each finished workflow run's failed jobs again, once a run; a run still going and a check from another service are left out", async () => {
  const prs = join(gh, "prs.json"), was = readFileSync(prs, "utf8");
  const job = (name, conclusion, run, id, status = "COMPLETED") => ({ __typename: "CheckRun", name, workflowName: "CI", status, conclusion, detailsUrl: `https://github.invalid/krill/tides/actions/runs/${run}/job/${id}` });
  const checks = [job("build", "FAILURE", 123, 1), job("test", "TIMED_OUT", 123, 2), job("lint", "FAILURE", 789, 3), job("docs", "SUCCESS", 999, 4), job("e2e", "FAILURE", 555, 5), job("e2e mac", "", 555, 6, "IN_PROGRESS"), { __typename: "StatusContext", context: "ci/elsewhere", state: "FAILURE", targetUrl: "https://ci.invalid/1" }];
  try {
    await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
    writeFileSync(prs, JSON.stringify(JSON.parse(was).map((p) => (p.number === 7 ? { ...p, statusCheckRollup: checks } : p))));
    await k.click("#pr-refresh");
    await settledPage('details.checks .act[data-act="rerun"]');
    const before = ghCalls().length;
    await k.click("#pr-page details.checks summary .act", "Re-run failed jobs");
    // in the card's header, it leaves the card open
    assert.ok(await k.js(() => document.querySelector("#pr-page details.checks").open));
    await waitActed(before, "run rerun", 2);
    assert.deepEqual(ghCalls().slice(before).filter((l) => l.startsWith("run rerun")), ["run rerun 123 --failed -R github.invalid/krill/tides", "run rerun 789 --failed -R github.invalid/krill/tides"]);
  } finally {
    writeFileSync(prs, was);
    await k.click("#pr-refresh");
    await k.until(() => !document.querySelector('#pr-page details.checks .act[data-act="rerun"]'));
    await k.keys("");
  }
});

test("the checks card says how long a finished check took and when a running one started; Cancel workflow cancels the running run, once", async () => {
  const prs = join(gh, "prs.json"), was = readFileSync(prs, "utf8"), url = (run, id) => `https://github.invalid/krill/tides/actions/runs/${run}/job/${id}`, none = "0001-01-01T00:00:00Z";
  const checks = [
    { __typename: "CheckRun", name: "build", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: url(321, 1), startedAt: "2026-01-01T10:00:00Z", completedAt: "2026-01-01T10:05:00Z" },
    { __typename: "CheckRun", name: "test", workflowName: "CI", status: "IN_PROGRESS", conclusion: "", detailsUrl: url(555, 2), startedAt: new Date(Date.now() - 12 * 60_000).toISOString(), completedAt: none },
    { __typename: "CheckRun", name: "lint", workflowName: "CI", status: "QUEUED", conclusion: "", detailsUrl: url(555, 3), startedAt: none, completedAt: none },
    // gh gives a status its creation time as its start, and no end
    { __typename: "StatusContext", context: "ci/elsewhere", state: "SUCCESS", targetUrl: "https://ci.invalid/1", startedAt: "2026-01-01T09:00:00Z" },
  ];
  try {
    await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
    writeFileSync(prs, JSON.stringify(JSON.parse(was).map((p) => (p.number === 7 ? { ...p, statusCheckRollup: checks } : p))));
    await k.click("#pr-refresh");
    await settledPage('details.checks .act[data-act="cancel-runs"]');
    assert.deepEqual(await k.js(() => [...document.querySelectorAll("#pr-page details.checks li .dim")].map((d) => d.textContent)), ["success in 5 min", "in progress, started 12 min ago", "pending", "success"]);
    const before = ghCalls().length;
    await k.click("#pr-page details.checks summary .act", "Cancel workflow");
    await waitActed(before, "run cancel", 1);
    assert.deepEqual(ghCalls().slice(before).filter((l) => l.startsWith("run cancel")), ["run cancel 555 -R github.invalid/krill/tides"]);
  } finally {
    writeFileSync(prs, was);
    await k.click("#pr-refresh");
    await k.until(() => !document.querySelector('#pr-page details.checks .act[data-act="cancel-runs"]'));
    await k.keys("");
  }
});

test("Settings make a reviewer list for an organization of gh's account, its members added from a picker kept open, one taken off, the list deleted", async () => {
  const names = () => k.js(() => [...document.querySelectorAll("#menu .menu-list button")].map((b) => b.textContent).join());
  const chips = () => k.js(() => [...document.querySelectorAll("#settings-box .rl-chip")].map((c) => c.textContent).join());
  writeFileSync(join(gh, "orgs.json"), JSON.stringify(["tidal", "reef-co"]));
  try {
    await k.click("#settings-btn");
    await k.click("#settings-box button", "New list");
    // a dialog: the account's organizations, not the account itself; a name; reviewers from the organization's members and Copilot
    await k.until(() => document.querySelector("#dialog select"));
    assert.equal(await k.js(() => [...document.querySelectorAll("#dialog option")].map((o) => o.textContent).join()), "tidal,reef-co");
    const pickOrg = (name) =>
      k.js((name) => {
        const org = document.querySelector("#dialog select");
        org.value = [...org.options].find((o) => o.textContent === name).value;
        org.dispatchEvent(new Event("change"));
      }, name);
    const addReef = async () => {
      await k.click("#dialog button", "Add reviewer");
      await k.until(() => document.querySelector("#menu .menu-title")?.textContent === "Add to tidal/crew");
      await k.click("#menu .menu-list button", "reef");
      await k.keys("\uE00C");
      await k.until(() => document.querySelector("#dialog .rl-chip")?.textContent === "reef");
    };
    await k.type("#dialog input", "crew");
    await addReef();
    // another organization: the first one's members go
    await pickOrg("reef-co");
    await k.until(() => !document.querySelector("#dialog .rl-chip"));
    await pickOrg("tidal");
    await k.click("#dialog button", "Add reviewer");
    await k.until(() => document.querySelector("#menu .menu-title")?.textContent === "Add to tidal/crew");
    assert.equal(await names(), "octo,reef,tester,Copilot");
    assert.equal(await k.js(() => [...document.querySelectorAll("#menu .menu-group")].map((g) => g.textContent).join()), "tidal");
    await k.keys("\uE00C");
    await addReef();
    await k.click("#dialog button.primary", "Create");
    await k.until(() => [...document.querySelectorAll("#settings-box .rl-head b")].some((b) => b.textContent === "tidal/crew"));
    // in Settings, the list's own Add reviewer: the members kept show at once, gh's new answer then redraws them
    writeFileSync(join(gh, "members-tidal.json"), JSON.stringify(["octo", "reef", "tester", "wave"]));
    await k.click("#settings-box .rl button", "Add reviewer");
    const shows = (want) => k.until((want) => document.querySelector("#menu .menu-title")?.textContent === "Add to tidal/crew" && [...document.querySelectorAll("#menu .menu-list button")].map((b) => b.textContent).join() === want, want);
    await shows("octo,tester,wave,Copilot");
    // a name picked shows its ✓ a moment, then leaves; the picker stays
    await k.js(() => {
      window.picked = [];
      new MutationObserver((changes) => changes.forEach((c) => c.target.classList?.contains("picked") && window.picked.push(c.target.textContent))).observe(document.getElementById("menu"), { attributes: true, subtree: true, attributeFilter: ["class"] });
    });
    await k.click("#menu .menu-list button", "tester");
    await k.until(() => window.picked.join() === "tester");
    await shows("octo,wave,Copilot");
    assert.equal(await chips(), "reef,tester");
    await k.click('#settings-box .rl-chip button[title="Remove reef from the list"]');
    await k.until(() => [...document.querySelectorAll("#settings-box .rl-chip")].length === 1);
    assert.equal(await chips(), "tester");
    assert.deepEqual(JSON.parse(await k.js(() => localStorage.getItem("reviewer-lists"))), [{ host: "github.com", owner: "tidal", name: "crew", logins: ["tester"] }]);
    await k.click("#settings-box .rl-head button", "Delete");
    await k.click("#dialog button.primary", "Delete");
    await k.until(() => !document.querySelector("#settings-box .rl"));
    assert.equal(await k.js(() => localStorage.getItem("reviewer-lists")), "[]");
  } finally {
    rmSync(join(gh, "orgs.json"), { force: true });
    rmSync(join(gh, "members-tidal.json"), { force: true });
    await k.js(() => localStorage.removeItem("reviewer-lists"));
    // a menu, then a dialog, closed if left open
    await k.keys("\uE00C");
    await k.keys("\uE00C");
    await k.keys("\uE009", "w");
    await k.until(() => document.getElementById("settings").hidden);
  }
});

test("a pull request merges from its page, the way picked kept, its branch deleted if asked; another closes; a draft does not merge", async () => {
  const prs = join(gh, "prs.json"), was = readFileSync(prs, "utf8");
  const sent = () => readFileSync(join(gh, "calls"), "utf8").split("\n").filter((l) => / -X (PUT|PATCH|DELETE) /.test(l));
  const items = () => k.js(() => document.querySelectorAll('#sidebar [data-key="pulls"] .item').length);
  writeFileSync(join(gh, "pulls-7.json"), JSON.stringify({ mergeable_state: "dirty" }));
  try {
    await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
    assert.equal(await k.until(() => document.querySelector("#pr-page .merge-box .who")?.textContent), "This branch has conflicts with the base branch");
    // GitHub refuses it: Merge greyed, saying why; mergeable again, it merges
    assert.equal(await k.js(() => document.querySelector("#pr-page .merge-btns .button.off")?.title), "This branch has conflicts with the base branch");
    writeFileSync(join(gh, "pulls-7.json"), JSON.stringify({ mergeable_state: "clean" }));
    await k.click("#pr-refresh");
    await k.until(() => document.querySelector("#pr-page .merge-box .who")?.textContent === "Ready to merge");
    await k.click("#pr-page .merge-box .act", "Merge…");
    await k.until(() => document.querySelector("#dialog .dlg-head b")?.textContent === "Merge #7 into main");
    // no merge here yet: plain Merge is Enter's
    assert.equal(await k.js(() => document.querySelector("#dialog button.primary").textContent), "Merge");
    // the repository's methods only, merge commits first as GitHub has them
    assert.equal(await k.js(() => [...document.querySelectorAll("#dialog select option")].map((o) => o.textContent).join()), "Create a merge commit,Squash and merge");
    await k.js(() => (document.querySelector("#dialog select").value = "squash"));
    await k.click("#dialog .dlg-actions button", "Merge and delete branch");
    await k.until(() => document.getElementById("pr").hidden && [...document.querySelectorAll("#toasts .toast")].some((t) => t.textContent.includes("Merged #7")));
    // #8 goes into #7's branch: moved to main before the branch goes, as GitHub's own button does
    assert.deepEqual(sent().slice(-3), [
      "api --hostname github.invalid -X PUT repos/krill/tides/pulls/7/merge -f merge_method=squash",
      "api --hostname github.invalid -X PATCH repos/krill/tides/pulls/8 -f base=main",
      "api --hostname github.invalid -X DELETE repos/krill/tides/git/refs/heads/feature/moon",
    ]);
    // its remote fetched for the graph to show the merge: asked, though its server does not answer here
    await k.until(() => [...document.querySelectorAll("#toasts .toast.err")].some((t) => t.textContent.startsWith("Fetch remote failed")));
    await k.js(() => [...document.querySelectorAll("#toasts .toast.err")].find((t) => t.textContent.startsWith("Fetch remote failed")).querySelector(".x").click());
    await k.until(() => document.querySelectorAll('#sidebar [data-key="pulls"] .item').length === 2);
    assert.equal(await k.js(() => localStorage.getItem("merge-drop:github.invalid/krill/tides")), "1");

    // a draft: no Merge, Close only
    await k.click('#sidebar [data-key="pulls"] .item', "Document the tides");
    await k.until(() => document.querySelector("#pr-page .merge-box"));
    assert.equal(await k.js(() => [...document.querySelectorAll("#pr-page .merge-box .act")].map((a) => a.textContent).join()), "Close pull request");
    await k.click("#pr-page .merge-box .act", "Close pull request");
    await k.click("#dialog button.primary", "Close");
    await k.until(() => document.getElementById("pr").hidden);
    assert.equal(sent().at(-1), "api --hostname github.invalid -X PATCH repos/krill/tides/pulls/8 -f state=closed");
    await k.until(() => document.querySelectorAll('#sidebar [data-key="pulls"] .item').length === 1);

    // a fork's: the way picked last comes first, its branch is not this repository's to delete
    await k.click('#sidebar [data-key="pulls"] .item', "From a fork");
    await k.click("#pr-page .merge-box .act", "Merge…");
    await k.until(() => document.querySelector("#dialog select")?.value === "squash");
    assert.equal(await k.js(() => [...document.querySelectorAll("#dialog .dlg-actions button")].map((b) => b.textContent).join()), "Cancel,Merge");
    await k.keys("\uE00C");
    await k.keys("\uE00C");
    await k.until(() => document.getElementById("pr").hidden);
    assert.equal(await items(), 1);
  } finally {
    writeFileSync(prs, was);
    rmSync(join(gh, "pulls-7.json"), { force: true });
    // the list asked again from the one left, for the next tests
    await k.click('#sidebar [data-key="pulls"] .item', "From a fork");
    await k.click("#pr-refresh");
    await k.until(() => document.querySelectorAll('#sidebar [data-key="pulls"] .item').length === 3);
    await k.keys("\uE00C");
    await k.until(() => document.getElementById("pr").hidden);
  }
});

test("a stacked pull request merges with the ones under it through GitHub's asynchronous merge, waited for; a base branch changes from the page", async () => {
  const prs = join(gh, "prs.json"), was = readFileSync(prs, "utf8");
  const sent = () => readFileSync(join(gh, "calls"), "utf8").split("\n").filter((l) => / -X (PUT|GET|PATCH|DELETE) /.test(l));
  try {
    // #7's base changed to another of the remote's branches, its own and its base left out of the picker
    await k.click('#sidebar [data-key="pulls"] .item', "Follow the moon");
    await k.click("#pr-page .act", "Edit");
    assert.equal(await k.until(() => !document.getElementById("menu").hidden && [...document.querySelectorAll("#menu .menu-list button")].map((b) => b.textContent).join()), "docs/tides,fix/typo");
    await k.click("#menu .menu-list button", "fix/typo");
    await k.until(() => document.querySelector("#pr-page .pr-in > h1 + p code")?.textContent === "fix/typo");
    assert.equal(sent().at(-1), "api --hostname github.invalid -X PATCH repos/krill/tides/pulls/7 -f base=fix/typo");
    writeFileSync(prs, was);

    // #8 on #7 in a stack, ready: merging it merges #7 too
    writeFileSync(prs, JSON.stringify(JSON.parse(was).map((p) => (p.number === 8 ? { ...p, isDraft: false } : p))));
    const entry = (position, number, title, headRefName) => ({ position, pullRequest: { number, title, url: `https://github.invalid/krill/tides/pull/${number}`, headRefName, state: "OPEN", mergeStateStatus: "CLEAN", reviewDecision: null } });
    const stack = { data: { repository: { pullRequest: { stack: { number: 3, baseRefName: "main", entries: { nodes: [entry(1, 7, "Follow the moon", "feature/moon"), entry(2, 8, "Document the tides", "docs/tides")] } } } } } };
    for (const n of [7, 8]) writeFileSync(join(gh, `stack-${n}.json`), JSON.stringify(stack));
    writeFileSync(join(gh, "stacks.json"), JSON.stringify([{ number: 3, pull_requests: [{ number: 7 }, { number: 8 }] }]));
    await k.click("#pr-refresh");
    await k.click('#sidebar [data-key="pulls"] .item', "Document the tides");
    await k.until(() => document.querySelector("#pr-page .st-head .act")?.textContent === "Merge stack…");
    // the last merge here deleted its branch
    await k.js(() => localStorage.setItem("merge-drop:github.invalid/krill/tides", "1"));
    await k.click("#pr-page .merge-box .act", "Merge…");
    await k.until(() => document.querySelector("#dialog .dlg-head b")?.textContent === "Merge #7, #8 into main");
    assert.equal(await k.js(() => document.querySelector("#dialog .dlg-note").textContent), "This merges the whole stack up to #8");
    // Enter's button deletes them again
    assert.equal(await k.js(() => document.querySelector("#dialog button.primary").textContent), "Merge and delete branches");
    await k.click("#dialog .dlg-actions button", "Merge and delete branches");
    await k.until(() => document.getElementById("pr").hidden && [...document.querySelectorAll("#toasts .toast")].some((t) => t.textContent.includes("Merged #7, #8")));
    assert.deepEqual(sent().slice(-4), [
      // the way picked in this repository last: squash, from the test before
      "api --hostname github.invalid -X PUT repos/krill/tides/pulls/8/merge-async -f merge_method=squash -H X-GitHub-Api-Version: 2026-03-10",
      "api --hostname github.invalid -X GET repos/krill/tides/pulls/8/merge-async/u1 -H X-GitHub-Api-Version: 2026-03-10",
      "api --hostname github.invalid -X DELETE repos/krill/tides/git/refs/heads/docs/tides",
      "api --hostname github.invalid -X DELETE repos/krill/tides/git/refs/heads/feature/moon",
    ]);
    await k.until(() => document.querySelectorAll('#sidebar [data-key="pulls"] .item').length === 1);
  } finally {
    writeFileSync(prs, was);
    for (const f of ["stacks.json", "stack-7.json", "stack-8.json", "merge-async.json"]) rmSync(join(gh, f), { force: true });
    await k.click('#sidebar [data-key="pulls"] .item', "From a fork");
    await k.click("#pr-refresh");
    await k.until(() => document.querySelectorAll('#sidebar [data-key="pulls"] .item').length === 3);
    await k.keys("\uE00C");
    await k.until(() => document.getElementById("pr").hidden);
  }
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
  assert.equal(await k.until(() => document.querySelector("#dialog .dlg-lines").textContent), "+1 –1");
  // the default branch as a clone or a fetch names it
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  await k.js(() => {
    const base = document.querySelector("#dialog select");
    base.value = "";
    base.dispatchEvent(new Event("change"));
  });
  assert.equal(await k.until(() => document.querySelector("#dialog .dlg-lines").textContent), "+1 –1");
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
  await k.until(() => document.getElementById("pr-checkout").disabled && document.getElementById("pr-checkout").title === "docs/tides is already checked out");
});

test("a running check's page asks again on its own, a failed check beside it too, its card redrawn unfolded as it was", async () => {
  const path = join(gh, "prs.json"), prs = JSON.parse(readFileSync(path, "utf8")), pr = prs.find((p) => p.number === 8), build = pr.statusCheckRollup[0];
  pr.statusCheckRollup.push({ __typename: "CheckRun", name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE" });
  writeFileSync(path, JSON.stringify(prs));
  // the refresh's page drawn in place of the marked one: drawn later, it would fold the card again
  await k.js(() => (document.querySelector("#pr-page .pr-in").dataset.old = "1"));
  await k.click("#pr-refresh");
  // a failed check unfolds the card
  await k.until(() => document.querySelector("#pr-page .pr-in:not([data-old]) details.checks summary.fail")?.parentElement.open);
  pr.statusCheckRollup = [{ ...build, status: "COMPLETED", conclusion: "SUCCESS" }];
  writeFileSync(path, JSON.stringify(prs));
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
  assert.match(await k.js(() => [...document.querySelectorAll("#menu button")].find((b) => b.textContent === "Checkout branch").title), /^Open the worktree .*moon, where feature\/moon is checked out$/);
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
  await k.click("#menu button", "All branches");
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
    assert.equal(rows, ["– | Follow the moon | #7 · feature/moon · review required | Not ready", "– | Document the tides | #8 · docs/tides | Draft", "✓ | Start the moon | #5 · moon-base | Merged", "○ | main"].join("\n"));
    assert.equal(await k.js(() => document.querySelector("#pr-page .st-head").textContent), "Stack #6 Merge stack… Unstack all");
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
