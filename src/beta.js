// First-visit notice that the site is in beta, shared by the installer and the demo page.
// Shown once per browser; bump KEY to show it again after a big change.
export const SITE_REPO = "https://github.com/RaveOfTheWaves/NanoVNA-DipStick-Flasher";
const FIRMWARE_REPO = "https://github.com/HamRadioDude/NanoVNA-DipStick";
const KEY = "dipstick-beta-notice-1";

function seen() {
  try { return localStorage.getItem(KEY) === "1"; } catch { return false; }
}
function remember() {
  try { localStorage.setItem(KEY, "1"); } catch { /* private mode: show again next time */ }
}

// Resolves when the notice is dismissed, or at once if it was dismissed before.
export function betaNotice() {
  if (seen() || typeof HTMLDialogElement !== "function") return Promise.resolve();
  const dlg = document.createElement("dialog");
  dlg.className = "beta";
  dlg.setAttribute("aria-labelledby", "beta-title");
  dlg.innerHTML = `
    <p class="beta-tag">Beta</p>
    <h2 id="beta-title">This site is in beta</h2>
    <p>The installer and the demo are new and still being tested on real hardware. Read each step before you go on,
      and keep the backup it saves.</p>
    <p>Something wrong with this site? Please <a href="${SITE_REPO}/issues/new">open an issue</a>.
      Questions and ideas are welcome in <a href="${SITE_REPO}/discussions">Discussions</a>.</p>
    <p class="muted">Bugs in the DipStick firmware itself go to the <a href="${FIRMWARE_REPO}/issues">firmware's issue tracker</a>.</p>
    <form method="dialog"><button class="primary" autofocus>Got it</button></form>`;
  document.body.append(dlg);
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => { remember(); dlg.remove(); resolve(); }, { once: true });
    dlg.showModal();
  });
}
