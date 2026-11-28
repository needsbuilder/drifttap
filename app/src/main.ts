import { createApi } from "./api";
import { API_BASE, TOKEN_KEY } from "./config";
import { createBrowserPort } from "./glasses/browserPort";
import { Display } from "./glasses/display";
import type { GlassesPort } from "./glasses/port";
import { mountPhonePage } from "./phone/page";
import { renderView } from "./render/screens";
import { MENU_ITEMS, Store } from "./store";

/** The Even app and the simulator inject the Flutter bridge shortly after load. */
async function hasEvenHost(timeoutMs = 2500): Promise<boolean> {
  const present = () => typeof (window as unknown as { flutter_inappwebview?: unknown }).flutter_inappwebview !== "undefined";
  const start = Date.now();
  while (!present()) {
    if (Date.now() - start > timeoutMs) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

async function createPort(): Promise<GlassesPort> {
  if (await hasEvenHost()) {
    const { createEvenPort } = await import("./glasses/evenPort");
    return createEvenPort();
  }
  return createBrowserPort(document.getElementById("preview") as HTMLElement);
}

async function boot(): Promise<void> {
  const port = await createPort();

  // The session token is the only credential the client keeps. It is cached in
  // memory so API calls stay synchronous about auth.
  let token = await port.storageGet(TOKEN_KEY);
  if (import.meta.env.DEV) {
    // Dev only: ?token=<value> presets the session, ?token= clears it.
    const preset = new URLSearchParams(location.search).get("token");
    if (preset !== null) {
      token = preset || null;
      await port.storageSet(TOKEN_KEY, token);
    }
  }
  const tokenStore = {
    get: () => token,
    set: (next: string | null) => {
      token = next;
      void port.storageSet(TOKEN_KEY, next);
    },
  };

  const api = createApi(API_BASE, tokenStore.get);
  const store = new Store({ api, token: tokenStore, exit: () => void port.exit() });
  const display = new Display(port, MENU_ITEMS);

  store.subscribe((view) => display.show(renderView(view, store.time())));
  port.onInput((input) => store.input(input));
  mountPhonePage(store, api);

  if (import.meta.env.DEV && new URLSearchParams(location.search).has("ramp")) {
    // Dev only: 16-step brightness ramp to calibrate grey levels on a device.
    const { renderRamp } = await import("./render/ramp");
    display.show(renderRamp());
    return;
  }

  display.show(renderView(store.view, store.time()));
  await store.start();
}

void boot();
