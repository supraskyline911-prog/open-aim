// Lobby branding and window title.
(() => {
  if (window.__aimBrandName) return;
  window.__aimBrandName = true;
  const NAME = "openVaim";

  function fix() {
    const current = document.title;
    if (/openVaim/i.test(current)) {
      const next = current.replace(/openVaim/gi, NAME);
      if (next !== current) document.title = next;
    }
    const brand = document.querySelector(".hall-topnav .hall-brand");
    if (!brand || brand.querySelector(".hall-brand-logo")) return;

    const logo = new Image();
    logo.className = "hall-brand-logo";
    logo.alt = "openVaim";
    logo.onload = () => {
      if (!brand.querySelector(".hall-brand-logo")) brand.append(logo);
    };
    logo.src = "/local/openvaim-logo.png"; // openVaim wordmark
  }

  fix();
  const title = document.querySelector("head > title");
  if (title) new MutationObserver(fix).observe(title, { childList: true, characterData: true, subtree: true });
  setInterval(fix, 1000);
})();
