import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { demo, launch } from "./driver.mjs";

let k, origin, d;
before(async () => {
  d = demo();
  origin = join(d, "origin.git");
  k = await launch(`${d}/tidepool`);
});
after(() => k?.quit());

test("Ctrl+N clones a repository into a new tab", async () => {
  await k.keys("", "n");
  await k.until(() => !document.getElementById("dialog").hidden && document.querySelector("#dialog .clone-dlg"));
  await k.type("#dialog .dlg-row input", mkdtempSync(join(tmpdir(), "krill-e2e-clone-")));
  await k.type('#dialog input[placeholder^="git@"]', origin);
  await k.click("#dialog .dlg-actions button.primary", "Clone");
  await k.until(() => document.querySelectorAll("#tablist .tab").length === 2);
  await k.until(() => document.getElementById("repo-name").textContent.trim() === "origin");
  assert.ok(await k.js(() => document.querySelector("#graph .row")));
});

test("a clone from a path that is no repository says why, no tab opened", async () => {
  const before = await k.js(() => document.querySelectorAll("#tablist .tab").length);
  await k.keys("\uE009", "n");
  await k.until(() => !document.getElementById("dialog").hidden && document.querySelector("#dialog .clone-dlg"));
  await k.type("#dialog .dlg-row input", mkdtempSync(join(tmpdir(), "krill-e2e-clone-")));
  await k.type('#dialog input[placeholder^="git@"]', "/nowhere/at/all.git");
  await k.click("#dialog .dlg-actions button.primary", "Clone");
  await k.until(() => document.body.textContent.includes("does not exist"));
  assert.equal(await k.js(() => document.querySelectorAll("#tablist .tab").length), before);
  // the dialog stays to try again: Clone is back on
  assert.ok(await k.js(() => !document.querySelector("#dialog .dlg-actions button.primary").disabled));
});

test("with gh signed in, the clone dialog lists its repositories in host and owner folders, kept for the next dialog; the filter and Enter put one's URL", async () => {
  mkdirSync(join(d, "gh"), { recursive: true });
  const repos = [
    { full_name: "krill/tides", ssh_url: "git@github.invalid:krill/tides.git", clone_url: origin, description: "Tide tables", pushed_at: "2026-12-01T00:00:00Z" },
    { full_name: "krill/reef", ssh_url: "git@github.invalid:krill/reef.git", clone_url: "https://github.invalid/krill/reef.git", description: null, pushed_at: "2026-12-05T00:00:00Z" },
  ];
  writeFileSync(join(d, "gh", "user-repos.jsonl"), repos.map((r) => `${JSON.stringify(r)}\n`).join(""));
  // the last test's dialog closed; e2e/bin's gh answers from beside the open repository: the demo's, not the clone's
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("dialog").hidden);
  await k.click("#tablist .tab", "tidepool");
  await k.until(() => document.getElementById("repo-name").textContent.trim() === "tidepool");
  const open = async () => {
    await k.keys("\uE009", "n");
    await k.until(() => document.querySelector("#dialog .clone-dlg"));
  };
  const rows = () => k.js(() => [...document.querySelectorAll("#dialog .clone-repos > div")].map((r) => (r.classList.contains("repo") ? r.querySelector("b").textContent : r.textContent.slice(1))));
  const spinning = () => k.js(() => !document.querySelector("#dialog label .spinner").hidden);
  // gh's API answers in 2 s: the box shows empty first, the spinner turning
  writeFileSync(join(d, "gh", "slow"), "");
  await open();
  await k.until(() => !document.querySelector("#dialog .clone-repos").hidden && !document.querySelector("#dialog label .spinner").hidden);
  assert.deepEqual(await rows(), []);
  // the host open, its owners shut
  await k.until(() => document.querySelector("#dialog .clone-repos .folder") && document.querySelector("#dialog label .spinner").hidden);
  assert.deepEqual(await rows(), ["github.com2", "krill2"]);
  // the next dialog has them at once, while gh answers again
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("dialog").hidden);
  await open();
  assert.deepEqual(await rows(), ["github.com2", "krill2"]);
  assert.ok(await spinning());
  rmSync(join(d, "gh", "slow"));
  await k.click("#dialog .clone-repos .folder", "krill");
  // the last pushed first
  assert.deepEqual(await rows(), ["github.com2", "krill2", "reef", "tides"]);
  // Enter in the empty filter puts nothing: its first repository sits in a shut folder
  await k.click("#dialog .clone-search");
  await k.keys("\uE007");
  assert.equal(await k.js(() => document.querySelector('#dialog input[placeholder^="git@"]').value), "");
  await k.type("#dialog .clone-search", "TID");
  assert.deepEqual(await rows(), ["github.com1", "krill1", "tides"]);
  // gh's protocol there is https: the clone URL
  await k.keys("\uE007");
  assert.equal(await k.js(() => document.querySelector('#dialog input[placeholder^="git@"]').value), origin);
  assert.ok(await k.js(() => document.querySelector("#dialog .clone-repos .repo.on")));
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("dialog").hidden);
  // gh's protocol there is ssh: the ssh URL
  writeFileSync(join(d, "gh", "protocol"), "ssh");
  await open();
  await k.until(() => document.querySelector("#dialog label .spinner").hidden);
  await k.type("#dialog .clone-search", "reef");
  await k.click("#dialog .clone-repos .repo", "reef");
  assert.equal(await k.js(() => document.querySelector('#dialog input[placeholder^="git@"]').value), "git@github.invalid:krill/reef.git");
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("dialog").hidden);
  rmSync(join(d, "gh", "protocol"));
  // gh before 2.40 says it on stderr, in its own words
  writeFileSync(join(d, "gh", "old-status"), "");
  await open();
  await k.until(() => document.querySelector("#dialog label .spinner").hidden);
  assert.deepEqual(await rows(), ["github.com2", "krill2"]);
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("dialog").hidden);
  rmSync(join(d, "gh", "old-status"));
  // past a page: the next one asked, all of them listed
  const bulk = Array.from({ length: 150 }, (_, i) => ({ full_name: `bulk/r${i}`, ssh_url: "", clone_url: `https://github.invalid/bulk/r${i}.git`, description: null, pushed_at: "2026-11-01T00:00:00Z" }));
  writeFileSync(join(d, "gh", "user-repos.jsonl"), [...repos, ...bulk].map((r) => `${JSON.stringify(r)}\n`).join(""));
  await open();
  await k.until(() => document.querySelector("#dialog label .spinner").hidden);
  assert.deepEqual(await rows(), ["github.com152", "bulk150", "krill2"]);
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("dialog").hidden);
  // signed out: the next dialog drops the kept list
  writeFileSync(join(d, "gh", "signed-out"), "");
  await open();
  await k.until(() => localStorage.getItem("gh-repos") === "[]" && document.querySelector("#dialog .clone-repos").hidden);
  rmSync(join(d, "gh", "signed-out"));
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("dialog").hidden);
});
