// Show one panel per tab list: the one whose tab was picked, or the one the address names.
const tabLists = [...document.querySelectorAll("[role=tablist]")].map((list) => {
  const tabs = [...list.querySelectorAll("[role=tab]")];
  const show = (tab) =>
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute("aria-controls")).hidden = !on;
    });
  tabs.forEach((t) => (t.onclick = () => show(t)));
  // the arrow keys move along the tabs, as in a desktop tab bar
  list.onkeydown = (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const next = tabs[(tabs.indexOf(document.activeElement) + step + tabs.length) % tabs.length];
    next.focus();
    show(next);
  };
  show(tabs[0]);
  return { list, tabs, show };
});

// a link to a panel opens its tab, the tab list in view above it
function openLinkedTab() {
  for (const { list, tabs, show } of tabLists) {
    const tab = tabs.find((t) => `#${t.getAttribute("aria-controls")}` === location.hash);
    if (!tab) continue;
    show(tab);
    list.scrollIntoView();
  }
}
addEventListener("hashchange", openLinkedTab);
openLinkedTab();
