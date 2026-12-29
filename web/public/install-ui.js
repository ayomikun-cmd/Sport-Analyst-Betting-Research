/* Sport Analyst — installing the site as an app (client) */

const button = document.querySelector('#install-app');
const installed = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const agent = navigator.userAgent;
// An iPad says it is a Mac, but a Mac has no touch screen.
const iphone = /iphone|ipad|ipod/i.test(agent) || (/macintosh/i.test(agent) && navigator.maxTouchPoints > 1);
const macSafari =
  !iphone && /macintosh/i.test(agent) && /safari/i.test(agent) && !/chrome|chromium|edg|firefox/i.test(agent);

/** What to do where the browser does not let a page open its install window. */
const STEPS = iphone
  ? 'Tap Share, then "Add to Home Screen". Use Safari if you do not see it.'
  : macSafari
    ? 'In the menu bar, choose File, then "Add to Dock".'
    : '';

let prompt = null;
let toastTimer;

function toast(message) {
  const el = document.querySelector('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 8000);
}

const show = () => {
  button.hidden = installed() || !(prompt || STEPS);
};

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  prompt = event;
  show();
});
window.addEventListener('appinstalled', () => {
  prompt = null;
  button.hidden = true;
});
button.addEventListener('click', async () => {
  if (!prompt) return toast(STEPS);
  const asked = prompt;
  // A browser lets each prompt be used once, and sends a new one if refused.
  prompt = null;
  await asked.prompt();
  await asked.userChoice;
  show();
});

show();
navigator.serviceWorker?.register('/sw.js').catch(() => null);
