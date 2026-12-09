import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { demo, launch } from "./driver.mjs";

let k;
before(async () => (k = await launch(`${demo()}/conflict/tidepool`)));
after(() => k?.quit());

test("a merge stopped on conflicts opens its file in the merge tool", async () => {
  await k.click("#unstaged .file");
  await k.until(() => !document.getElementById("merge").hidden && document.getElementById("m-count").textContent);
  assert.match(await k.js(() => document.getElementById("m-count").textContent), /\d/);
  await k.shot("merge");
});

test("the merge tool's fold button keeps the sidebar open beside it; Ctrl+B folds it again", async () => {
  await k.until(() => document.querySelector("main.rail"));
  await k.click("#merge .fold-sidebar");
  await k.until(() => !document.querySelector("main.rail"));
  await k.keys("\uE009", "b");
  await k.until(() => document.querySelector("main.rail"));
});

test("the conflict resolved by a pick and saved, the merge commits", async () => {
  // all of the incoming side
  await k.click("#m-all-b");
  await k.click("#m-save");
  await k.until(() => document.getElementById("merge").hidden && !document.querySelector("#unstaged .file"));
  // a merge commits through its own button
  // clicked twice: the second click, while the merge commits, continues nothing more
  await k.until(() => document.getElementById("op-continue").textContent === "Commit and merge");
  await k.js(() => [1, 2].forEach(() => document.getElementById("op-continue").click()));
  await k.until(() => document.getElementById("opstate").hidden && document.querySelector("#graph .row.row-head")?.textContent.includes("Merge"));
  await k.settle();
  assert.equal(await k.js(() => [...document.querySelectorAll(".toast.err b")].some((b) => b.textContent.startsWith("Continue failed"))), false);
});
