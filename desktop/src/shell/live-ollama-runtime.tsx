import { useEffect, useState } from "react";
import { Button } from "../components/ui/button";
import { Status } from "../components/ui/status";
import type { Messages } from "../locales";
import type { LiveEngine, OllamaAction, OllamaStatus } from "./live-engine";

export function LiveOllamaRuntime({
  t,
  engine,
  revision,
  refreshModels,
}: {
  t: Messages;
  engine: LiveEngine;
  revision: number;
  refreshModels: () => void;
}) {
  const [snapshot, setSnapshot] = useState<OllamaStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState<OllamaAction | null>(null);
  const [operationFailed, setOperationFailed] = useState(false);
  const [poll, setPoll] = useState(0);

  useEffect(() => {
    let active = true;
    let timer: number;
    async function read() {
      try {
        const result = await engine.ollamaStatus();
        if (!active) return;
        setSnapshot(result);
        setFailed(false);
        if (result.installation.state === "installing")
          timer = window.setTimeout(read, 1000);
      } catch {
        if (active) setFailed(true);
      }
    }
    void read();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [engine, poll, revision]);

  async function changeRuntime(action: OllamaAction) {
    setPending(action);
    setOperationFailed(false);
    try {
      await engine.controlOllama(action);
      if (action === "start") refreshModels();
    } catch {
      setOperationFailed(true);
    } finally {
      setPending(null);
      setPoll((value) => value + 1);
    }
  }

  const runtime = snapshot?.runtime;
  const installation = snapshot?.installation;
  const installing = installation?.state === "installing";
  const label = runtime?.running
    ? runtime.external
      ? t.runtimeExternal
      : t.runtimeManaged
    : runtime?.error
      ? t.runtimePort
      : runtime?.binary
        ? t.runtimeIdle
        : t.runtimeMissing;
  return (
    <section className="studio-card local-runtime">
      <div className="studio-section-heading">
        <h2>Ollama</h2>
      </div>
      {failed ? (
        <p role="alert">{t.engineDown}</p>
      ) : runtime ? (
        <>
          <Status
            tone={runtime.error ? "error" : runtime.running ? "done" : "idle"}
          >
            {label}
          </Status>
          {runtime.running && runtime.external && (
            <p>{t.runtimeExternalNote}</p>
          )}
          <p>
            {t.diskFree} · {Math.round(snapshot!.disk_bytes / 1024 ** 3)}{" "}
            {t.gib}
            {snapshot!.ram_bytes !== null && (
              <>
                {" "}
                · {t.memory} · {Math.round(snapshot!.ram_bytes / 1024 ** 3)}{" "}
                {t.gib}
              </>
            )}
          </p>
          {runtime.gpu_note && <p>{runtime.gpu_note}</p>}
          {installation?.message && (
            <p role={installation.state === "error" ? "alert" : "status"}>
              {installation.message}
            </p>
          )}
          {installing && (
            <progress
              aria-label={t.runtimeDownloading}
              max={installation.total || 1}
              value={installation.total ? installation.completed : undefined}
            />
          )}
          <div className="studio-actions">
            {installing ? (
              <Button
                variant="secondary"
                disabled={!!pending}
                onClick={() => void changeRuntime("cancel")}
              >
                {t.cancel}
              </Button>
            ) : !runtime.binary && !runtime.running && !runtime.error ? (
              <Button
                disabled={!!pending}
                onClick={() => void changeRuntime("install")}
              >
                {t.runtimeInstall}
              </Button>
            ) : runtime.binary && !runtime.running && !runtime.error ? (
              <Button
                disabled={!!pending}
                onClick={() => void changeRuntime("start")}
              >
                {t.runtimeStart}
              </Button>
            ) : null}
          </div>
        </>
      ) : (
        <p role="status">{t.connectingEngine}</p>
      )}
      {operationFailed && <p role="alert">{t.runtimeFailed}</p>}
      <details>
        <summary>{t.logLabel}</summary>
        <div className="studio-log" role="log" aria-label={t.logLabel}>
          <p>{snapshot?.log || t.runtimeLogEmpty}</p>
        </div>
      </details>
    </section>
  );
}
