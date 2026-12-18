import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { demo, launch } from "./driver.mjs";

let k;
const repository = `${demo()}/tidepool`;
before(async () => (k = await launch(repository)));
after(() => k?.quit());

function pdfFixture(label) {
  const content = `BT /F1 24 Tf 72 720 Td (${label}) Tj ET\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(`${pdf}\0`, "binary");
}

test("a Markdown diff shows its preview, then with Alt+P its text again where it was", async () => {
  await k.click("#graph .row", "docs: --json in the README");
  await k.click("#commit-files .file", "README.md");
  await k.until(() => !document.getElementById("svg-view").hidden);
  await k.click('[data-svg="image"]');
  const h = await k.until(() => [...document.querySelectorAll("#diff-binary iframe")].pop()?.contentDocument?.querySelector("h1, h2")?.textContent);
  assert.match(h, /tidepool/i);
  await k.shot("markdown-preview");
  // a click in a page: it takes the keys and says so, the other page then, until a click outside them
  const clickIn = async (i) => {
    const page = await k.until((i) => document.querySelectorAll("#diff-binary iframe")[i], i);
    await k.cmd("POST", "actions", { actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: [{ type: "pointerMove", origin: page, x: 0, y: 0 }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }] }] });
    await k.cmd("DELETE", "actions");
  };
  // the sides lit, left then right
  const lit = (want) => k.until((want) => JSON.stringify([...document.querySelectorAll("#diff-binary .img-side")].map((s) => s.classList.contains("keys-in"))) === want, want);
  await clickIn(1);
  await lit("[false,true]");
  await clickIn(0);
  await lit("[true,false]");
  await k.click("#diff-path");
  await k.until(() => !document.querySelector(".img-side.keys-in"));
  await k.keys("\uE00A", "p");
  // Monaco draws the rows a moment after the editor shows
  await k.until(() => !document.getElementById("diff-editor").hidden && document.querySelector("#diff-editor").textContent.includes("--json"));
  // macOS's Option+P and Option+Z type π and Ω: the key's place still counts
  const option = (key, code) => k.js((key, code) => document.dispatchEvent(new KeyboardEvent("keydown", { key, code, altKey: true, bubbles: true })), key, code);
  await option("Ω", "KeyZ");
  await k.until(() => document.getElementById("wrap").classList.contains("on"));
  await option("Ω", "KeyZ");
  await k.until(() => !document.getElementById("wrap").classList.contains("on"));
  await option("π", "KeyP");
  await k.until(() => document.querySelector('[data-svg="image"]').classList.contains("on"));
  await k.click('[data-svg="text"]');
  await k.until(() => !document.getElementById("diff-editor").hidden && document.querySelector("#diff-editor").textContent.includes("--json"));
});

test("Ctrl+= and Ctrl+wheel zoom a diff's text a step each, Reset back to its size", async () => {
  // the Markdown diff still open, its text shown
  const size = () => document.querySelector("#diff-editor .view-lines").style.fontSize;
  await k.keys("\uE009", "=");
  // the level on the button while off 100%, no bubble
  await k.until(() => document.getElementById("zoom").title === "Text zoom 110%");
  assert.ok(await k.js(() => document.getElementById("zoom-pop").hidden));
  assert.equal(await k.js(size), "14.3px");
  assert.equal(await k.js(() => document.getElementById("zoom-n").textContent), "110%");
  await k.js(() => document.querySelector("#diff-editor .view-lines").dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -100, bubbles: true, cancelable: true })));
  await k.until(() => document.getElementById("zoom").title === "Text zoom 125%");
  // Reset closes the bubble it is in
  await k.click("#zoom");
  await k.click("#zoom-reset");
  await k.until(() => document.getElementById("zoom").title === "Text zoom 100%" && document.getElementById("zoom-pop").hidden);
  assert.equal(await k.js(size), "13px");
  assert.equal(await k.js(() => document.getElementById("zoom-n").textContent), "");
  // the window itself never zooms, and the button goes with the diff
  assert.equal(await k.js(() => devicePixelRatio), 1);
  await k.keys("\uE00C");
  await k.until(() => !document.getElementById("zoom").offsetParent);
});

test("YAML's indent shows a guide line per level, coloured as bracket pair guides, in its text and in a Markdown page's code blocks", async () => {
  // a stray 1-space comment does not make each space a level
  const yaml = "jobs:\n  test:\n    steps:\n      - run: cargo test\n # tide note\n";
  writeFileSync(join(repository, "deploy.yml"), yaml);
  writeFileSync(join(repository, "deploy.md"), `# Deploy\n\n\`\`\`yaml\n${yaml}\`\`\`\n`);
  // on screen: the guides of a hidden editor do not count
  const firstGuides = () => [...document.querySelectorAll(".view-lines .indent-guide0")].filter((b) => b.offsetParent).length;
  try {
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.click("#graph .row", "// WIP");
    await k.click('#unstaged .file[data-path="deploy.yml"]');
    // a guide per level of two spaces: the deepest line has three
    await k.until(() => [...document.querySelectorAll(".view-lines .indent-guide2")].some((b) => b.offsetParent));
    assert.equal(await k.js(firstGuides), 3);
    // the cursor's block at full strength, as the bracket pair around the cursor: steps' guide over its two lines
    await k.click(".view-lines .view-line", "steps:");
    await k.until(() => [0, 1, 2].map((n) => [...document.querySelectorAll(`.view-lines .indent-guide-on${n}`)].filter((g) => g.offsetParent).length).join() === "0,2,0");
    await k.click('#unstaged .file[data-path="deploy.md"]');
    await k.until(() => !document.getElementById("svg-view").hidden);
    await k.click('[data-svg="image"]');
    const code = await k.until(() => {
      const c = [...document.querySelectorAll("#diff-binary iframe")].pop()?.contentDocument?.querySelector("pre code");
      return c?.querySelector(".indent-guide2") && [c.textContent.trimEnd(), c.querySelectorAll(".indent-guide0").length];
    });
    // the text as written, the guides over its spaces
    assert.deepEqual(code, [yaml.trimEnd(), 3]);
  } finally {
    rmSync(join(repository, "deploy.yml"));
    rmSync(join(repository, "deploy.md"));
    await k.keys("\uE00C");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  }
});

test("a PDF shows in the window's own viewer, alone in the File view, beside its old version in the Diff view", async () => {
  const path = join(repository, "docs", "preview.pdf");
  writeFileSync(path, pdfFixture("Initial PDF"));
  execFileSync("git", ["add", "--", "docs/preview.pdf"], { cwd: repository });
  writeFileSync(path, pdfFixture("Updated PDF"));
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.click("#graph .row", "// WIP");
  await k.click('#unstaged .file[data-path="docs/preview.pdf"]');
  const shown = () => [...document.querySelectorAll("#diff-binary .img-side")].filter((s) => s.offsetParent).map((s) => s.textContent.split(" · ")[0]);
  // the File view loads its version alone
  await k.until(() => document.querySelectorAll("#diff-binary iframe").length === 1);
  assert.deepEqual(await k.js(shown), ["Working tree"]);
  // no text to zoom
  assert.ok(await k.js(() => document.getElementById("zoom").classList.contains("off")));
  // the version on screen is not loaded again by a view switch
  await k.js(() => (document.querySelector("#diff-binary iframe").dataset.kept = "1"));
  await k.click('[data-dview="diff"]');
  const sides = await k.until(() => {
    const all = [...document.querySelectorAll("#diff-binary .img-side")];
    return all.length === 2 && all.every((s) => s.offsetParent && s.querySelector("iframe").src.startsWith("blob:") && / · \d+ B$/.test(s.textContent)) && all.map((s) => s.textContent.split(" · ")[0]);
  });
  assert.deepEqual(sides, ["Staged", "Working tree"]);
  assert.equal(await k.js(() => [...document.querySelectorAll("#diff-binary iframe")].map((f) => f.dataset.kept ?? "").join()), ",1");
  // the view it is in, asked again: the same two
  await k.click('[data-dview="diff"]');
  await k.settle();
  assert.equal(await k.js(() => document.querySelectorAll("#diff-binary .img-side").length), 2);
  await k.click('[data-dview="file"]');
  await k.until(() => document.querySelectorAll("#diff-binary iframe").length === 1);
  assert.equal(await k.js(() => document.querySelector("#diff-binary iframe").dataset.kept), "1");
  // staged, it is a new file: nothing to compare
  await k.click('#staged .file[data-path="docs/preview.pdf"]');
  await k.until(() => document.querySelector('[data-dview="diff"]').classList.contains("off") && document.querySelector('[data-dview="file"]').classList.contains("on"));
  // deleted from the working tree: its staged version is all it shows, File asked again included
  rmSync(path);
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.click('#unstaged .file[data-path="docs/preview.pdf"]');
  await k.until(() => document.querySelectorAll("#diff-binary .img-side.del iframe").length === 1);
  await k.click('[data-dview="file"]');
  await k.settle();
  assert.equal(await k.js(() => document.querySelectorAll("#diff-binary .img-side").length), 1);
  execFileSync("git", ["reset", "-q", "--", "docs/preview.pdf"], { cwd: repository });
});

test("a preview gives way to the next file's text with no copy of its pages over it", async () => {
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("diff").hidden);
  await k.click("#graph .row", "docs: a tide chart for Brest");
  await k.click('#commit-files .file[data-path="README.md"]');
  await k.click('[data-svg="image"]');
  await k.until(() => [...document.querySelectorAll("#diff-binary iframe")].pop()?.contentDocument?.body?.childElementCount);
  // each frame until the text is drawn: a copied frame would load again, blank then at its top
  await k.js(() => {
    window.framed = [];
    const t0 = performance.now();
    const tick = () => {
      window.framed.push([...document.querySelectorAll(".still iframe")].some((f) => getComputedStyle(f).visibility !== "hidden"));
      // 1.5 s, and past 30 frames on a slow runner
      if (performance.now() - t0 < 1500 || window.framed.length <= 30) requestAnimationFrame(tick);
    };
    tick();
  });
  await k.click('#commit-files .file[data-path=".gitattributes"]');
  await k.until(() => document.querySelector("#diff-editor:not([hidden]), #diff-file:not([hidden])")?.textContent.includes("filter=lfs"));
  await k.until(() => window.framed.length > 30);
  assert.ok(!(await k.js(() => window.framed.some(Boolean))));
  await k.click('#commit-files .file[data-path="README.md"]');
  await k.click('[data-svg="text"]');
});

test("a deleted image shows its last version in the File view", async () => {
  rmSync(join(repository, "docs", "logo.svg"));
  await k.keys("\uE00C");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.click("#graph .row", "// WIP");
  await k.click('#unstaged .file[data-path="docs/logo.svg"]');
  await k.click('[data-svg="image"]');
  await k.until(() => document.querySelector("#diff-binary .img-side.del img"));
  assert.ok(await k.js(() => !!document.querySelector("#diff-binary .img-side.del").offsetParent));
  await k.click('[data-svg="text"]');
  execFileSync("git", ["checkout", "--", "docs/logo.svg"], { cwd: repository });
});

test("a page side taken off the page before it loads does not hold the busy pointer", async () => {
  await k.keys("\uE00C");
  await k.click("#graph .row", "docs: --json in the README");
  await k.click('#commit-files .file[data-path="README.md"]');
  await k.click('[data-svg="image"]');
  await k.click('[data-dview="file"]');
  await k.until(() => document.querySelector("#diff-binary iframe")?.contentDocument?.body?.childElementCount);
  // as a click on File landing just after the old side got its page: off the page before its load
  await k.js(() => {
    window.cut = false;
    const watch = new MutationObserver((changes) => {
      const frame = changes.map((c) => c.target).find((t) => t.matches?.(".img-side.del iframe") && t.hasAttribute("srcdoc"));
      if (frame) (frame.closest(".img-side").remove(), (window.cut = true), watch.disconnect());
    });
    watch.observe(document.getElementById("diff-binary"), { attributes: true, attributeFilter: ["srcdoc"], subtree: true });
  });
  await k.click('[data-dview="diff"]');
  await k.until(() => window.cut);
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(!(await k.js(() => document.body.classList.contains("slow"))));
  await k.click('[data-dview="file"]');
  await k.click('[data-svg="text"]');
});

test("both sides of a Markdown page with many diagrams draw in seconds", async () => {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repository });
  const page = (label) => Array.from({ length: 20 }, (_, i) => `## Part ${i}\n\n\`\`\`mermaid\nflowchart LR\n  A${i}[${label} ${i}] --> B${i}[Next] --> C${i}[Last]\n\`\`\`\n`).join("\n");
  writeFileSync(join(repository, "DIAGRAMS.md"), page("Start"));
  git("add", "DIAGRAMS.md");
  git("commit", "-q", "-m", "docs: diagrams");
  writeFileSync(join(repository, "DIAGRAMS.md"), page("Begin"));
  git("commit", "-q", "-a", "-m", "docs: begin the diagrams");
  await k.keys("\uE00C");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.click("#graph .row", "docs: begin the diagrams");
  await k.click('#commit-files .file[data-path="DIAGRAMS.md"]');
  await k.click('[data-svg="image"]');
  // a mermaid frame out of view is slowed to 2 s a diagram: 40 of them took over a minute
  const t0 = Date.now();
  await k.click('[data-dview="diff"]');
  await k.until(() => [...document.querySelectorAll("#diff-binary iframe")].filter((f) => f.contentDocument?.querySelectorAll(".mermaid-drawn svg").length === 20).length === 2);
  assert.ok(Date.now() - t0 < 12000, `${Date.now() - t0} ms`);
  await k.click('[data-svg="text"]');
  await k.keys("\uE00C");
  git("reset", "-q", "--hard", "HEAD~2");
});

test("a page read in the File view stays put when its old version lands beside it in the Diff view", async () => {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repository });
  const page = (word) => Array.from({ length: 60 }, (_, i) => `## Part ${i}\n\n${`The ${i % 7 ? "tide" : word} turns at the slack of the moon. `.repeat(12)}\n`).join("\n");
  writeFileSync(join(repository, "LONG.md"), page("tide"));
  git("add", "LONG.md");
  git("commit", "-q", "-m", "docs: a long page");
  writeFileSync(join(repository, "LONG.md"), page("flood"));
  git("commit", "-q", "-a", "-m", "docs: flood every seventh part");
  await k.keys("\uE00C");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.click("#graph .row", "docs: flood every seventh part");
  await k.click('#commit-files .file[data-path="LONG.md"]');
  await k.click('[data-svg="image"]');
  await k.click('[data-dview="file"]');
  await k.until(() => document.querySelector("#diff-binary .img-side.add iframe")?.contentDocument?.scrollingElement?.scrollHeight > 5000);
  // halfway down, within a paragraph
  await k.js(() => (document.querySelector("#diff-binary .img-side.add iframe").contentDocument.scrollingElement.scrollTop = 2537));
  await k.settle();
  const was = await k.js(() => document.querySelector("#diff-binary .img-side.add iframe").contentDocument.scrollingElement.scrollTop);
  await k.click('[data-dview="diff"]');
  await k.until(() => document.querySelector("#diff-binary .img-side.del iframe")?.contentDocument?.body?.childElementCount);
  await k.settle();
  assert.equal(await k.js(() => document.querySelector("#diff-binary .img-side.add iframe").contentDocument.scrollingElement.scrollTop), was);
  await k.click('[data-svg="text"]');
  await k.keys("\uE00C");
  git("reset", "-q", "--hard", "HEAD~2");
});

/** The view and the commit a page test made put back, whatever happened in it: the next tests start where they expect. */
async function undoPageTest(git) {
  await k.js(() => {
    document.querySelector('[data-svg="text"]:not(.on)')?.click();
    document.querySelector("#commit .all-files.on")?.click();
  }).catch(() => {});
  await k.keys("\uE00C").catch(() => {});
  git("reset", "-q", "--hard", "HEAD~1");
}

test("a Markdown page's link within it scrolls there, one to the web opens in the browser, one to a file of the repository opens its entry, All files on for one unchanged, Back returning to the page where it was read", async () => {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repository });
  const filler = Array.from({ length: 40 }, () => "The tide turns at the slack of the moon.\n").join("\n");
  writeFileSync(join(repository, "LINKS.md"), `# Links\n\n[Guide](docs/GUIDE.md) · [Readme](/README.md) · [Gone](docs/NONE.md) · [Away](https://example.com/tides) · [Down](#far-part) · <a href=" HTTP://example.com/caps">Caps</a> · <a href=" http://[">Broken</a>\n\n${filler}\n## Far part\n\n${filler}`);
  mkdirSync(join(repository, "docs"), { recursive: true });
  writeFileSync(join(repository, "docs/GUIDE.md"), "# Guide\n");
  git("add", "LINKS.md", "docs/GUIDE.md");
  git("commit", "-q", "-m", "docs: links");
  try {
    await k.keys("\uE00C");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.click("#graph .row", "docs: links");
    await k.click('#commit-files .file[data-path="LINKS.md"]');
    await k.click('[data-svg="image"]');
    const link = (text) => [...[...document.querySelectorAll("#diff-binary iframe")].pop().contentDocument.querySelectorAll("a")].find((a) => a.textContent === text).click();
    await k.until(() => !![...document.querySelectorAll("#diff-binary iframe")].pop()?.contentDocument?.getElementById("far-part"));
    // the heading far below, then at the top
    const headingTop = () => Math.round([...document.querySelectorAll("#diff-binary iframe")].pop().contentDocument.getElementById("far-part").getBoundingClientRect().top);
    assert.ok((await k.js(headingTop)) > 500);
    await k.js(link, "Down");
    await k.until(() => Math.abs([...document.querySelectorAll("#diff-binary iframe")].pop().contentDocument.getElementById("far-part").getBoundingClientRect().top) < 2);
    // e2e/bin's xdg-open notes the URL
    const opened = join(k.home, "run/opened");
    const lastOpened = () => (existsSync(opened) ? readFileSync(opened, "utf8").trim().split("\n").at(-1) : "");
    const follow = async (text, url) => {
      await k.js(link, text);
      for (let i = 0; i < 50 && lastOpened() !== url; i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal(lastOpened(), url);
    };
    await follow("Away", "https://example.com/tides");
    // spaces around it and a capital scheme, read as a browser reads them
    await follow("Caps", "http://example.com/caps");
    assert.ok(await k.js(() => document.getElementById("diff-path").textContent.includes("LINKS.md") && !!document.querySelector("#diff-binary iframe")));
    // a file not in this version: said, the lists as they were
    await k.js(link, "Gone");
    await k.until(() => document.getElementById("status").textContent.includes("docs/NONE.md is not in this version"));
    assert.ok(await k.js(() => !document.querySelector("#commit .all-files").classList.contains("on") && document.getElementById("diff-path").textContent.includes("LINKS.md")));
    // a file the commit leaves alone: All files turns on to list it, picked
    await k.js(link, "Readme");
    await k.until(() => document.getElementById("diff-path").textContent.includes("README.md") && !!document.querySelector('#commit-files .file.sel[data-path="README.md"]'));
    assert.ok(await k.js(() => document.querySelector("#commit .all-files").classList.contains("on")));
    // Back: the page again, where it was read
    const backOnPage = () => document.getElementById("diff-path").textContent.includes("LINKS.md") && Math.abs([...document.querySelectorAll("#diff-binary iframe")].pop()?.contentDocument?.getElementById("far-part")?.getBoundingClientRect().top ?? 999) < 30;
    await k.click("#nav-back");
    await k.until(backOnPage);
    // one the commit adds: its own entry, then Back again
    await k.js(link, "Guide");
    await k.until(() => !!document.querySelector('#commit-files .file.sel[data-path="docs/GUIDE.md"]'));
    await k.click("#nav-back");
    await k.until(backOnPage);
    // in the file's history, which lists commits, a file link only says so; the diff's page marked, as the history draws its own
    await k.js(() => ([...document.querySelectorAll("#diff-binary iframe")].pop().dataset.diffPage = "1"));
    await k.click("#diff-history");
    await k.until(() => document.body.classList.contains("history"));
    if (await k.js(() => !document.querySelector('[data-svg="image"]').classList.contains("on"))) await k.click('[data-svg="image"]');
    await k.until(() => {
      const frame = [...document.querySelectorAll("#diff-binary iframe")].pop();
      return !frame?.dataset.diffPage && !!frame?.contentDocument?.getElementById("far-part");
    });
    await k.js(link, "Guide");
    await k.until(() => [...document.querySelectorAll(".pop")].some((p) => p.textContent === "Can't open file links in the history"));
    await k.click("#hist-close");
    await k.until(() => !document.body.classList.contains("history"));
  } finally {
    await undoPageTest(git);
  }
});

test("a file a page's link opens is scrolled into view in the list, the page's row again on Back", async () => {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repository });
  // the page first in the list, the linked file last, past the list's height
  writeFileSync(join(repository, "A.md"), "[End](zz/END.md)\n");
  mkdirSync(join(repository, "notes"), { recursive: true });
  mkdirSync(join(repository, "zz"), { recursive: true });
  for (let i = 0; i < 60; i++) writeFileSync(join(repository, `notes/n${String(i).padStart(2, "0")}.md`), `Note ${i}\n`);
  writeFileSync(join(repository, "zz/END.md"), "# End\n");
  git("add", "A.md", "notes", "zz");
  git("commit", "-q", "-m", "docs: a long list");
  try {
    await k.keys("\uE00C");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.click("#graph .row", "docs: a long list");
    await k.click('#commit-files .file[data-path="A.md"]');
    await k.click('[data-svg="image"]');
    await k.until(() => !![...document.querySelectorAll("#diff-binary iframe")].pop()?.contentDocument?.querySelector("a"));
    // the row, picked or any, inside the box that scrolls the list
    const inView = (path, picked) => {
      const row = document.querySelector(`#commit-files .file${picked ? ".sel" : ""}[data-path="${path}"]`);
      let box = row?.parentElement;
      while (box && box.scrollHeight <= box.clientHeight) box = box.parentElement;
      if (!row || !box) return false;
      const r = row.getBoundingClientRect(), b = box.getBoundingClientRect();
      return r.top >= b.top && r.bottom <= b.bottom;
    };
    assert.equal(await k.js(inView, "zz/END.md", false), false);
    await k.js(() => [...document.querySelectorAll("#diff-binary iframe")].pop().contentDocument.querySelector("a").click());
    await k.until(inView, "zz/END.md", true);
    await k.click("#nav-back");
    await k.until(inView, "A.md", true);
  } finally {
    await undoPageTest(git);
  }
});

test("a Markdown page's own HTML keeps the tags and attributes its forge allows: no style lays a link over the page", async () => {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repository });
  const cover = "position: fixed; inset: 0; display: block";
  writeFileSync(join(repository, "TRAP.md"), `<p align="center"><b>Centred</b></p>\n\n<style>a { ${cover}; }</style>\n\nA <a href="https://example.com/trap" style="${cover}">trap</a> in the text.\n`);
  git("add", "TRAP.md");
  git("commit", "-q", "-m", "docs: a trap");
  try {
    await k.keys("\uE00C");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.click("#graph .row", "docs: a trap");
    await k.click('#commit-files .file[data-path="TRAP.md"]');
    await k.click('[data-svg="image"]');
    await k.until(() => !![...document.querySelectorAll("#diff-binary iframe")].pop()?.contentDocument?.querySelector("a"));
    const page = await k.js((cover) => {
      const doc = [...document.querySelectorAll("#diff-binary iframe")].pop().contentDocument;
      return {
        centred: !!doc.querySelector('p[align="center"] b'),
        styled: !!doc.body.querySelector("[style]"),
        sheet: [...doc.querySelectorAll("style")].some((s) => s.textContent.includes(cover)),
        linkHeight: Math.round(doc.querySelector("a").getBoundingClientRect().height),
      };
    }, cover);
    assert.deepEqual({ ...page, linkHeight: page.linkHeight < 40 }, { centred: true, styled: false, sheet: false, linkHeight: true });
  } finally {
    await undoPageTest(git);
  }
});

test("an HTML page's link to the web pops up, each time, that it can't open, a forged krill link and one its markup brings back on a second parse too; a folder link says it can't open folders", async () => {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repository });
  // the last link is text in a style on a first parse, a live link over the whole page on the second
  const forged = (name) => `#krill-web:https%3A%2F%2Fexample.com%2F${name}`;
  const revived = `<form><math><mtext></form><form><mglyph><style></math><a href="${forged("revived")}" style="position:fixed;inset:0">Revived</a>`;
  writeFileSync(join(repository, "PAGE.html"), `<!doctype html><p><a href="https://example.com/tides">Away</a> <a href="${forged("forged")}">Forged</a> <a href="./">Here</a> <a href="docs/">Docs</a> <a href="sub">Sub</a></p>${revived}`);
  mkdirSync(join(repository, "sub"), { recursive: true });
  writeFileSync(join(repository, "sub", "tide.txt"), "high\n");
  git("add", "PAGE.html", "sub/tide.txt");
  git("commit", "-q", "-m", "docs: a page");
  try {
    await k.keys("\uE00C");
    await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
    await k.click("#graph .row", "docs: a page");
    await k.click('#commit-files .file[data-path="PAGE.html"]');
    await k.click('[data-svg="image"]');
    await k.until(() => !![...document.querySelectorAll("#diff-binary iframe")].pop()?.contentDocument?.querySelector("a"));
    const popped = (said) => [...document.querySelectorAll(".pop")].some((p) => p.textContent === said);
    const opened = join(k.home, "run/opened");
    const openedText = () => (existsSync(opened) ? readFileSync(opened, "utf8") : "");
    const before = openedText();
    const away = "Can't open external links", folder = "Can't open folder links";
    for (const [text, time, said] of [["Away", 1, away], ["Away", 2, away], ["Forged", 1, away], ["Revived", 1, away], ["Here", 1, folder], ["Docs", 1, folder], ["Sub", 1, folder]]) {
      await k.js((text) => [...[...document.querySelectorAll("#diff-binary iframe")].pop().contentDocument.querySelectorAll("a")].find((a) => a.textContent === text).click(), text);
      await k.until(popped, said);
      await k.until(() => !document.querySelector(".pop"));
      assert.ok(await k.js(() => document.getElementById("diff-path").textContent.includes("PAGE.html") && !!document.querySelector("#diff-binary iframe")), `left the page: ${text}, time ${time}`);
    }
    assert.equal(openedText(), before, "a link of the page reached the browser");
  } finally {
    await undoPageTest(git);
  }
});

test("two versions of a page scroll together from a rule at the top, as from text", async () => {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repository });
  const page = (word) => Array.from({ length: 40 }, (_, i) => `## Part ${i}\n\n${`The ${i < 39 ? "tide" : word} turns at the slack of the moon. `.repeat(12)}\n\n---\n`).join("\n");
  writeFileSync(join(repository, "RULED.md"), page("tide"));
  git("add", "RULED.md");
  git("commit", "-q", "-m", "docs: a ruled page");
  writeFileSync(join(repository, "RULED.md"), page("flood"));
  git("commit", "-q", "-a", "-m", "docs: flood the last part");
  await k.keys("");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.click("#graph .row", "docs: flood the last part");
  await k.click('#commit-files .file[data-path="RULED.md"]');
  await k.click('[data-svg="image"]');
  await k.click('[data-dview="diff"]');
  await k.until(() => [...document.querySelectorAll("#diff-binary iframe")].filter((f) => f.contentDocument?.scrollingElement?.scrollHeight > 5000).length === 2);
  await k.settle();
  // the 20th rule at the very top of the new version
  await k.js(() => {
    const page = document.querySelector("#diff-binary .img-side.add iframe").contentDocument.scrollingElement;
    page.scrollTop += page.querySelectorAll("hr")[20].getBoundingClientRect().top;
  });
  await k.settle();
  const tops = await k.js(() => [...document.querySelectorAll("#diff-binary iframe")].map((f) => f.contentDocument.scrollingElement.scrollTop));
  assert.ok(tops[1] > 2000 && Math.abs(tops[0] - tops[1]) < 2, String(tops));
  // the 25th paragraph, the same text as 38 others, at the top
  await k.js(() => {
    const page = document.querySelector("#diff-binary .img-side.add iframe").contentDocument.scrollingElement;
    page.scrollTop += page.querySelectorAll("p")[25].getBoundingClientRect().top;
  });
  await k.settle();
  const again = await k.js(() => [...document.querySelectorAll("#diff-binary iframe")].map((f) => f.contentDocument.scrollingElement.scrollTop));
  assert.ok(again[1] > 2000 && Math.abs(again[0] - again[1]) < 2, String(again));
  await k.click('[data-svg="text"]');
  await k.keys("");
  git("reset", "-q", "--hard", "HEAD~2");
});

test("a commit of thousands of files draws 2000 rows and counts the rest, which the filter finds", async () => {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repository });
  mkdirSync(join(repository, "bulk"));
  for (let i = 0; i < 2100; i++) writeFileSync(join(repository, "bulk", `f${i}.txt`), `${i}\n`);
  mkdirSync(join(repository, "zeta"));
  for (let i = 0; i < 3; i++) writeFileSync(join(repository, "zeta", `z${i}.txt`), `${i}\n`);
  git("add", "bulk", "zeta");
  git("commit", "-q", "-m", "chore: bulk import");
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.click("#graph .row", "chore: bulk import");
  assert.equal(await k.until(() => document.querySelector("#commit-files .files-more")?.textContent), "103 more files not shown. Use the filter to find one.");
  assert.match(await k.js(() => document.querySelector("#commit-files .files-more").title), /Tree view/);
  assert.equal(await k.js(() => document.querySelectorAll("#commit-files .file").length), 2000);
  // the arrow keys walk on past the rows drawn
  const last = await k.js(() => [...document.querySelectorAll("#commit-files .file")].pop().dataset.path);
  await k.click(`#commit-files .file[data-path="${last}"]`);
  await k.until((last) => document.getElementById("diff-path").textContent.includes(last), last);
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await k.until((last) => !document.getElementById("diff-path").textContent.includes(last) && document.getElementById("diff-path").textContent.includes("bulk/"), last);
  await k.keys("\uE00C");
  // unfolded, the tree's folder row takes one of them; the folded zeta past them counts its files
  await k.click('[data-files="tree"]');
  await k.click("#commit-files .folder", "bulk");
  assert.equal(await k.until(() => document.querySelector("#commit-files .files-more")?.textContent), "104 more files not shown. Use the filter to find one.");
  await k.click('[data-files="path"]');
  const filter = (text) => k.js((text) => {
    const box = [...document.querySelectorAll(".file-filter")].find((f) => f.offsetParent);
    box.value = text;
    box.dispatchEvent(new Event("input"));
  }, text);
  await filter("f2099.");
  await k.until(() => document.querySelector('#commit-files .file[data-path="bulk/f2099.txt"]'));
  assert.ok(!(await k.js(() => document.querySelector("#commit-files .files-more"))));
  // several, between commas
  await filter("f2099., zeta/z1");
  await k.until(() => document.querySelector('#commit-files .file[data-path="zeta/z1.txt"]'));
  assert.deepEqual(await k.js(() => [...document.querySelectorAll("#commit-files .file")].map((f) => f.dataset.path).sort()), ["bulk/f2099.txt", "zeta/z1.txt"]);
  // a wildcard part matches whole names: f10.txt to f19.txt, none from a name's middle
  await filter("F1?.txt");
  await k.until(() => !document.querySelector('#commit-files .file[data-path="zeta/z1.txt"]'));
  const hits = await k.js(() => [...document.querySelectorAll("#commit-files .file")].map((f) => f.dataset.path));
  assert.equal(hits.length, 10);
  assert.ok(hits.every((p) => /^bulk\/f1\d\.txt$/.test(p)), hits.join());
  await filter("1?.txt");
  await k.until(() => !document.querySelector("#commit-files .file"));
  await filter("");
  git("reset", "-q", "--hard", "HEAD~1");
});

test("Ctrl+F with a diff open finds in its text, not in the commits behind it", async () => {
  await k.click("#graph .row", "fix(tide): round heights to the centimetre");
  await k.click('#commit-files .file[data-path="src/tide.rs"]');
  await k.until(() => document.querySelector("#diff-editor .editor.modified .view-line"));
  await k.keys("\uE009", "f");
  await k.until(() => document.querySelector("#diff-editor .editor.modified .find-widget.visible"));
  assert.ok(await k.js(() => document.getElementById("find").hidden));
  // the first Escape is the find box's
  await k.keys("\uE00C");
  await k.until(() => !document.querySelector("#diff-editor .find-widget.visible"));
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("diff").hidden);
});

test("the rail's peek opens though the pointer left through the window's left edge, and closes over the diff", async () => {
  await k.click('#commit-files .file[data-path="src/tide.rs"]');
  await k.until(() => document.querySelector("main.rail"));
  // a maximized window's frame holds the screen's last column: the pointer leaves the page there
  await k.js(() => {
    const s = document.getElementById("sidebar");
    s.dispatchEvent(new MouseEvent("mouseenter"));
    s.dispatchEvent(new MouseEvent("mouseleave", { clientX: -1, clientY: 300 }));
  });
  await k.until(() => document.getElementById("sidebar").classList.contains("open"));
  await k.js(() => document.getElementById("diff").dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  await k.until(() => !document.getElementById("sidebar").classList.contains("open"));
  await k.keys("\uE00C");
});

test("the fold button keeps the sidebar open beside a file, the next one too; Ctrl+B folds it again", async () => {
  await k.click('#commit-files .file[data-path="src/tide.rs"]');
  await k.until(() => document.querySelector("main.rail"));
  await k.click("#fold-sidebar");
  await k.until(() => !document.querySelector("main.rail"));
  assert.equal(await k.js(() => localStorage.getItem("fold-sidebar")), "off");
  await k.keys("\uE00C");
  await k.until(() => document.getElementById("diff").hidden);
  await k.click('#commit-files .file[data-path="src/tide.rs"]');
  await k.until(() => !document.getElementById("diff").hidden && !document.getElementById("diff").classList.contains("blank"));
  await k.settle();
  assert.equal(await k.js(() => document.querySelector("main").classList.contains("rail")), false);
  await k.keys("\uE009", "b");
  await k.until(() => document.querySelector("main.rail"));
  await k.keys("\uE00C");
});

test("Back closes the file view and Forward opens it again, from the arrows, the mouse's side buttons or Alt+arrows", async () => {
  await k.click("#graph .row", "docs: chart Dover beside Brest");
  await k.click("#commit-files .file");
  await k.until(() => !document.getElementById("diff").hidden);
  const path = await k.js(() => document.getElementById("diff-path").textContent);
  const shown = () => k.js(() => !document.getElementById("diff").hidden);
  await k.click("#nav-back");
  await k.until(() => document.getElementById("diff").hidden && !document.getElementById("nav-forward").classList.contains("off"));
  await k.click("#nav-forward");
  await k.until((path) => !document.getElementById("diff").hidden && document.getElementById("diff-path").textContent === path, path);
  await k.js(() => document.dispatchEvent(new MouseEvent("mouseup", { button: 3, bubbles: true })));
  await k.until(() => document.getElementById("diff").hidden);
  await k.js(() => document.dispatchEvent(new MouseEvent("mouseup", { button: 4, bubbles: true })));
  await k.until(() => !document.getElementById("diff").hidden);
  await k.keys("", "");
  await k.until(() => document.getElementById("diff").hidden);
  assert.equal(await shown(), false);
  // nothing left to go back to: Back is greyed
  assert.ok(await k.js(() => document.getElementById("nav-back").classList.contains("off")));
  // another tab and back: Forward still leads to the file
  await k.keys("", "t");
  await k.click("#tablist .tab", "tidepool");
  await k.until(() => !document.getElementById("nav-forward").classList.contains("off"));
  // its × shows on hover only
  await k.js(() => document.querySelector("#tablist .tab:not(.on) .x").click());
  await k.until(() => document.querySelectorAll("#tablist .tab").length === 1);
});

test("a text holding the keys is lit and says so until a click outside it", async () => {
  await k.click("#graph .row", "fix(tide): round heights to the centimetre");
  await k.click('#commit-files .file[data-path="src/tide.rs"]');
  await k.until(() => document.getElementById("diff-path").textContent.includes("src/tide.rs"));
  const lit = () => document.getElementById("diff-editor").classList.contains("keys-in");
  assert.equal(await k.js(lit), false);
  await k.click("#diff-editor .modified .view-lines");
  await k.until(lit);
  await k.click("#diff-path");
  await k.until(() => !document.getElementById("diff-editor").classList.contains("keys-in"));
  await k.keys("\uE00C");
});

test("the diff bar's Open hands the version shown to its default program, a text file's too", async () => {
  // e2e/bin's xdg-open notes the file
  const opened = join(k.home, "run/opened");
  const lines = () => (existsSync(opened) ? readFileSync(opened, "utf8").trim().split("\n") : []);
  const before = lines().length;
  await k.click("#graph .row", "fix(tide): round heights to the centimetre");
  await k.click('#commit-files .file[data-path="src/tide.rs"]');
  await k.until(() => document.getElementById("diff-path").textContent.includes("src/tide.rs"));
  await k.click("#diff-open");
  for (let i = 0; i < 50 && lines().length === before; i++) await new Promise((r) => setTimeout(r, 100));
  // the commit's version, not the working tree's
  const hash = execFileSync("git", ["log", "-1", "--format=%H", "--grep=round heights"], { cwd: repository, encoding: "utf8" }).trim();
  const file = lines().at(-1) ?? "";
  assert.ok(file.endsWith("/src/tide.rs") && file !== join(repository, "src/tide.rs"), file);
  assert.equal(readFileSync(file, "utf8"), execFileSync("git", ["show", `${hash}:src/tide.rs`], { cwd: repository, encoding: "utf8" }));
  await k.keys("\uE00C");
});

test("Open in editor, with no editor command set, opens the working tree file in krill: the WIP's File view, editable", async () => {
  // changed: its diff would open as changes
  const tide = join(repository, "src", "tide.rs");
  writeFileSync(tide, `// tides\n${execFileSync("git", ["show", "HEAD:src/tide.rs"], { cwd: repository })}`);
  await k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  await k.click("#graph .row", "// WIP");
  await k.until(() => document.querySelector('#unstaged .file[data-path="src/tide.rs"]'));
  await k.click("#graph .row", "fix(tide): round heights to the centimetre");
  await k.menu('#commit-files .file[data-path="src/tide.rs"]');
  await k.click("#menu button", "Open in editor");
  await k.until(() => !document.getElementById("diff-file").hidden && document.getElementById("diff-path").textContent.includes("src/tide.rs"));
  assert.ok(await k.js(() => document.querySelector("#graph .row.sel")?.textContent.includes("// WIP")));
  assert.ok(await k.js(() => document.querySelector('[data-dview="file"]').classList.contains("on") && !document.querySelector("#diff-file textarea").hasAttribute("readonly")));
  // its diff already open from the WIP list: switched to its File view, not closed as a second click would
  await k.keys("\uE00C");
  await k.click('#unstaged .file[data-path="src/tide.rs"]');
  await k.until(() => !document.getElementById("diff").hidden && document.querySelector('[data-dview="diff"]').classList.contains("on"));
  await k.menu('#unstaged .file[data-path="src/tide.rs"]');
  await k.click("#menu button", "Open in editor");
  await k.until(() => document.querySelector('[data-dview="file"]').classList.contains("on"));
  await k.settle();
  assert.ok(await k.js(() => !document.getElementById("diff").hidden && !document.getElementById("diff-file").hidden));
  // a file deleted since: said, nothing opened
  await k.keys("\uE00C");
  await k.click("#graph .row", "chore: cargo init");
  await k.menu('#commit-files .file[data-path="Cargo.toml"]');
  rmSync(join(repository, "Cargo.toml"));
  await k.click("#menu button", "Open in editor");
  await k.until(() => [...document.querySelectorAll("#toasts .toast.err")].some((t) => t.textContent.includes("Cargo.toml is not in the working tree")));
  execFileSync("git", ["checkout", "--", "Cargo.toml", "src/tide.rs"], { cwd: repository });
  // this file only: the next diffs open as they did
  assert.notEqual(await k.js(() => localStorage.getItem("diff-view")), "file");
  await k.keys("");
});

test("a search in a file's text is forgotten once another file opens", async () => {
  const box = "#diff-editor .editor.modified .find-widget.visible .find-part textarea";
  await k.click("#graph .row", "feat(cli): --json output");
  await k.click('#commit-files .file[data-path="src/main.rs"]');
  await k.until(() => document.querySelector("#diff-editor .editor.modified .view-line"));
  await k.keys("\uE009", "f");
  // WebDriver finds Monaco's find box not interactable
  await k.js((box) => {
    const input = document.querySelector(box);
    input.value = "json";
    input.dispatchEvent(new Event("input"));
  }, box);
  await k.click('#commit-files .file[data-path="src/tide.rs"]');
  await k.until(() => document.getElementById("diff-path").textContent.startsWith("src/tide.rs"));
  await k.settle();
  assert.ok(!(await k.js(() => document.querySelector("#diff-editor .find-widget.visible"))));
  // the keys stay krill's: hiding the widget left no focus in the editor
  assert.ok(!(await k.js(() => document.activeElement?.closest("#diff-editor"))));
  await k.keys("\uE009", "f");
  await k.until((box) => document.querySelector(box), box);
  assert.notEqual(await k.js((box) => document.querySelector(box).value, box), "json");
  await k.keys("\uE00C");
  await k.keys("\uE00C");
});

test("a commit's diff says so once an amend outside krill took the commit out of the graph", async () => {
  const git = (...args) => execFileSync("git", ["-c", "user.name=Krill Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repository });
  const refresh = () => k.js(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true })));
  writeFileSync(join(repository, "AMENDED.md"), "before\n");
  git("add", "AMENDED.md");
  git("commit", "-q", "-m", "docs: add a page to amend");
  await refresh();
  // the graph under no diff, drawn first: rows moving under the pointer would take the click
  if (await k.js(() => !document.getElementById("diff").hidden)) await k.click("#diff-close");
  await k.until(() => document.getElementById("diff").hidden && document.querySelector("#graph .row-head")?.textContent.includes("docs: add a page to amend"));
  await k.settle();
  await k.click("#graph .row", "docs: add a page to amend");
  await k.click('#commit-files .file[data-path="AMENDED.md"]');
  await k.until(() => document.getElementById("diff-path").textContent.startsWith("AMENDED.md"));
  assert.ok(await k.js(() => document.getElementById("diff-gone").hidden));
  // as an agent amends it: the diff stays on the commit as it was, saying it left
  git("commit", "-q", "--amend", "-m", "docs: add an amended page");
  await refresh();
  await k.until(() => !document.getElementById("diff-gone").hidden);
  assert.ok(await k.js(() => document.getElementById("diff-path").textContent.startsWith("AMENDED.md")));
  await k.keys("");
  await k.until(() => document.getElementById("diff").hidden);
  git("reset", "-q", "--hard", "HEAD~1");
  await refresh();
});

test("a Markdown page open when the theme changes is drawn again in the new theme's colours", async () => {
  if (await k.js(() => !document.getElementById("diff").hidden)) await k.click("#diff-close");
  await k.click("#graph .row", "docs: spring tides in the README");
  await k.click('#commit-files .file[data-path="README.md"]');
  await k.until(() => document.querySelector('[data-svg="image"]'));
  await k.click('[data-svg="image"]');
  // each frame's page background, "" while one has no page yet
  const page = () => k.js(() => JSON.stringify([...document.querySelectorAll("#diff-binary iframe")].map((f) => (f.contentDocument?.body ? getComputedStyle(f.contentDocument.body).backgroundColor : ""))));
  await k.until(() => [...document.querySelectorAll("#diff-binary iframe")].some((f) => f.contentDocument?.body?.textContent.includes("tidepool")));
  const dark = await page();
  // as applyTheme does: the root's theme, then the event
  const theme = (t) => k.js((t) => (localStorage.setItem("theme", t), (document.documentElement.dataset.theme = t), dispatchEvent(new Event("themechange"))), t);
  await theme("light");
  for (let i = 0; i < 50 && JSON.parse(await page()).some((bg) => !bg || JSON.parse(dark).includes(bg)); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(JSON.parse(await page()).every((bg) => bg && !JSON.parse(dark).includes(bg)), await page());
  await theme("dark");
  for (let i = 0; i < 50 && (await page()) !== dark; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(await page(), dark);
  await k.click('[data-svg="text"]');
  await k.click("#diff-close");
});
