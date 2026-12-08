import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { launch } from "./driver.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd });
// a repository at `path` in `top`, one commit in it
const repoAt = (top, path) => {
  mkdirSync(join(top, path), { recursive: true });
  git(join(top, path), "init", "-q", "-b", "main");
  git(join(top, path), "commit", "-q", "--allow-empty", "-m", "first");
};
const rows = (k) => k.js(() => [...document.querySelectorAll("#dialog .pick-repos .pick-repo")].filter((r) => !r.hidden).map((r) => r.textContent));

let k;
after(() => k?.quit());

test("a folder holding repositories lists them, those picked open as a tab group named after it", async () => {
  const top = mkdtempSync(join(tmpdir(), "krill-folder-"));
  for (const path of ["zephyr", "modules/hal/nordic", "zephyr/nested", ".west/hidden"]) repoAt(top, path);
  mkdirSync(join(top, "empty"));
  k = await launch(top);
  await k.until(() => document.querySelector("#dialog .pick-repos-dlg"));
  // a repository is not searched further, nor a hidden folder
  assert.deepEqual(await rows(k), ["modules/hal/nordic", "zephyr"]);
  assert.match(await k.js(() => document.querySelector("#dialog .dlg-actions .primary").textContent), /^Open 2 repositories$/);
  await k.type("#dialog .pick-repos-dlg input:not([type])", "zep");
  assert.deepEqual(await rows(k), ["zephyr"]);
  // the box over the list picks the rows shown
  await k.click("#dialog .pick-repos-dlg .dlg-row label", "All");
  assert.equal(await k.js(() => document.querySelector("#dialog .dlg-actions .primary").textContent), "Open 1 repository");
  await k.click("#dialog .dlg-actions .primary");
  await k.until(() => document.getElementById("repo-name").textContent.trim() === "nordic");
  assert.deepEqual(await k.js(() => [...document.querySelectorAll("#tablist .tab .tab-name")].map((t) => t.textContent)), ["nordic"]);
  assert.equal(await k.js(() => document.querySelector("#tablist .tab-group")?.textContent), basename(top));
});

test("a repo tool checkout lists its projects from its project list, a nested one too", async () => {
  await k.quit();
  const top = mkdtempSync(join(tmpdir(), "krill-folder-repo-"));
  mkdirSync(join(top, ".repo"));
  for (const path of ["build", "build/soong", "device/board"]) {
    repoAt(top, path);
    appendFileSync(join(top, ".repo", "project.list"), `${path}\n`);
  }
  k = await launch(top);
  await k.until(() => document.querySelector("#dialog .pick-repos-dlg"));
  assert.deepEqual(await rows(k), ["build", "build/soong", "device/board"]);
});
