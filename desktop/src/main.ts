import { invoke, isTauri } from "@tauri-apps/api/core";

async function mountExperimentalStudio() {
  if (!isTauri()) return;
  const config = await invoke<{ locale: "ru" | "en" } | null>("studio_config");
  if (!config) return;
  const { mount } = await import("./mount-studio");
  mount(config.locale);
}

void mountExperimentalStudio().catch(() => {
  const status = document.getElementById("status");
  if (status) status.textContent = "Не удалось открыть новое окно.";
});
