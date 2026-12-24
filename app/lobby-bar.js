// flyable-option-removed-v1
// Lobby top bar: the left sidebar is hidden by theme-esports.css, and its Quick
// start and items (Favorites, Training Creator, Workshop manual, ...) are shown as
// buttons in the top bar instead. Each button clicks the hidden sidebar item, so
// the game's own handlers (and its links) keep working unchanged.
(() => {
  if (window.__aimLobbyBar) return;
  window.__aimLobbyBar = true;

  const SHORT_LABELS = { favorites: "Favorites", "open-studio-guide": "Manual" };
  const GAUGE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 18a9 9 0 1 1 16 0"/><path d="M12 14l4-5"/></svg>';

  const SENS_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="7"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5"/></svg>';
  const FINDER_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.2"/><circle cx="12" cy="12" r="3.2"/><path d="M12 1.8v4M12 18.2v4M1.8 12h4M18.2 12h4"/><path d="m16.6 7.4 1.4-1.4" stroke-width="2.4"/></svg>';
  addEventListener('aim-finder-state', () => window.__aimFinder?.updateLobbyButton?.());
  const UPDATE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M7 10l5 5 5-5"/><path d="M5 19h14"/></svg>';
  const BACKUP_ICON ='<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16v12H4z"/><path d="M3 4h18v3H3zM10 11h4"/></svg>';
  const ANALYSIS_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/><circle cx="10" cy="4" r="1.4" fill="currentColor"/></svg>';

  // The single game-render meter is owned by frame-meter.js.
  function meterOn() { return window.__aimFrameMeter?.enabled() ?? false; }
  function setMeter(enabled) { window.__aimFrameMeter?.setEnabled(enabled); }
  addEventListener('aim-frame-meter-change', () => {
    for (const button of document.querySelectorAll('.es-bar-fps')) button.classList.toggle('is-on', meterOn());
  });

  const PLAY_ICON = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M7 4.5v15l13-7.5z"/></svg>';

  function sidebarItems() {
    const rail = document.querySelector(".hall-rail");
    // Items the sidebar itself kept hidden stay hidden (the rail is display:none, so check each item's own display).
    // The workshop guide page was never saved offline, so its link would open a 404.
    return rail
      ? [...rail.querySelectorAll(".hall-rail-item")].filter((item) => getComputedStyle(item).display !== "none" && item.dataset.action !== "open-studio-guide")
      : [];
  }

  function itemKey(item, index) {
    return item.dataset.action || `item-${index}`;
  }

  // The bar sits in the top nav just before the Sens box (.hall-topnav-right, whose
  // other children the site's overrides hide).
  function createBar(topnavRight) {
    const bar = document.createElement("div");
    bar.className = "es-bar";
    topnavRight.before(bar);
    return bar;
  }

  function syncBar() {
    const topnavRight = document.querySelector(".hall-topnav > .hall-topnav-right");
    if (!topnavRight) return;
    const previousElement = topnavRight.previousElementSibling;
    const bar = previousElement && previousElement.classList.contains("es-bar") ? previousElement : createBar(topnavRight);

    // Signature of what the sidebar shows now; rebuild the buttons only when it changes.
    const quickStart = document.querySelector(".hall-rail-quick");
    const items = sidebarItems();
    const signature = [quickStart ? quickStart.querySelector("em")?.textContent || "q" : "", ...items.map((item, index) => itemKey(item, index) + ":" + item.textContent.trim() + ":" + item.classList.contains("is-active"))].join("|");
    if (bar.dataset.sig === signature) return;
    bar.dataset.sig = signature;
    bar.textContent = "";

    // match-lobby-v1: Sens tools and Backups sit in one named Tools menu. bar-icons-v1: Favorites and Updates are icons left of it.
    const tools = document.createElement("div");
    tools.className = "es-tools";
    const toolsButton = document.createElement("button");
    toolsButton.type = "button";
    toolsButton.className = "es-bar-btn es-tools-btn";
    toolsButton.setAttribute("aria-expanded", "false");
    toolsButton.innerHTML = '<span>Tools</span><i class="es-ml-chev"></i>';
    const toolsMenu = document.createElement("div");
    toolsMenu.className = "es-tools-menu";
    toolsMenu.hidden = true;
    const showTools = (on) => { toolsMenu.hidden = !on; toolsButton.setAttribute("aria-expanded", String(on)); };
    toolsButton.addEventListener("click", (event) => { event.stopPropagation(); showTools(toolsMenu.hidden); });
    toolsMenu.addEventListener("click", () => showTools(false));
    document.addEventListener("pointerdown", (event) => { if (!toolsMenu.hidden && !tools.contains(event.target)) showTools(false); }, true);
    tools.addEventListener("keydown", (event) => { if (event.key === "Escape") { showTools(false); toolsButton.focus(); } });
    tools.append(toolsButton, toolsMenu);
    bar.appendChild(tools);

    // linux-sens-finder-v1: prominent, always-visible entry to the guided blind calibration mode.
    const finderButton = document.createElement("button");
    finderButton.type = "button";
    finderButton.className = "es-bar-btn es-finder-launch";
    finderButton.dataset.finderLaunch = "1";
    finderButton.title = "Sensitivity Finder — guided blind sensitivity calibration";
    finderButton.setAttribute("aria-label", "Open Sensitivity Finder");
    finderButton.innerHTML = FINDER_ICON + '<span class="es-finder-launch-label">Sensitivity Finder</span>';
    finderButton.addEventListener("click", () => window.__aimFinder?.open());
    bar.appendChild(finderButton);

    items.forEach((item, index) => {
      const key = itemKey(item, index);
      if (key === "open-studio") return; // lobby-create-v1: the Creator is "Create" in the map picker (match-lobby.js)
      const label = item.textContent.trim();
      const button = document.createElement("button");
      button.type = "button";
      button.className = "es-bar-btn" + (item.classList.contains("is-active") ? " is-on" : "");
      button.title = label;
      const icon = item.querySelector("svg");
      if (icon) button.appendChild(icon.cloneNode(true));
      const labelSpan = document.createElement("span");
      labelSpan.textContent = SHORT_LABELS[key] || label;
      button.appendChild(labelSpan);
      button.addEventListener("click", () => {
        const liveItem = sidebarItems().find((candidate, candidateIndex) => itemKey(candidate, candidateIndex) === key);
        if (liveItem) liveItem.click();
      });
      if (key === "favorites") bar.insertBefore(button, tools);
      else toolsMenu.appendChild(button);
    });

    // The FPS counter is set in Settings > Performance counter (Off / On / On + details).

    // The agent (Jett / Neon) is picked in game now: press N in a round (agent-picker.js).

    // Panels from player-tools.js.
    for (const [label, title, icon, toolMethod] of [
      ["Sensitivity Finder", "Guided blind sensitivity calibration (VALORANT-exact)", FINDER_ICON, "openFinder"],
      ["Aim Analysis", "Directional miss map, spare shots and per-kill aim paths", ANALYSIS_ICON, "openAnalysis"],
      ["Sens tools", "Sensitivity tools: eDPI, cm/360 and converter from other games", SENS_ICON, "openSens"],
      ["Backups", "Back up, restore, export or import your training data", BACKUP_ICON, "openBackups"],
    ]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "es-bar-btn";
      button.title = title;
      button.innerHTML = icon;
      const labelSpan = document.createElement("span");
      labelSpan.textContent = label;
      button.appendChild(labelSpan);
      button.addEventListener("click", () => window.__aimTools?.[toolMethod]());
      toolsMenu.appendChild(button);
    }

    // Check for updates (release-updates-ui.js), in the installed and portable apps.
    if (window.__aimDesktop?.updates) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "es-bar-btn es-bar-updates";
      button.title = "Check for updates";
      button.innerHTML = UPDATE_ICON;
      const labelSpan = document.createElement("span");
      labelSpan.textContent = "Updates";
      button.appendChild(labelSpan);
      button.addEventListener("click", () => window.__aimReleaseUpdates?.open());
      bar.insertBefore(button, tools);
    }

    window.__aimFinder?.updateLobbyButton?.();

    // quick-start-removed-v1 (user, 14 Nov 2026): no Quick start button in the top bar.
    if (false && quickStart) {
      const quickStartName = quickStart.querySelector("em")?.textContent.trim() || "";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "es-bar-quick";
      button.title = quickStartName ? `Quick start: ${quickStartName}` : "Quick start";
      button.innerHTML = PLAY_ICON;
      const labelSpan = document.createElement("span");
      labelSpan.textContent = "Quick start";
      button.appendChild(labelSpan);
      button.addEventListener("click", () => document.querySelector(".hall-rail-quick")?.click());
      bar.appendChild(button);
    }
  }

  // Use native wheel scrolling and the active tab fill for direct feedback.

  let syncQueued = false;
  // Only page changes that touch the lobby bar, sidebar or bottom bar matter. The results screen
  // animates every frame (score count-up, chart); without this filter each frame ran syncBar(),
  // whose getComputedStyle forces a full style recalculation (65-180 ms UI freezes after a round).
  const BAR_PARTS = ".hall-rail, .hall-topnav, .hall-bottombar";
  const touchesBar = (node) => node && node.nodeType === 1 && (node === document.body || node === document.documentElement || node.closest?.(BAR_PARTS) || node.matches?.(BAR_PARTS) || node.querySelector?.(BAR_PARTS));
  const relevant = (records) => !records.length || records.some((r) => touchesBar(r.target.nodeType === 1 ? r.target : r.target.parentElement) && (r.type !== "childList" || r.target.closest?.(BAR_PARTS) || [...r.addedNodes, ...r.removedNodes].some(touchesBar)));
  window.__aimWatchPage((records) => {
    if (!relevant(records)) return;
    if (syncQueued) return;
    syncQueued = true;
    requestAnimationFrame(() => {
      syncQueued = false;
      // syncBar() forces a full style recalculation (130+ ms in a round) and the bar is hidden
      // then. The training class leaving the body wakes this watcher to catch up.
      if (document.body.classList.contains("al-training-active")) return;
      syncBar();
    });
  }, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  syncBar();

  // topbar-fit-v1: on narrow windows the tab strip scrolls sideways (theme-esports.css). The mouse wheel
  // scrolls it, and the selected tab is brought into view when it changes. Does nothing while it all fits.
  document.addEventListener("wheel", (event) => {
    const tabs = event.target.closest?.(".hall-topnav .hall-tabs");
    if (!tabs || tabs.scrollWidth <= tabs.clientWidth || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    tabs.scrollLeft += event.deltaY;
    event.preventDefault();
  }, { passive: false });
  document.addEventListener("click", (event) => {
    const tab = event.target.closest?.(".hall-topnav .hall-tab");
    const tabs = tab?.parentElement;
    if (!tabs || tabs.scrollWidth <= tabs.clientWidth) return;
    requestAnimationFrame(() => tab.scrollIntoView({ block: "nearest", inline: "nearest" }));
  });
  // Fade the edge that has hidden tabs. Only on resize / scroll of the strip, never per frame.
  let fadeTabs = null;
  const markTabs = () => {
    if (!fadeTabs?.isConnected) return;
    const more = fadeTabs.scrollWidth - fadeTabs.clientWidth;
    fadeTabs.classList.toggle("es-more-left", more > 1 && fadeTabs.scrollLeft > 1);
    fadeTabs.classList.toggle("es-more-right", more > 1 && fadeTabs.scrollLeft < more - 1);
  };
  const tabsObserver = new ResizeObserver(markTabs);
  const watchTabs = () => {
    const tabs = document.querySelector(".hall-topnav .hall-tabs");
    if (!tabs || tabs === fadeTabs) return;
    fadeTabs?.removeEventListener("scroll", markTabs);
    tabsObserver.disconnect();
    fadeTabs = tabs;
    tabs.addEventListener("scroll", markTabs, { passive: true });
    tabsObserver.observe(tabs);
    for (const tab of tabs.children) tabsObserver.observe(tab); // a translated label changes a tab's width
    markTabs();
  };
  window.__aimWatchPage(() => { if (!fadeTabs?.isConnected) watchTabs(); }, { childList: true, subtree: true });
  watchTabs();
})();
