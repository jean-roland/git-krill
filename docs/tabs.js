// Show one panel per tab list: the one whose tab was picked, or the one the address names.
const tabLists = [...document.querySelectorAll("[role=tablist]")].map((list) => {
  const tabs = [...list.querySelectorAll("[role=tab]")];
  const panelOf = (tab) => document.getElementById(tab.getAttribute("aria-controls"));
  const show = (tab) =>
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      panelOf(t).hidden = !on;
    });
  // picked by hand: the address names it, so a reload or a shared link opens it
  const pick = (tab) => {
    show(tab);
    history.replaceState(null, "", `#${tab.getAttribute("aria-controls")}`);
  };
  tabs.forEach((t) => {
    // each panel named by its tab
    t.id ||= `tab-${t.getAttribute("aria-controls")}`;
    panelOf(t).setAttribute("aria-labelledby", t.id);
    t.onclick = () => pick(t);
  });
  // the arrow keys move along the tabs, Home and End to either end, as in a desktop tab bar
  list.onkeydown = (e) => {
    const at = tabs.indexOf(document.activeElement), last = tabs.length - 1;
    const to = { ArrowRight: at === last ? 0 : at + 1, ArrowLeft: at === 0 ? last : at - 1, Home: 0, End: last }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    tabs[to].focus();
    pick(tabs[to]);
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
// the browser scrolls to the panel itself once the page is parsed, over the tab list: back to the list once loaded
addEventListener("load", openLinkedTab, { once: true });
