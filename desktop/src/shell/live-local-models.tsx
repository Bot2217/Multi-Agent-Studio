import * as Dialog from "@radix-ui/react-dialog";
import { LiveOllamaRuntime } from "./live-ollama-runtime";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { Field } from "../components/ui/field";
import { Status } from "../components/ui/status";
import type { LocalModelStatus } from "../contract/ulei-contract-v1";
import type { Messages } from "../locales";
import type {
  LiveEngine,
  LocalCatalogueItem,
  TransferAction,
} from "./live-engine";
import { modelLabels } from "./local-models";

function transferActive(state: LocalModelStatus["state"]) {
  return state === "downloading" || state === "paused";
}

function settled(action: TransferAction, state?: LocalModelStatus["state"]) {
  if (action === "pause") return state !== "downloading";
  if (action === "cancel") return !state || !transferActive(state);
  return true;
}

export function EngineLocalModels({
  engine,
  t,
  locale,
}: {
  engine: LiveEngine;
  t: Messages;
  locale: string;
}) {
  const [models, setModels] = useState<LocalModelStatus[] | null>(null);
  const [statusError, setStatusError] = useState(false);
  const [catalogue, setCatalogue] = useState<LocalCatalogueItem[]>([]);
  const [catalogueError, setCatalogueError] = useState(false);
  const [cataloguePending, setCataloguePending] = useState(true);
  const [query, setQuery] = useState("");
  const [fits, setFits] = useState(false);
  const [selection, setSelection] = useState("");
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState<Record<string, TransferAction>>({});
  const [deleting, setDeleting] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);
  const operations = useRef(new Map<string, TransferAction>());
  const readId = useRef(0);
  const catalogId = useId();
  const isPending = (name: string) =>
    Object.prototype.hasOwnProperty.call(pending, name);
  const selected =
    catalogue.find(({ name }) => name === selection) ?? catalogue[0];
  const selectedState = models?.find(
    ({ name }) => name === selected?.name,
  )?.state;
  const needsPolling =
    models?.some(({ state }) => state === "downloading") ||
    Object.keys(pending).length > 0;
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const size = (bytes: number) =>
    `${number.format(bytes / 1024 ** 3)} ${t.gib}`;

  const refresh = useCallback(async () => {
    const id = ++readId.current;
    try {
      const items = await engine.localModels();
      if (id !== readId.current) return;
      setModels(items);
      setStatusError(false);
      setPending((current) =>
        Object.fromEntries(
          Object.entries(current).filter(
            ([name, action]) =>
              operations.current.has(name) ||
              !settled(action, items.find((item) => item.name === name)?.state),
          ),
        ),
      );
    } catch {
      if (id === readId.current) setStatusError(true);
    }
  }, [engine]);

  useEffect(() => {
    void refresh();
    return () => {
      readId.current += 1;
    };
  }, [refresh]);

  useEffect(() => {
    if (!needsPolling) return;
    // Schedule after each response so a slow request never overlaps itself.
    let stopped = false;
    let timer: number;
    function schedule() {
      timer = window.setTimeout(async () => {
        if (operations.current.size === 0) await refresh();
        if (!stopped) schedule();
      }, 1000);
    }
    schedule();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [needsPolling, refresh]);

  useEffect(() => {
    let expired = false;
    setCataloguePending(true);
    setCatalogueError(false);
    const timer = window.setTimeout(() => {
      void engine
        .modelCatalogue(query.trim(), fits)
        .then((items) => {
          if (!expired) setCatalogue(items);
        })
        .catch(() => {
          if (!expired) setCatalogueError(true);
        })
        .finally(() => {
          if (!expired) setCataloguePending(false);
        });
    }, 180);
    return () => {
      expired = true;
      window.clearTimeout(timer);
    };
  }, [engine, query, fits, revision]);

  async function transfer(name: string, action: TransferAction) {
    if (operations.current.has(name) || isPending(name)) return;
    operations.current.set(name, action);
    setPending((current) => ({ ...current, [name]: action }));
    setTransferError(null);
    readId.current += 1;
    try {
      const result = await engine.transferModel(name, action);
      readId.current += 1;
      setModels((current) => [
        ...(current ?? []).filter((item) => item.name !== name),
        result,
      ]);
      if (settled(action, result.state)) {
        setPending(({ [name]: _action, ...other }) => other);
      }
    } catch {
      setTransferError(name);
      setPending(({ [name]: _action, ...other }) => other);
    } finally {
      operations.current.delete(name);
      if (operations.current.size === 0) void refresh();
    }
  }

  function refreshScreen() {
    if (operations.current.size === 0) void refresh();
    setCataloguePending(true);
    setRevision((value) => value + 1);
  }

  async function removeModel() {
    if (!deleting || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await engine.deleteModel(deleting);
      setDeleting(null);
      void refresh();
    } catch {
      setTransferError(deleting);
      setDeleting(null);
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div className="local-grid">
      <LiveOllamaRuntime
        t={t}
        engine={engine}
        revision={revision}
        refreshModels={() => void refresh()}
      />
      <div className="local-runtime studio-actions">
        <Button variant="secondary" onClick={refreshScreen}>
          {t.refreshLive}
        </Button>
      </div>
      {transferError && (
        <p className="local-runtime text-danger" role="alert">
          {t.transferError} <code>{transferError}</code>
        </p>
      )}
      <section className="studio-card local-catalogue">
        <h2>{t.catalogLabel}</h2>
        <Field
          label={t.modelSearch}
          type="search"
          value={query}
          onChange={(event) => {
            setCataloguePending(true);
            setQuery(event.target.value);
          }}
        />
        <label className="studio-check">
          <input
            type="checkbox"
            checked={fits}
            onChange={(event) => {
              setCataloguePending(true);
              setFits(event.target.checked);
            }}
          />
          {t.onlyFittingModels}
        </label>
        {cataloguePending ? (
          <p role="status">{t.loadingCatalogue}</p>
        ) : catalogueError ? (
          <p role="alert">{t.catalogueLoadError}</p>
        ) : !selected ? (
          <p role="status">{t.noResults}</p>
        ) : (
          <>
            <label htmlFor={catalogId} className="studio-select">
              {t.modelLabel}
            </label>
            <select
              id={catalogId}
              value={selected.name}
              onChange={(event) => setSelection(event.target.value)}
            >
              {catalogue.map((item) => (
                <option key={item.name} value={item.name}>
                  {item.name} · {size(item.size_bytes)}
                </option>
              ))}
            </select>
            <div className="local-actions">
              {selected.quant && (
                <p>
                  <code>{selected.quant}</code> · {t.memory}{" "}
                  {size(selected.ram_bytes)}
                </p>
              )}
              {!selected.disk_ok || !selected.ram_ok || !selected.vram_ok ? (
                <p role="status">
                  {selected.message ||
                    (!selected.disk_ok ? t.diskLimit : t.memoryLimit)}
                </p>
              ) : null}
              <Button
                variant={
                  !selected.ram_ok || !selected.vram_ok
                    ? "secondary"
                    : "primary"
                }
                disabled={
                  models === null ||
                  statusError ||
                  !selected.disk_ok ||
                  isPending(selected.name) ||
                  (!!selectedState &&
                    selectedState !== "missing" &&
                    selectedState !== "error")
                }
                onClick={() => void transfer(selected.name, "pull")}
              >
                {!selected.ram_ok || !selected.vram_ok
                  ? t.downloadAnyway
                  : t.modelDownload}
              </Button>
            </div>
          </>
        )}
      </section>
      <section className="studio-card local-installed">
        <h2>{t.liveModelStatus}</h2>
        {statusError && <p role="alert">{t.engineDown}</p>}
        {models === null ? (
          !statusError && <p role="status">{t.connectingEngine}</p>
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
                          : model.state === "downloading"
                            ? "running"
                            : "idle"
                    }
                  >
                    {t[modelLabels[model.state]]}
                  </Status>
                </div>
                {model.message && <p>{model.message}</p>}
                {isPending(model.name) && (
                  <p role="status">{t.transferPending}</p>
                )}
                {(model.state === "installed" || model.state === "running") && (
                  <Button
                    variant="quiet"
                    onClick={() => setDeleting(model.name)}
                  >
                    {t.remove}
                  </Button>
                )}
                {transferActive(model.state) && (
                  <>
                    <progress
                      aria-label={model.name}
                      max={1}
                      value={model.progress ?? undefined}
                    />
                    {model.total ? (
                      <p>
                        {size(model.completed ?? 0)} / {size(model.total)}
                      </p>
                    ) : null}
                    <div className="studio-actions">
                      <Button
                        variant="secondary"
                        disabled={isPending(model.name)}
                        onClick={() =>
                          void transfer(
                            model.name,
                            model.state === "paused" ? "resume" : "pause",
                          )
                        }
                      >
                        {model.state === "paused" ? t.resume : t.pause}
                      </Button>
                      <Button
                        variant="quiet"
                        disabled={isPending(model.name)}
                        onClick={() => void transfer(model.name, "cancel")}
                      >
                        {t.cancel}
                      </Button>
                    </div>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      <Dialog.Root
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !deleteBusy) setDeleting(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="studio-overlay" />
          <Dialog.Content className="studio-dialog">
            <Dialog.Title>{t.confirmRemove}</Dialog.Title>
            <Dialog.Description>
              {t.removeNote} <code>{deleting}</code>
            </Dialog.Description>
            <div className="studio-actions">
              <Dialog.Close asChild>
                <Button variant="secondary" disabled={deleteBusy}>
                  {t.cancel}
                </Button>
              </Dialog.Close>
              <Button
                variant="danger"
                disabled={deleteBusy}
                onClick={() => void removeModel()}
              >
                {t.remove}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
