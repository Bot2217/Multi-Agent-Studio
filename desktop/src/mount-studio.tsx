import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./foundation.css";
import { createRoot } from "react-dom/client";
import type { Locale } from "./locales";
import { tauriEngine } from "./shell/live-engine";
import { Studio } from "./shell/studio";

export function mount(locale: Locale) {
  document.body.classList.remove("splash");
  document.body.replaceChildren();
  document.body.style.margin = "0";
  const root = document.createElement("div");
  document.body.append(root);
  createRoot(root).render(
    <Studio initialLocale={locale} liveEngine={tauriEngine} />,
  );
}
