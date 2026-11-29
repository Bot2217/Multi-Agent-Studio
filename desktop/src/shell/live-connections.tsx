import { ModelsScreen, type Catalogue } from "./studio-sections";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "../components/ui/button";
import { Field } from "../components/ui/field";
import type { Messages } from "../locales";
import type { LiveEngine, McpServer } from "./live-engine";

export function LiveConnections({
  t,
  engine,
}: {
  t: Messages;
  engine: LiveEngine;
}) {
  return (
    <>
      <SshCheck engine={engine} t={t} />
      <McpSettings engine={engine} t={t} />
    </>
  );
}

function SshCheck({ t, engine }: { t: Messages; engine: LiveEngine }) {
  const [checking, setChecking] = useState(false);
  const [output, setOutput] = useState<string | null>(null);
  const [error, setError] = useState(false);
  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (checking) return;
    const form = new FormData(event.currentTarget);
    setChecking(true);
    setOutput(null);
    setError(false);
    try {
      const result = await engine.checkSsh({
        host: String(form.get("host")).trim(),
        username: String(form.get("username")).trim() || "root",
        key_path: String(form.get("key_path")).trim(),
        port: Number(form.get("port")),
        command: String(form.get("command")).trim(),
      });
      setOutput(result.output);
    } catch {
      setError(true);
    } finally {
      setChecking(false);
    }
  }

  return (
    <section className="studio-card studio-section-stack">
      <h2>{t.ssh}</h2>
      <p>{t.sshHint}</p>
      <form className="studio-section-stack" onSubmit={check}>
        <div className="studio-form-options">
          <Field label={t.sshHost} name="host" required />
          <Field label={t.sshUser} name="username" defaultValue="root" />
          <Field label={t.sshKey} name="key_path" />
          <Field
            label={t.sshPort}
            name="port"
            type="number"
            min={1}
            max={65535}
            defaultValue={22}
            required
          />
        </div>
        <Field label={t.sshCommand} name="command" required />
        <Button type="submit" disabled={checking}>
          {checking ? t.sshConnecting : t.sshRun}
        </Button>
      </form>
      {error && <p role="alert">{t.sshConnectionFailed}</p>}
      {output !== null && (
        <pre className="studio-log" tabIndex={0}>
          {output}
        </pre>
      )}
    </section>
  );
}

type Check = { state: "checking" | "ready" | "error"; tools?: string[] };
function McpSettings({ t, engine }: { t: Messages; engine: LiveEngine }) {
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  const [remove, setRemove] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void engine
      .mcpServers()
      .then((items) => {
        if (active) {
          setServers(items);
          setFailed(false);
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [engine, revision]);

  async function check(name: string) {
    setChecks((current) => ({ ...current, [name]: { state: "checking" } }));
    try {
      const result = await engine.checkMcp(name);
      setChecks((current) => ({
        ...current,
        [name]: { state: "ready", tools: result.tools },
      }));
    } catch {
      setChecks((current) => ({ ...current, [name]: { state: "error" } }));
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = event.currentTarget;
    const form = new FormData(target);
    const name = String(form.get("name")).trim();
    setSaving(true);
    try {
      await engine.saveMcp({ name, url: String(form.get("url")).trim() });
      target.reset();
      setChecks(({ [name]: _old, ...remaining }) => remaining);
      setRevision((value) => value + 1);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  async function deleteServer(name: string) {
    setSaving(true);
    try {
      await engine.removeMcp(name);
      setRemove(null);
      setChecks(({ [name]: _old, ...remaining }) => remaining);
      setRevision((value) => value + 1);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="studio-card studio-section-stack">
      <h2>{t.mcpTitle}</h2>
      <form className="studio-section-stack" onSubmit={save}>
        <div className="studio-form-options">
          <Field
            label={t.mcpName}
            name="name"
            pattern="[A-Za-z0-9_](?:[A-Za-z0-9_]|-){0,79}"
            required
          />
          <Field
            label={t.mcpAddress}
            name="url"
            type="url"
            placeholder="http://127.0.0.1:7337/mcp"
            required
          />
        </div>
        <Button type="submit" disabled={saving}>
          {t.saveMcpServer}
        </Button>
      </form>
      {failed && <p role="alert">{t.mcpError}</p>}
      {servers?.length === 0 && <p>{t.mcpEmpty}</p>}
      {servers?.map((server) => {
        const current = checks[server.name];
        return (
          <article
            className="studio-card studio-section-stack"
            key={server.name}
          >
            <h3>{server.name}</h3>
            <code>{server.url || server.transport}</code>
            {current && (
              <p role="status">
                {current.state === "ready"
                  ? t.mcpReady
                  : current.state === "error"
                    ? t.mcpError
                    : t.mcpChecking}
              </p>
            )}
            {current?.tools?.length ? (
              <ul className="studio-tool-list">
                {current.tools.map((name) => (
                  <li key={name}>
                    <code>{name}</code>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="studio-actions">
              {server.transport === "http" && (
                <Button
                  variant="secondary"
                  onClick={() => void check(server.name)}
                  disabled={saving || current?.state === "checking"}
                >
                  {t.checkMcpServer}
                </Button>
              )}
              <Button
                variant="quiet"
                disabled={saving || current?.state === "checking"}
                onClick={() => setRemove(server.name)}
              >
                {t.remove}
              </Button>
            </div>
            {remove === server.name && (
              <div className="studio-notice">
                <p>{t.confirmMcpRemoval}</p>
                <Button variant="quiet" onClick={() => setRemove(null)}>
                  {t.cancel}
                </Button>
                <Button
                  variant="danger"
                  disabled={saving}
                  onClick={() => void deleteServer(server.name)}
                >
                  {t.remove}
                </Button>
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}

export function LiveProviderCatalogue({
  t,
  engine,
}: {
  t: Messages;
  engine: LiveEngine;
}) {
  const [items, setItems] = useState<Catalogue | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void engine
      .providerCatalogue()
      .then((result) => {
        if (active) {
          setItems(result);
          setFailed(false);
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [engine, revision]);
  if (items) return <ModelsScreen t={t} catalogue={items} />;
  return (
    <section className="studio-card studio-section-stack">
      <p role={failed ? "alert" : "status"}>
        {failed ? t.catalogueLoadError : t.loadingCatalogue}
      </p>
      {failed && (
        <Button
          variant="secondary"
          onClick={() => setRevision((value) => value + 1)}
        >
          {t.retry}
        </Button>
      )}
    </section>
  );
}
