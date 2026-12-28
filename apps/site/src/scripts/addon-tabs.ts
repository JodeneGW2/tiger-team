import { initAddonTabs } from "@tiger/ui/addon-tabs";

initAddonTabs(document.querySelector<HTMLElement>(".addon-band"), { document, window, history, location });
