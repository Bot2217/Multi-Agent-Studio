import { Channel, invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Catalogue } from "./studio-sections";
import { emptyRun, receiveEvent } from "../contract/run-state";
import type {
  Agent,
  LocalModelStatus,
  Swarm,
  Task,
} from "../contract/ulei-contract-v1";

export type TaskInput = Pick<Task, "text" | "pipeline" | "workspace">;
export type Inventory = { agents: Agent[]; swarms: Swarm[] };
export type TransferAction = "pull" | "pause" | "resume" | "cancel";
export type LocalCatalogueItem = {
  name: string;
  title: string;
  summary: string;
  quant: string;
  size_bytes: number;
  ram_bytes: number;
  vram_bytes: number;
  disk_ok: boolean;
  ram_ok: boolean;
  vram_ok: boolean;
  message: string;
};
type TaskOperation = { operation: "start" | "cancel"; id: string };

export type OllamaAction = "install" | "cancel" | "start";
export type OllamaStatus = {
  runtime: {
    running: boolean;
    external: boolean;
    binary: string;
    error: string;
    gpu_note: string;
  };
  installation: {
    state: "idle" | "installing" | "error";
    completed: number;
    total: number;
    message: string;
  };
  disk_bytes: number;
  ram_bytes: number | null;
  log: string;
};
export type ProjectListing = {
  entries: Array<{ name: string; directory: boolean }>;
  truncated: boolean;
};
export type ProjectPreview = { text: string; truncated: boolean };

export type McpServer = { name: string; transport: string; url: string };
export type SshInput = {
  host: string;
  username: string;
  key_path: string;
  port: number;
  command: string;
};

export type Preferences = {
  theme: "auto" | "dark" | "light";
  palette: "graphite" | "warm";
  language: "auto" | "ru" | "en";
  max_steps: number;
  shell_timeout: number;
  keep_awake: boolean;
  keep_display: boolean;
  onboarding_seen: boolean;
  workspace_path: string;
  ollama_base: string;
  ollama_models_dir: string;
};
export type RoleChanges = {
  enabled?: boolean | null;
  model?: string | null;
  temperature?: number | null;
};

export interface LiveEngine {
  inventory(): Promise<Inventory>;
  providerCatalogue(): Promise<Catalogue>;
  checkUpdate(): Promise<string | null>;
  installUpdate(version: string): Promise<void>;
  preferences(): Promise<Preferences>;
  savePreferences(changes: Partial<Preferences>): Promise<Preferences>;
  saveRole(name: string, changes: RoleChanges): Promise<unknown>;
  checkSsh(input: SshInput): Promise<{ output: string }>;
  mcpServers(): Promise<McpServer[]>;
  saveMcp(input: { name: string; url: string }): Promise<unknown>;
  checkMcp(name: string): Promise<{ tools: string[] }>;
  removeMcp(name: string): Promise<unknown>;
  providerKeys(): Promise<Record<string, boolean>>;
  saveProviderKey(name: string, value: string): Promise<{ present: boolean }>;
  pickProject(): Promise<string | null>;
  listProject(path: string): Promise<ProjectListing>;
  readProject(path: string): Promise<ProjectPreview>;
  localModels(): Promise<LocalModelStatus[]>;
  ollamaStatus(): Promise<OllamaStatus>;
  controlOllama(action: OllamaAction): Promise<unknown>;
  deleteModel(name: string): Promise<unknown>;
  modelCatalogue(query: string, fits: boolean): Promise<LocalCatalogueItem[]>;
  transferModel(
    name: string,
    action: TransferAction,
  ): Promise<LocalModelStatus>;
  create(input: TaskInput): Promise<Task>;
  start(id: string): Promise<unknown>;
  cancel(id: string): Promise<unknown>;
  events(id: string, onFrame: (frame: unknown) => void): Promise<void>;
}

function taskOperation(operation: TaskOperation["operation"], id: string) {
  return invoke("studio_request", { request: { operation, id } });
}

export const tauriEngine: LiveEngine = {
  providerCatalogue: () =>
    invoke("studio_request", { request: { operation: "provider_catalogue" } }),
  checkUpdate: () => invoke("studio_check_update"),
  installUpdate: (version) => invoke("studio_install_update", { version }),
  preferences: () =>
    invoke("studio_request", { request: { operation: "preferences" } }),
  savePreferences: (changes) =>
    invoke("studio_request", {
      request: { operation: "save_preferences", changes },
    }),
  saveRole: (name, changes) =>
    invoke("studio_request", {
      request: { operation: "save_role", name, changes },
    }),
  checkSsh: (input) =>
    invoke("studio_request", { request: { operation: "ssh_check", input } }),
  mcpServers: () =>
    invoke("studio_request", { request: { operation: "mcp_servers" } }),
  saveMcp: (input) =>
    invoke("studio_request", { request: { operation: "save_mcp", input } }),
  checkMcp: (name) =>
    invoke("studio_request", { request: { operation: "check_mcp", name } }),
  removeMcp: (name) =>
    invoke("studio_request", { request: { operation: "remove_mcp", name } }),
  providerKeys: () =>
    invoke("studio_request", { request: { operation: "provider_keys" } }),
  saveProviderKey: (name, value) =>
    invoke("studio_request", {
      request: { operation: "save_provider_key", name, value },
    }),
  pickProject: () => invoke("studio_pick_project"),
  listProject: (path) => invoke("studio_list_project", { path }),
  readProject: (path) => invoke("studio_read_project", { path }),
  inventory: () =>
    invoke("studio_request", { request: { operation: "inventory" } }),
  ollamaStatus: () =>
    invoke("studio_request", { request: { operation: "ollama_status" } }),
  controlOllama: (action) =>
    invoke("studio_request", {
      request: { operation: "ollama_control", action },
    }),
  deleteModel: (name) =>
    invoke("studio_request", { request: { operation: "delete_model", name } }),
  localModels: () =>
    invoke("studio_request", { request: { operation: "local_models" } }),
  modelCatalogue: (query, fits) =>
    invoke("studio_request", {
      request: { operation: "model_catalogue", query, fits },
    }),
  transferModel: (name, action) =>
    invoke("studio_request", {
      request: { operation: "model_transfer", name, action },
    }),
  create: (input) =>
    invoke("studio_request", { request: { operation: "create", input } }),
  start: (id) => taskOperation("start", id),
  cancel: (id) => taskOperation("cancel", id),
  events: (id, onFrame) =>
    invoke("studio_events", { id, frames: new Channel(onFrame) }),
};

type ActiveRun = {
  id?: string;
  started: boolean;
  stopRequested: boolean;
  cancelling: boolean;
};

export function useLiveEngine(engine?: LiveEngine) {
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [checked, setChecked] = useState(false);
  const [online, setOnline] = useState(false);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [progress, setProgress] = useState(emptyRun);
  const [error, setError] = useState<"request" | "workspace" | null>(null);
  const active = useRef<ActiveRun | null>(null);
  const readyRequest = useRef(0);

  const refresh = useCallback(async () => {
    if (!engine) return false;
    const request = ++readyRequest.current;
    try {
      const result = await engine.inventory();
      if (request !== readyRequest.current) return false;
      setInventory(result);
      setOnline(true);
      setChecked(true);
      return true;
    } catch {
      if (request === readyRequest.current) {
        setOnline(false);
        setChecked(true);
      }
      return false;
    }
  }, [engine]);

  useEffect(() => {
    if (!engine) return;
    let disposed = false;
    let timer: number | undefined;
    async function waitForEngine(attempt: number) {
      const available = await refresh();
      if (!available && !disposed && attempt < 85) {
        timer = window.setTimeout(() => void waitForEngine(attempt + 1), 2200);
      }
    }
    void waitForEngine(1);
    return () => {
      disposed = true;
      readyRequest.current += 1;
      window.clearTimeout(timer);
    };
  }, [engine, refresh]);

  async function cancel(run: ActiveRun) {
    if (!engine || !run.started || !run.id || run.cancelling) return;
    run.cancelling = true;
    try {
      await engine.cancel(run.id);
    } catch {
      if (active.current !== run) return;
      run.cancelling = false;
      run.stopRequested = false;
      setStopping(false);
      setError("request");
    }
  }

  async function start(input: TaskInput) {
    if (!engine || !online || active.current) return;
    const run: ActiveRun = {
      started: false,
      stopRequested: false,
      cancelling: false,
    };
    active.current = run;
    setProgress(emptyRun);
    setError(null);
    setRunning(true);
    let startAttempted = false;
    try {
      const task = await engine.create(input);
      run.id = task.id;
      if (run.stopRequested) {
        setProgress({ ...emptyRun, phase: "stopped" });
        return;
      }
      startAttempted = true;
      await engine.start(task.id);
      run.started = true;
      if (run.stopRequested) void cancel(run);

      // A late subscriber receives the full run. Rebuild from the replay
      // after one transport failure to avoid showing duplicate journal lines.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let state = emptyRun;
        try {
          await engine.events(task.id, (value) => {
            if (active.current !== run) return;
            state = receiveEvent(state, value);
            setProgress(state);
          });
          if (state.phase === "idle" || state.phase === "running")
            throw Error("missing_done");
          return;
        } catch (failure) {
          if (attempt === 1) throw failure;
        }
      }
    } catch (failure) {
      setError(failure === "invalid_workspace" ? "workspace" : "request");
      setProgress((current) => ({ ...current, phase: "failed" }));
      if (startAttempted && run.id && !run.cancelling) {
        void engine.cancel(run.id).catch(() => {});
      }
    } finally {
      if (active.current === run) {
        active.current = null;
        setRunning(false);
        setStopping(false);
      }
    }
  }

  function stop() {
    const run = active.current;
    if (!run || run.stopRequested) return;
    run.stopRequested = true;
    setStopping(true);
    setError(null);
    void cancel(run);
  }

  return {
    inventory,
    checked,
    online,
    refresh,
    running,
    stopping,
    progress,
    error,
    start,
    stop,
  };
}
