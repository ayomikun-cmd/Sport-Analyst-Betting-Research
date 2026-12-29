/* Sport Analyst — the five tabs (client)
 *
 * Every section of the page is a view that belongs to one tab, and the address
 * (#scan, #live…) says which one is open. So links, alerts and the back button
 * all work without a script having to know about tabs. What follows an '=' in
 * the address (#punter=name) is for the section itself. */

const FIRST = 'tipster-feed';
const views = [...document.querySelectorAll('main [data-tab]')];
const scrolls = new Map();
let current = null;

const idIn = (address) => address.split('=')[0];
const viewFor = (id) => {
  const target = id && document.getElementById(id);
  return target ? target.closest('main [data-tab]') : null;
};

function mark(links, isActive) {
  for (const link of links) {
    const active = isActive(link);
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function open(address) {
  const id = idIn(address);
  const view = viewFor(id) || (current ? null : viewFor(FIRST));
  if (!view) return;
  const target = document.getElementById(id);
  if (current !== view) {
    if (current) scrolls.set(current.id, window.scrollY);
    views.forEach((row) => (row.hidden = row !== view));
    current = view;
    const { tab } = view.dataset;
    document.body.dataset.tab = tab;
    mark(document.querySelectorAll('[data-tab-link]'), (link) => link.dataset.tabLink === tab);
    document.querySelectorAll('[data-subnav]').forEach((nav) => (nav.hidden = nav.dataset.subnav !== tab));
    mark(document.querySelectorAll('[data-subnav] a'), (link) => link.hash === `#${view.dataset.under || view.id}`);
    document.dispatchEvent(new CustomEvent('sa:view', { detail: { id: view.id, tab } }));
    window.scrollTo({ top: target === view ? scrolls.get(view.id) || 0 : 0, behavior: 'instant' });
  }
  if (target && target !== view) target.scrollIntoView({ behavior: 'instant', block: 'center' });
}

/** Opens the view that holds an element, and scrolls to it. */
export function go(id) {
  if (location.hash === `#${id}`) open(id);
  else location.hash = id;
}

window.addEventListener('hashchange', () => open(location.hash.slice(1)));

// Pressing the tab that is already open goes back to its top.
document.addEventListener('click', (event) => {
  const link = event.target.closest('[data-tab-link]');
  if (link && link.hash === location.hash) window.scrollTo({ top: 0, behavior: 'smooth' });
});

// A shared slip opens in Ask, where its picks are listed.
open(location.hash.slice(1) || (new URLSearchParams(location.search).has('slip') ? 'ask' : FIRST));
