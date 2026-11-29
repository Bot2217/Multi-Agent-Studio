import { useCallback, useEffect, useState } from "react";
import { Button } from "../components/ui/button";
import { Status } from "../components/ui/status";
import type { LocalModelStatus } from "../contract/ulei-contract-v1";
import type { Messages } from "../locales";
import type { Inventory, LiveEngine } from "./live-engine";
import { modelLabels } from "./local-models";

export function EngineRoles({
  inventory,
  t,
}: {
  inventory: Inventory | null;
  t: Messages;
}) {
  return (
    <section className="studio-card studio-section-stack">
      <h2>{t.rolesLabel}</h2>
      <p>{t.liveRolesNote}</p>
      {!inventory ? (
        <p role="status">{t.engineDown}</p>
      ) : !inventory.agents.length ? (
        <p>{t.agentsEmpty}</p>
      ) : (
        <ul className="local-model-list">
          {inventory.agents.map((agent) => (
            <li key={agent.id}>
              <div className="local-model-detail">
                <strong>{agent.name}</strong>
                <Status tone={agent.enabled === false ? "idle" : "done"}>
                  {agent.enabled === false ? t.disabledRole : t.enabledRole}
                </Status>
              </div>
              <code>{agent.model}</code>
              {agent.description && <p>{agent.description}</p>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function EngineLocalModels({
  engine,
  t,
}: {
  engine: LiveEngine;
  t: Messages;
}) {
  const [models, setModels] = useState<LocalModelStatus[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [request, setRequest] = useState(0);
  const refresh = useCallback(() => setRequest((value) => value + 1), []);
  useEffect(() => {
    let mounted = true;
    void engine
      .localModels()
      .then((items) => {
        if (!mounted) return;
        setModels(items);
        setFailed(false);
      })
      .catch(() => {
        if (mounted) setFailed(true);
      });
    return () => {
      mounted = false;
    };
  }, [engine, request]);

  return (
    <section className="studio-card studio-section-stack">
      <h2>{t.installedModels}</h2>
      <p>{t.liveModelsNote}</p>
      {failed ? (
        <p role="alert">{t.engineDown}</p>
      ) : models === null ? (
        <p role="status">{t.connectingEngine}</p>
      ) : !models.length ? (
        <p>{t.noInstalledModels}</p>
      ) : (
        <ul className="local-model-list">
          {models.map((model) => (
            <li key={model.name}>
              <div className="local-model-detail">
                <code>{model.name}</code>
                <Status
                  tone={
                    model.state === "error"
                      ? "error"
                      : model.state === "running"
                        ? "done"
                        : "idle"
                  }
                >
                  {t[modelLabels[model.state]]}
                </Status>
              </div>
              {model.message && <p>{model.message}</p>}
              {(model.state === "downloading" || model.state === "paused") && (
                <progress
                  aria-label={model.name}
                  max={1}
                  value={model.progress ?? undefined}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      <Button variant="secondary" onClick={refresh}>
        {t.refreshLive}
      </Button>
    </section>
  );
}
