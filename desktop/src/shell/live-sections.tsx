import { useState, type FormEvent } from "react";
import { Button } from "../components/ui/button";
import { Field } from "../components/ui/field";
import type { Agent } from "../contract/ulei-contract-v1";
import type { Messages } from "../locales";
import type { Inventory, LiveEngine, RoleChanges } from "./live-engine";
import data from "./fixtures/studio-data.json";

function RoleEditor({
  engine,
  agent,
  t,
  localModels,
  refresh,
}: {
  engine: LiveEngine;
  agent: Agent;
  t: Messages;
  localModels: string[];
  refresh: () => Promise<boolean>;
}) {
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<"saved" | "failed" | null>(null);
  const models = new Map(
    data.models
      .filter(({ litellm }) => !!litellm)
      .map(({ litellm, name }) => [litellm!, name]),
  );
  for (const model of localModels) models.set(`ollama_chat/${model}`, model);
  if (!models.has(agent.model)) models.set(agent.model, agent.model);

  async function save(changes: RoleChanges) {
    if (saving) return;
    setSaving(true);
    try {
      await engine.saveRole(agent.id, changes);
      setResult((await refresh()) ? "saved" : "failed");
    } catch {
      setResult("failed");
    } finally {
      setSaving(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void save({
      enabled: form.has("enabled"),
      model: String(form.get("model")),
      temperature: Number(form.get("temperature")),
    });
  }

  return (
    <section className="studio-card studio-section-stack">
      <h2>{agent.name}</h2>
      {agent.description && <p>{agent.description}</p>}
      <form
        className="studio-section-stack"
        onSubmit={submit}
        key={`${agent.model}-${agent.temperature}-${agent.enabled}`}
      >
        <label className="studio-check">
          <input
            name="enabled"
            type="checkbox"
            defaultChecked={agent.enabled !== false}
          />
          {t.enabledRole}
        </label>
        <div className="studio-form-options">
          <label className="studio-select">
            {t.modelLabel}
            <select name="model" defaultValue={agent.model}>
              {[...models].map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <Field
            label={t.temperature}
            name="temperature"
            type="number"
            min={0}
            max={2}
            step={0.1}
            defaultValue={agent.temperature ?? 0.2}
            hint={t.temperatureHelp}
            required
          />
        </div>
        <div className="studio-actions">
          <Button
            variant="quiet"
            disabled={saving}
            onClick={() =>
              void save({ model: null, temperature: null, enabled: null })
            }
          >
            {t.resetDefaults}
          </Button>
          <Button type="submit" disabled={saving}>
            {t.saveSettings}
          </Button>
        </div>
      </form>
      {result && (
        <p role={result === "failed" ? "alert" : "status"}>
          {result === "saved" ? t.settingsSaved : t.saveSettingsError}
        </p>
      )}
    </section>
  );
}

export function EngineRoles({
  inventory,
  engine,
  refresh,
  t,
  localModels,
}: {
  inventory: Inventory | null;
  engine: LiveEngine;
  refresh: () => Promise<boolean>;
  t: Messages;
  localModels: string[];
}) {
  return (
    <div className="studio-section-stack">
      {!inventory ? (
        <p role="status">{t.engineDown}</p>
      ) : !inventory.agents.length ? (
        <p>{t.agentsEmpty}</p>
      ) : (
        inventory.agents.map((agent) => (
          <RoleEditor
            key={agent.id}
            {...{ engine, agent, t, localModels, refresh }}
          />
        ))
      )}
    </div>
  );
}
