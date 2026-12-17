import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
  // a .git git cannot open: listed, then refused
  mkdirSync(join(top, "broken", ".git"), { recursive: true });
  k = await launch(top);
  await k.until(() => document.querySelector("#dialog .pick-repos-dlg"));
  // a repository is not searched further, nor a hidden folder
  assert.deepEqual(await rows(k), ["broken", "modules/hal/nordic", "zephyr"]);
  assert.equal(await k.js(() => document.querySelector("#dialog .dlg-actions .primary").textContent), "Open 3 repositories");
  await k.type("#dialog .pick-repos-dlg input:not([type])", "zep");
  assert.deepEqual(await rows(k), ["zephyr"]);
  // the box over the list picks the rows shown
  await k.click("#dialog .pick-repos-dlg .dlg-row label", "All");
  assert.equal(await k.js(() => document.querySelector("#dialog .dlg-actions .primary").textContent), "Open 2 repositories");
  await k.click("#dialog .pick-repos-dlg .dlg-row label", "All");
  assert.equal(await k.js(() => document.querySelector("#dialog .dlg-actions .primary").textContent), "Open 3 repositories");
  await k.click("#dialog .dlg-actions .primary");
  await k.until(() => [...document.querySelectorAll("#toasts .toast.err")].some((t) => t.textContent.includes("Could not open 1 folder") && t.textContent.includes("broken")));
  await k.until(() => document.getElementById("repo-name").textContent.trim() === "nordic");
  assert.deepEqual(await k.js(() => [...document.querySelectorAll("#tablist .tab .tab-name")].map((t) => t.textContent)), ["nordic", "zephyr"]);
  assert.equal(await k.js(() => document.querySelector("#tablist .tab-group")?.textContent), basename(top));
});

test("a repo tool checkout lists its projects from its project list, a nested one too; past 12, none starts picked", async () => {
  await k.quit();
  const top = mkdtempSync(join(tmpdir(), "krill-folder-repo-"));
  const projects = ["build", "build/soong", ...Array.from({ length: 11 }, (_, i) => `device/board${String(i).padStart(2, "0")}`)];
  mkdirSync(join(top, ".repo"));
  for (const path of projects) repoAt(top, path);
  // a line out of the checkout, and one whose folder is gone, are none of its projects
  writeFileSync(join(top, ".repo", "project.list"), [...projects, "../outside", "gone/since"].map((p) => `${p}\n`).join(""));
  k = await launch(top);
  await k.until(() => document.querySelector("#dialog .pick-repos-dlg"));
  assert.deepEqual(await rows(k), projects);
  assert.equal(await k.js(() => document.querySelector("#dialog .dlg-actions .primary").textContent), "Open 0 repositories");
  assert.ok(await k.js(() => document.querySelector("#dialog .dlg-actions .primary").disabled));
  // one picked: a tab of its own, no group around it
  await k.click("#dialog .pick-repos .pick-repo", "build/soong");
  assert.equal(await k.js(() => document.querySelector("#dialog .dlg-actions .primary").textContent), "Open 1 repository");
  await k.click("#dialog .dlg-actions .primary");
  await k.until(() => document.getElementById("repo-name").textContent.trim() === "soong");
  assert.equal(await k.js(() => document.querySelector("#tablist .tab-group")), null);
});
