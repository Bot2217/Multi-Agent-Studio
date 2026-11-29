import { Status } from "../components/ui/status";
import type { Messages } from "../locales";
import type { Inventory } from "./live-engine";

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
