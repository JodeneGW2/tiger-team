export function nextTab(key: string, index: number, count: number): number | null {
  if (key === "ArrowRight") return (index + 1) % count;

  if (key === "ArrowLeft") return (index + count - 1) % count;

  if (key === "Home") return 0;

  if (key === "End") return count - 1;

  return null;
}

export interface AddonTabKeyEvent {
  readonly key: string;
  preventDefault(): void;
}

export interface AddonTabButton {
  readonly id: string;
  tabIndex: number;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  focus(): void;
  addEventListener(type: "click", listener: () => void): void;
  addEventListener(type: "keydown", listener: (event: AddonTabKeyEvent) => void): void;
}

export interface AddonTabPanel {
  readonly id: string;
  hidden: boolean | string;
  tabIndex: number;
  setAttribute(name: string, value: string): void;
}

export interface AddonTabList {
  hidden: boolean | string;
}

export interface AddonTabContainer {
  readonly classList: { add(name: string): void };
  querySelector(selector: string): AddonTabList | null;
  querySelectorAll(selector: string): Iterable<AddonTabButton>;
}

export interface AddonTabEnv {
  readonly document: { getElementById(id: string): AddonTabPanel | null };
  readonly window?: { addEventListener(type: "hashchange", listener: () => void): void };
  readonly history?: { replaceState(data: null, unused: string, url?: string | null): void };
  readonly location?: { readonly hash: string };
}

export interface AddonTabOptions {
  readonly syncHash?: boolean;
}

export function initAddonTabs(container: AddonTabContainer | null, env: AddonTabEnv, options: AddonTabOptions = {}): void {
  const tablist = container?.querySelector('[role="tablist"]');
  const tabs = container ? Array.from(container.querySelectorAll('[role="tab"]')) : [];
  const panels = tabs.map(tab => env.document.getElementById(tab.getAttribute("aria-controls") ?? ""));

  if (!container || !tablist || tabs.length === 0 || !panels.every(panel => panel !== null)) return;

  const syncHash = options.syncHash === true;

  const select = (index: number, focus = false, updateHash = false) => {
    tabs.forEach((tab, position) => {
      const selected = position === index;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const panel = panels[position];

      if (panel) panel.hidden = !selected;

      if (selected && focus) tab.focus();
    });

    const activePanel = panels[index];

    if (syncHash && updateHash && activePanel) env.history?.replaceState(null, "", `#${activePanel.id}`);
  };

  tabs.forEach((tab, index) => {
    const panel = panels[index];

    if (panel) {
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", tab.id);
      panel.tabIndex = 0;
    }

    tab.addEventListener("click", () => select(index, false, true));
    tab.addEventListener("keydown", event => {
      const next = nextTab(event.key, index, tabs.length);

      if (next === null) return;
      event.preventDefault();
      select(next, true, true);
    });
  });

  select(0);

  if (syncHash) {
    const fromHash = () => {
      const index = panels.findIndex(panel => panel !== null && `#${panel.id}` === (env.location?.hash ?? ""));

      if (index >= 0) select(index);
    };

    fromHash();
    env.window?.addEventListener("hashchange", fromHash);
  }

  container.classList.add("is-tabbed");
  tablist.hidden = false;
}

export function addonTabsScript(selector: string, options: AddonTabOptions = {}): string {
  const syncHash = options.syncHash === true;

  return String.raw`(() => {
  const container = document.querySelector(${JSON.stringify(selector)});
  const tablist = container?.querySelector('[role="tablist"]');
  const tabs = container ? [...container.querySelectorAll('[role="tab"]')] : [];
  const panels = tabs.map(tab => document.getElementById(tab.getAttribute("aria-controls") ?? ""));
  if (!container || !tablist || tabs.length === 0 || !panels.every(panel => panel !== null)) return;
  const syncHash = ${String(syncHash)};
  const nextTab = (key, index, count) => key === "ArrowRight" ? (index + 1) % count : key === "ArrowLeft" ? (index + count - 1) % count : key === "Home" ? 0 : key === "End" ? count - 1 : null;
  const select = (index, focus = false, updateHash = false) => {
    tabs.forEach((tab, position) => {
      const selected = position === index;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panels[position].hidden = !selected;
      if (selected && focus) tab.focus();
    });
    if (syncHash && updateHash) history.replaceState(null, "", "#" + panels[index].id);
  };
  tabs.forEach((tab, index) => {
    const panel = panels[index];
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", tab.id);
    panel.tabIndex = 0;
    tab.addEventListener("click", () => select(index, false, true));
    tab.addEventListener("keydown", event => {
      const next = nextTab(event.key, index, tabs.length);
      if (next === null) return;
      event.preventDefault();
      select(next, true, true);
    });
  });
  select(0);
  if (syncHash) {
    const fromHash = () => {
      const index = panels.findIndex(panel => "#" + panel.id === location.hash);
      if (index >= 0) select(index);
    };
    fromHash();
    window.addEventListener('hashchange', fromHash);
  }
  container.classList.add("is-tabbed");
  tablist.hidden = false;
})();`;
}
