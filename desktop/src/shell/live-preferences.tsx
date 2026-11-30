import { useState, type FormEvent, type ReactNode } from "react";
import { Button } from "../components/ui/button";
import { Field } from "../components/ui/field";
import type { Messages } from "../locales";
import type { LiveEngine, Preferences } from "./live-engine";

const providers = {
  GOOGLE_API_KEY: "Google",
  OPENROUTER_API_KEY: "OpenRouter",
  OPENAI_API_KEY: "OpenAI",
  ANTHROPIC_API_KEY: "Anthropic",
  DEEPSEEK_API_KEY: "DeepSeek",
  GROQ_API_KEY: "Groq",
  XAI_API_KEY: "xAI",
  MISTRAL_API_KEY: "Mistral",
  CEREBRAS_API_KEY: "Cerebras",
} as const;

export function LivePreferences({
  t,
  engine,
  appearance,
  preferences,
  keys,
  save,
  updateKeys,
  failed,
  retry,
  supplemental,
}: {
  t: Messages;
  engine: LiveEngine;
  appearance: ReactNode;
  preferences: Preferences | null;
  keys: Record<string, boolean> | null;
  save: (values: Partial<Preferences>) => Promise<boolean>;
  updateKeys: (name: string, present: boolean) => void;
  failed: boolean;
  retry: () => void;
  supplemental?: ReactNode;
}) {
  const [keyName, setKeyName] = useState<string>("GOOGLE_API_KEY");
  const [key, setKey] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyState, setKeyState] = useState<"saved" | "failed" | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState(false);
  const [settingsState, setSettingsState] = useState<"saved" | "failed" | null>(
    null,
  );
  const [settingsBusy, setSettingsBusy] = useState(false);

  async function changeKey(value: string) {
    if (keyBusy) return;
    setKeyBusy(true);
    setKeyState(null);
    try {
      const result = await engine.saveProviderKey(keyName, value);
      updateKeys(keyName, result.present);
      setKey("");
      setPendingRemoval(false);
      setKeyState("saved");
    } catch {
      setKeyState("failed");
    } finally {
      setKeyBusy(false);
    }
  }

  async function saveLaunch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setSettingsBusy(true);
    const ok = await save({
      max_steps: Number(values.get("max_steps")),
      shell_timeout: Number(values.get("shell_timeout")),
      keep_awake: values.has("keep_awake"),
      keep_display: values.has("keep_display"),
      ollama_base: String(values.get("ollama_base")).trim(),
      ollama_models_dir: String(values.get("ollama_models_dir")).trim(),
    });
    setSettingsState(ok ? "saved" : "failed");
    setSettingsBusy(false);
  }

  return (
    <div className="studio-section-stack">
      {appearance}
      {failed && (
        <div className="studio-notice" role="alert">
          <p>{t.saveSettingsError}</p>
          <Button variant="secondary" onClick={retry}>
            {t.retry}
          </Button>
        </div>
      )}
      <section className="studio-card studio-section-stack">
        <h2>{t.apiKeys}</h2>
        <p>{t.liveKeysHint}</p>
        <form
          className="studio-section-stack"
          onSubmit={(event) => {
            event.preventDefault();
            if (key.trim()) void changeKey(key.trim());
          }}
        >
          <label className="studio-select">
            {t.provider}
            <select
              aria-label={t.provider}
              value={keyName}
              disabled={keyBusy}
              onChange={(event) => {
                setKeyName(event.target.value);
                setKey("");
                setKeyState(null);
                setPendingRemoval(false);
              }}
            >
              {Object.entries(providers).map(([name, label]) => (
                <option key={name} value={name}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {keys && (
            <p role="status">{keys[keyName] ? t.runKeyReady : t.noKeyRole}</p>
          )}
          <Field
            label={t.providerKey}
            type="password"
            autoComplete="new-password"
            value={key}
            disabled={keyBusy}
            onChange={(event) => setKey(event.target.value)}
          />
          <div className="studio-actions">
            {keys?.[keyName] && (
              <Button
                variant="quiet"
                disabled={keyBusy}
                onClick={() => setPendingRemoval(true)}
              >
                {t.removeKey}
              </Button>
            )}
            <Button type="submit" disabled={keyBusy || !key.trim()}>
              {t.saveKeys}
            </Button>
          </div>
          {pendingRemoval && (
            <div className="studio-notice">
              <p>{t.confirmRemoveKey}</p>
              <Button variant="quiet" onClick={() => setPendingRemoval(false)}>
                {t.cancel}
              </Button>
              <Button
                variant="danger"
                disabled={keyBusy}
                onClick={() => void changeKey("")}
              >
                {t.removeKey}
              </Button>
            </div>
          )}
          {keyState && (
            <p role={keyState === "failed" ? "alert" : "status"}>
              {keyState === "saved" ? t.settingsSaved : t.saveSettingsError}
            </p>
          )}
        </form>
      </section>

      <section className="studio-card studio-section-stack">
        <h2>{t.runScreen}</h2>
        {preferences && (
          <form
            className="studio-section-stack"
            onSubmit={saveLaunch}
            key={JSON.stringify([
              preferences.max_steps,
              preferences.shell_timeout,
              preferences.keep_awake,
              preferences.keep_display,
            ])}
          >
            <div className="studio-form-options">
              <Field
                label={t.maxSteps}
                name="max_steps"
                type="number"
                min={5}
                max={80}
                defaultValue={preferences.max_steps}
                required
              />
              <Field
                label={t.shellTimeout}
                name="shell_timeout"
                type="number"
                min={10}
                max={300}
                defaultValue={preferences.shell_timeout}
                required
              />
            </div>
            <div className="studio-form-options">
              <Field
                label={t.ollamaAddress}
                type="url"
                name="ollama_base"
                defaultValue={preferences.ollama_base}
                required
              />
              <Field
                label={t.ollamaFolder}
                name="ollama_models_dir"
                defaultValue={preferences.ollama_models_dir}
              />
            </div>
            <p>{t.ollamaRestart}</p>
            <label className="studio-check">
              <input
                name="keep_awake"
                type="checkbox"
                defaultChecked={preferences.keep_awake}
              />
              {t.keepAwake}
            </label>
            <label className="studio-check">
              <input
                name="keep_display"
                type="checkbox"
                defaultChecked={preferences.keep_display}
              />
              {t.keepDisplay}
            </label>
            <Button type="submit" disabled={settingsBusy}>
              {t.saveSettings}
            </Button>
          </form>
        )}
        {settingsState && (
          <p role={settingsState === "failed" ? "alert" : "status"}>
            {settingsState === "saved" ? t.settingsSaved : t.saveSettingsError}
          </p>
        )}
      </section>
      {supplemental}
      <section className="studio-card studio-section-stack">
        <h2>{t.helpTitle}</h2>
        <p>{t.helpStart}</p>
        <p>{t.helpLocal}</p>
        <p>{t.helpFiles}</p>
      </section>
    </div>
  );
}
