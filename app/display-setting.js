// Settings > Video > Display mode for the Linux build (Fullscreen, Borderless, Windowed).
// The menu window, and every web round inside it, follows the choice through the desktop shell.
(() => {
  if (window.__aimDisplaySetting) return;
  window.__aimDisplaySetting = true;
  const KEY = "aim-display-mode-v1";
  const ROWS = [
    { id: "display", label: "Display mode", hint: "Fullscreen takes the screen over (fastest, slower Alt+Tab). Borderless is a fullscreen-sized window. Windowed is a normal window", def: 1, whole: true, options: [[0, "Fullscreen"], [1, "Borderless"], [2, "Windowed"]] },
  ];
  const value = () => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
      if ([0, 1, 2].includes(v)) return v;
    } catch {}
    return window.__aimDesktop?.display?.get?.() ?? 1;
  };
  const write = (v) => {
    try { localStorage.setItem(KEY, JSON.stringify(v)); } catch {}
    try { window.__aimDesktop?.display?.set?.(v); } catch {}
    sync();
  };
  const scopeOf = (anchor) => [...anchor.attributes].filter((a) => a.name.startsWith("data-v-")).map((a) => a.name);
  const makeRow = (r, scope) => {
    const row = document.createElement("div");
    row.className = "hall-field hall-choice aim-display-mode";
    row.dataset.setting = "linux-" + r.id;
    row.innerHTML = '<span class="hall-field-text"><b></b><small></small></span><div class="hall-choice-options" role="radiogroup"></div>';
    row.querySelector("b").textContent = r.label;
    row.querySelector("small").textContent = r.hint;
    row.lastElementChild.setAttribute("aria-label", r.label);
    for (const [v, label] of r.options) {
      const b = document.createElement("button");
      b.type = "button"; b.role = "radio"; b.textContent = label; b.dataset.value = JSON.stringify(v);
      b.onclick = () => write(v);
      row.lastElementChild.append(b);
    }
    for (const el of [row, ...row.querySelectorAll("*")]) for (const a of scope) el.setAttribute(a, "");
    return row;
  };
  function place(resolution) {
    if (resolution.parentElement.querySelector(':scope > [data-setting="linux-display"]')) return;
    resolution.before(makeRow(ROWS[0], scopeOf(resolution)));
  }
  function sync() {
    for (const res of document.querySelectorAll('.hall-field[data-setting="resolution"]')) place(res);
    const cur = JSON.stringify(value());
    for (const row of document.querySelectorAll(".hall-field.aim-display-mode")) {
      for (const b of row.querySelectorAll("button")) {
        const on = b.dataset.value === cur;
        b.classList.toggle("is-active", on);
        b.setAttribute("aria-checked", String(on));
      }
    }
  }
  try { window.__aimDesktop?.display?.set?.(value()); } catch {}
  let queued = false;
  const later = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  };
  if (window.__aimWatchPage) window.__aimWatchPage(later, { childList: true, subtree: true });
  document.addEventListener("click", () => setTimeout(sync, 30), true);
  sync();
})();
