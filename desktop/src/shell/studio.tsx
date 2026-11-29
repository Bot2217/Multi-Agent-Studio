import * as Dialog from "@radix-ui/react-dialog";
import {
  Bot,
  Box,
  Check,
  ChevronRight,
  FileText,
  FolderOpen,
  KeyRound,
  Laptop,
  Play,
  Settings,
  Square,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { Field } from "../components/ui/field";
import { StatePanel } from "../components/ui/state-panel";
import { Status } from "../components/ui/status";
import { getMessages, type Locale, type Messages } from "../locales";
import { emptyRun, receiveEvent } from "../contract/run-state";
import { demoEvents, modes, type DemoMode } from "./demo-run";
import { RunProgress } from "./run-timeline";
import { LocalModels, type RuntimeScenario } from "./local-models";
import {
  AgentsScreen,
  FilesScreen,
  ModelsScreen,
  roleDefaults,
  type FilesScenario,
} from "./studio-sections";
import { StudioSettings, type McpScenario } from "./studio-settings";
import { StudioCommand } from "./studio-command";
import { useLiveEngine, type LiveEngine } from "./live-engine";
import { EngineRoles } from "./live-sections";
import { EngineLocalModels } from "./live-local-models";
import { ProjectFiles } from "./live-project-files";
import { LiveConnections, LiveProviderCatalogue } from "./live-connections";
import { LivePreferences } from "./live-preferences";
import { useStudioPreferences } from "./use-studio-preferences";
import "./studio.css";
import "./studio-sections.css";
import "./local-models.css";

const providerKeys: Record<string, string> = {
  gemini: "GOOGLE_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  groq: "GROQ_API_KEY",
  xai: "XAI_API_KEY",
  mistral: "MISTRAL_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
};
const screens = [
  { id: "run", label: "runScreen", Icon: Play },
  { id: "agents", label: "agentsScreen", Icon: Bot },
  { id: "models", label: "modelsScreen", Icon: Box },
  { id: "local", label: "localScreen", Icon: Laptop },
  { id: "files", label: "filesScreen", Icon: FileText },
  { id: "settings", label: "settingsScreen", Icon: Settings },
] as const;
type Screen = (typeof screens)[number]["id"];
type Mode = "auto" | "light" | "dark";
type Palette = "graphite" | "warm";

export type StudioProps = {
  liveEngine?: LiveEngine;
  initialScreen?: Screen;
  localScenario?: RuntimeScenario;
  filesScenario?: FilesScenario;
  mcpScenario?: McpScenario;
  agentsEmpty?: boolean;
  runAvailability?: "ready" | "no-key" | "partial" | "offline";
  initialLocale?: Locale;
  initialMode?: Mode;
  initialPalette?: Palette;
  initialOnboarding?: boolean;
  engineUnavailable?: boolean;
  updateAvailable?: boolean;
};

function Brand({ name, subtitle }: { name: string; subtitle: string }) {
  return (
    <div className="studio-brand">
      <svg aria-hidden width="40" height="40" viewBox="0 0 32 32">
        <path fill="#c2f24e" d="M16 4.2 21.2 7.2v6L16 16.2 10.8 13.2v-6z" />
        <path fill="#e0a15a" d="M22.4 8.4 27.6 11.4v6l-5.2 3-5.2-3v-6z" />
        <path fill="#9be0b8" d="M9.6 8.4 14.8 11.4v6l-5.2 3-5.2-3v-6z" />
        <path fill="#eef0f4" d="M16 15.6 21.2 18.6v6L16 27.6 10.8 24.6v-6z" />
      </svg>
      <div>
        <b>{name}</b>
        <small>{subtitle}</small>
      </div>
    </div>
  );
}

export function Studio({
  liveEngine,
  initialScreen = "run",
  localScenario,
  filesScenario,
  mcpScenario,
  agentsEmpty = false,
  runAvailability = "ready",
  initialLocale = "ru",
  initialMode = "auto",
  initialPalette = "graphite",
  initialOnboarding = false,
  engineUnavailable = false,
  updateAvailable = false,
}: StudioProps) {
  const [locale, setLocale] = useState(initialLocale);
  const [mode, setMode] = useState(initialMode);
  const [palette, setPalette] = useState(initialPalette);
  const [screen, setScreen] = useState<Screen>(initialScreen);
  const [onboarding, setOnboarding] = useState(initialOnboarding);
  const [path, setPath] = useState<"cloud" | "local" | null>(null);
  const [updateOpen, setUpdateOpen] = useState(updateAvailable);
  const [updateError, setUpdateError] = useState(false);
  const [updateVersion, setUpdateVersion] = useState<string | null>(null);
  const [updating, setUpdating] = useState(false);

  useEffect(() => {
    if (!liveEngine) return;
    let current = true;
    void liveEngine
      .checkUpdate()
      .then((version) => {
        if (current && version) {
          setUpdateVersion(version);
          setUpdateOpen(true);
        }
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [liveEngine]);
  const [task, setTask] = useState("");
  const [folder, setFolder] = useState(liveEngine ? "" : "~/work/demo");
  const [project, setProject] = useState<string | null>(null);
  const [choosingProject, setChoosingProject] = useState(false);
  const [projectError, setProjectError] = useState(false);
  const [validation, setValidation] = useState(false);
  const [roles, setRoles] = useState(() => (agentsEmpty ? [] : roleDefaults));
  const [pipeline, setPipeline] = useState<DemoMode>("code_only");
  const [demoProgress, setProgress] = useState(emptyRun);
  const live = useLiveEngine(liveEngine);
  const settings = useStudioPreferences(liveEngine, live.online);
  const loadedSettings = useRef(false);
  const checkedOnboarding = useRef(false);
  useEffect(() => {
    if (
      !liveEngine ||
      checkedOnboarding.current ||
      !settings.preferences ||
      !settings.keys
    )
      return;
    if (
      settings.preferences.onboarding_seen ||
      Object.values(settings.keys).some(Boolean)
    ) {
      checkedOnboarding.current = true;
      return;
    }
    let current = true;
    void liveEngine
      .localModels()
      .then((models) => {
        if (!current) return;
        checkedOnboarding.current = true;
        if (
          !models.some(
            ({ state }) => state === "installed" || state === "running",
          )
        )
          setOnboarding(true);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [liveEngine, settings.keys, settings.preferences]);

  const [localRoleModels, setLocalRoleModels] = useState<string[]>([]);
  useEffect(() => {
    if (loadedSettings.current || !settings.preferences) return;
    const saved = settings.preferences;
    loadedSettings.current = true;
    setMode(saved.theme);
    setPalette(saved.palette);
    setFolder((current) => current || saved.workspace_path);
    if (saved.language !== "auto") setLocale(saved.language);
  }, [settings.preferences]);
  useEffect(() => {
    if (!liveEngine || screen !== "agents" || !live.online) return;
    let current = true;
    void liveEngine
      .localModels()
      .then((models) => {
        if (current)
          setLocalRoleModels(
            models
              .filter(
                ({ state }) => state === "installed" || state === "running",
              )
              .map(({ name }) => name),
          );
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [liveEngine, screen, live.online]);
  const progress = liveEngine ? live.progress : demoProgress;
  const showsLiveData =
    !!liveEngine &&
    (screen === "run" ||
      screen === "agents" ||
      screen === "local" ||
      screen === "files" ||
      screen === "settings" ||
      screen === "models");
  const [pendingFrames, setPendingFrames] = useState<
    ReturnType<typeof demoEvents>
  >([]);
  const [recent, setRecent] = useState<string[]>([]);
  const runId = useRef(0);
  const running = liveEngine ? live.running : pendingFrames.length > 0;
  const liveSwarm = live.inventory?.swarms.find(({ id }) => id === pipeline);
  const activeRoles = liveEngine
    ? (liveSwarm?.steps ?? []).flatMap((id) => {
        const agent = live.inventory?.agents.find(
          (role) => role.id === id && role.enabled !== false,
        );
        return agent ? [agent] : [];
      })
    : roles.filter(
        ({ id, enabled }) =>
          enabled && modes[pipeline].agents.some((agent) => agent === id),
      );
  function canRunRole(role: (typeof activeRoles)[number], index: number) {
    const provider = role.model.split("/")[0];
    if (provider === "ollama_chat") return true;
    if (liveEngine)
      return !settings.keys || !!settings.keys[providerKeys[provider]];
    return (
      runAvailability === "ready" ||
      (runAvailability === "partial" && index === 0)
    );
  }
  const runnableRoles = activeRoles.filter(canRunRole);
  const canStart = runnableRoles.length > 0 && (!liveEngine || live.online);
  const stopButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const [connectionAttempt, setConnectionAttempt] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const runButton = useRef<HTMLButtonElement>(null);
  const firstNavigation = useRef(true);
  const t = getMessages(locale);

  useEffect(() => {
    document.documentElement.dataset.palette = palette;
    document.documentElement.dataset.mode = mode;
    document.documentElement.lang = locale;
  }, [palette, mode, locale]);

  useEffect(() => {
    if (firstNavigation.current) {
      firstNavigation.current = false;
      return;
    }
    heading.current?.focus();
  }, [screen, onboarding]);

  useEffect(() => {
    const [frame, ...remaining] = pendingFrames;
    if (!frame) return;
    const timer = window.setTimeout(() => {
      setProgress((current) => receiveEvent(current, frame));
      setPendingFrames(remaining);
    }, 450);
    return () => window.clearTimeout(timer);
  }, [pendingFrames]);

  useEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    (running ? stopButton : runButton).current?.focus();
  }, [running]);

  function finishOnboarding() {
    setOnboarding(false);
    if (liveEngine) void settings.save({ onboarding_seen: true });
  }

  function navigate(target: Screen) {
    if (target === screen && !onboarding) heading.current?.focus();
    setScreen(target);
    if (onboarding) finishOnboarding();
  }

  async function installUpdate() {
    if (!liveEngine || !updateVersion) {
      setUpdateError(true);
      return;
    }
    if (running || updating) return;
    setUpdating(true);
    setUpdateError(false);
    try {
      await liveEngine.installUpdate(updateVersion);
    } catch {
      setUpdateError(true);
      setUpdating(false);
    }
  }

  function changeMode(value: Mode) {
    setMode(value);
    if (liveEngine) void settings.save({ theme: value });
  }

  function changePalette(value: Palette) {
    setPalette(value);
    if (liveEngine) void settings.save({ palette: value });
  }

  function changeLocale(value: Locale) {
    setLocale(value);
    if (liveEngine) void settings.save({ language: value });
  }

  async function chooseProject() {
    if (!liveEngine || choosingProject) return;
    setChoosingProject(true);
    setProjectError(false);
    try {
      const selected = await liveEngine.pickProject();
      if (selected) {
        setProject(selected);
        setFolder(selected);
        void settings.save({ workspace_path: selected });
      }
    } catch {
      setProjectError(true);
    } finally {
      setChoosingProject(false);
    }
  }

  function startRun() {
    setValidation(true);
    if (running || !task.trim() || !folder.trim() || !canStart) return;
    const text = task.trim();
    if (liveEngine) {
      void live.start({ text, pipeline, workspace: folder.trim() });
    } else {
      runId.current += 1;
      setProgress(emptyRun);
      setPendingFrames(
        demoEvents(`demo-${runId.current}`, pipeline, runnableRoles, t),
      );
    }
    setRecent((previous) =>
      [text, ...previous.filter((item) => item !== text)].slice(0, 5),
    );
    restoreFocus.current = true;
  }

  function stopRun() {
    restoreFocus.current = true;
    if (liveEngine) {
      live.stop();
      return;
    }
    setPendingFrames([]);
    setProgress((current) => ({ ...current, phase: "stopped" }));
  }

  const appearance = (
    <section className="studio-card studio-settings">
      <h2>{t.appearance}</h2>
      <label className="studio-select">
        {t.palette}
        <select
          aria-label={t.palette}
          value={palette}
          onChange={(event) => changePalette(event.target.value as Palette)}
        >
          <option value="graphite">{t.graphite}</option>
          <option value="warm">{t.warm}</option>
        </select>
      </label>
      <Button
        variant="secondary"
        onClick={() => {
          setPath(null);
          setOnboarding(true);
        }}
      >
        {t.onboarding}
      </Button>
    </section>
  );

  return (
    <div className="studio-shell">
      <aside className="studio-sidebar">
        <a className="studio-skip" href="#studio-content">
          {t.skip}
        </a>
        <Brand name={t.brand} subtitle={t.studio} />
        <nav aria-label={t.navigation}>
          {screens.map(({ id, label, Icon }) => (
            <button
              key={id}
              className="studio-nav"
              aria-current={!onboarding && screen === id ? "page" : undefined}
              onClick={() => navigate(id)}
            >
              <Icon size={24} aria-hidden />
              <span>{t[label]}</span>
            </button>
          ))}
        </nav>
        <div className="studio-sidebar-bottom">
          <label className="studio-select">
            {t.theme}
            <select
              aria-label={t.theme}
              value={mode}
              onChange={(event) => changeMode(event.target.value as Mode)}
            >
              <option value="auto">{t.auto}</option>
              <option value="light">{t.light}</option>
              <option value="dark">{t.dark}</option>
            </select>
          </label>
        </div>
      </aside>

      <div className="studio-main">
        <header className="studio-topbar">
          <div className="studio-topbar-commands">
            <span>
              {showsLiveData
                ? screen === "run"
                  ? t.liveLabel
                  : t.liveData
                : t.previewLabel}
            </span>
            <StudioCommand
              t={t}
              disabled={updateOpen}
              commands={[
                ...screens.map(({ id, label }) => ({
                  label: t[label],
                  action: () => navigate(id),
                })),
                {
                  label: t.themeToggle,
                  action: () => changeMode(mode === "dark" ? "light" : "dark"),
                },
                ...(!running
                  ? recent.map((text) => ({
                      label: `${t.recentSearch} · ${text}`,
                      action: () => {
                        setTask(text);
                        navigate("run");
                      },
                    }))
                  : []),
              ]}
            />
          </div>
          <label className="studio-language">
            <span className="sr-only">{t.language}</span>
            <select
              aria-label={t.language}
              value={locale}
              onChange={(event) => changeLocale(event.target.value as Locale)}
            >
              <option value="ru">Русский</option>
              <option value="en">English</option>
            </select>
          </label>
        </header>
        <main id="studio-content" className="studio-content">
          {engineUnavailable && (
            <section className="studio-notice" aria-label={t.engineDown}>
              <div>
                <strong>{t.engineDown}</strong>
                <p>
                  {connectionAttempt ? t.errorDescription : t.engineDownBody}
                </p>
              </div>
              <Button
                variant="secondary"
                onClick={() => setConnectionAttempt(true)}
              >
                {t.retry}
              </Button>
            </section>
          )}

          {onboarding ? (
            <section className="studio-onboarding">
              <div className="studio-page-heading">
                <p className="studio-eyebrow">{t.onboarding}</p>
                <h1 ref={heading} tabIndex={-1}>
                  {path ? t.connectTitle : t.welcome}
                </h1>
                <p>{t.welcomeBody}</p>
              </div>
              {path ? (
                <div className="studio-card studio-setup">
                  {path === "cloud" ? (
                    <KeyRound size={32} aria-hidden />
                  ) : (
                    <Laptop size={32} aria-hidden />
                  )}
                  <h2>{path === "cloud" ? t.cloudPath : t.localPath}</h2>
                  <p>
                    {liveEngine
                      ? path === "cloud"
                        ? t.liveKeysHint
                        : t.liveModelsNote
                      : path === "cloud"
                        ? t.connectBody
                        : t.localPending}
                  </p>
                  {path === "cloud" && (
                    <p className="studio-disclosure">{t.keyNotice}</p>
                  )}
                  <div className="studio-actions">
                    <Button variant="secondary" onClick={() => setPath(null)}>
                      {t.back}
                    </Button>
                    <Button
                      onClick={() => {
                        setTask(t.exampleTask);
                        if (liveEngine)
                          navigate(path === "cloud" ? "settings" : "local");
                        else finishOnboarding();
                      }}
                    >
                      {t.continue}
                      <ChevronRight size={16} aria-hidden />
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="studio-paths">
                    <button
                      className="studio-card studio-path"
                      onClick={() => setPath("cloud")}
                    >
                      <KeyRound size={24} aria-hidden />
                      <h2>{t.cloudPath}</h2>
                      <p>{t.cloudBody}</p>
                      <ChevronRight size={20} aria-hidden />
                    </button>
                    <button
                      className="studio-card studio-path"
                      onClick={() => setPath("local")}
                    >
                      <Laptop size={24} aria-hidden />
                      <h2>{t.localPath}</h2>
                      <p>{t.localBody}</p>
                      <ChevronRight size={20} aria-hidden />
                    </button>
                  </div>
                  <Button variant="quiet" onClick={() => navigate("settings")}>
                    {t.otherProvider}
                  </Button>
                </>
              )}
              <Button variant="quiet" onClick={finishOnboarding}>
                {t.skip}
              </Button>
            </section>
          ) : (
            <>
              <div className="studio-page-heading">
                <h1 ref={heading} tabIndex={-1}>
                  {t[screens.find(({ id }) => id === screen)!.label]}
                </h1>
                {screen === "run" && liveEngine ? (
                  <p>{t.liveDescription}</p>
                ) : !showsLiveData ? (
                  <p>{t.previewBody}</p>
                ) : null}
              </div>
              {projectError && (screen === "run" || screen === "files") && (
                <p role="alert" className="studio-notice text-danger">
                  {t.fileReadError}
                </p>
              )}
              {screen === "run" ? (
                <div className="studio-run-grid">
                  <section className="studio-card studio-task">
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        startRun();
                      }}
                    >
                      <label htmlFor="studio-task">{t.taskLabel}</label>
                      <textarea
                        id="studio-task"
                        value={task}
                        disabled={running}
                        aria-invalid={(validation && !task.trim()) || undefined}
                        aria-describedby={
                          validation && !task.trim() ? "task-error" : undefined
                        }
                        placeholder={t.taskPlaceholder}
                        onChange={(event) => setTask(event.target.value)}
                        onKeyDown={(event) => {
                          if (
                            (event.ctrlKey || event.metaKey) &&
                            event.key === "Enter"
                          ) {
                            event.preventDefault();
                            if (!running) startRun();
                          }
                        }}
                      />
                      {validation && !task.trim() && (
                        <p id="task-error" role="alert" className="text-danger">
                          {t.emptyTask}
                        </p>
                      )}
                      {!task && (
                        <div className="studio-examples">
                          {(["example", "readme", "todo"] as const).map(
                            (sample) => (
                              <Button
                                key={sample}
                                variant="quiet"
                                onClick={() => setTask(t[`${sample}Task`])}
                              >
                                {t[`${sample}Label`]}
                                <ChevronRight size={16} aria-hidden />
                              </Button>
                            ),
                          )}
                        </div>
                      )}
                      <div className="studio-form-options">
                        <label className="studio-select">
                          {t.modeLabel}
                          <select
                            aria-label={t.modeLabel}
                            disabled={running}
                            value={pipeline}
                            onChange={(event) =>
                              setPipeline(event.target.value as DemoMode)
                            }
                          >
                            {(Object.keys(modes) as DemoMode[]).map((mode) => (
                              <option key={mode} value={mode}>
                                {t[modes[mode].label]}
                              </option>
                            ))}
                          </select>
                        </label>
                        <Field
                          label={t.projectFolder}
                          value={folder}
                          onChange={(event) => setFolder(event.target.value)}
                          disabled={running}
                          error={
                            validation && !folder.trim()
                              ? t.folderError
                              : undefined
                          }
                        />
                      </div>
                      {liveEngine && (
                        <Button
                          variant="quiet"
                          disabled={running || choosingProject}
                          onClick={() => void chooseProject()}
                        >
                          <FolderOpen size={18} aria-hidden />
                          {t.chooseProject}
                        </Button>
                      )}
                      <div className="studio-submit">
                        <span className="studio-shortcut">
                          ⌘ / Ctrl + Enter
                        </span>
                        {running ? (
                          <Button
                            key="stop"
                            ref={stopButton}
                            variant="danger"
                            onClick={stopRun}
                            aria-disabled={
                              liveEngine && live.stopping ? true : undefined
                            }
                          >
                            <Square size={16} aria-hidden />
                            {liveEngine && live.stopping
                              ? t.cancellingRun
                              : t.stop}
                          </Button>
                        ) : (
                          <Button
                            key="run"
                            ref={runButton}
                            type="submit"
                            disabled={!canStart}
                          >
                            <Play size={16} aria-hidden />
                            {liveEngine ? t.runAction : t.runDemo}
                          </Button>
                        )}
                      </div>
                    </form>
                  </section>
                  <section className="studio-card studio-team">
                    <div className="studio-section-heading">
                      <h2>{t.rolesLabel}</h2>
                      <Button
                        variant="quiet"
                        onClick={() => navigate("agents")}
                      >
                        {t.configure}
                      </Button>
                    </div>
                    {!activeRoles.length && (
                      <p role="status">{t.noEnabledRoles}</p>
                    )}
                    {activeRoles.length > runnableRoles.length && (
                      <div className="studio-run-warning" role="status">
                        <p>
                          {runAvailability === "offline"
                            ? t.offlineRun
                            : runnableRoles.length
                              ? t.partialKey
                              : t.noKey}
                        </p>
                        <Button
                          variant="secondary"
                          onClick={() =>
                            navigate(
                              runAvailability === "offline"
                                ? "local"
                                : "settings",
                            )
                          }
                        >
                          {runAvailability === "offline"
                            ? t.localScreen
                            : t.addKey}
                        </Button>
                      </div>
                    )}
                    {activeRoles.map((role, index) => (
                      <div
                        className="studio-role"
                        key={role.id}
                        data-unavailable={!canRunRole(role, index) || undefined}
                      >
                        <span className="studio-role-icon">
                          {index === 0 ? (
                            <Bot size={24} aria-hidden />
                          ) : (
                            <Check size={24} aria-hidden />
                          )}
                        </span>
                        <div>
                          <strong>
                            {role.id in t
                              ? t[role.id as keyof Messages]
                              : role.name}
                          </strong>
                          <code>{role.model}</code>
                          {!canRunRole(role, index) && <p>{t.noKeyRole}</p>}
                        </div>
                      </div>
                    ))}
                  </section>
                  {!liveEngine && !running && (
                    <div className="studio-run-shortcuts">
                      <Button
                        variant="secondary"
                        onClick={() => navigate("files")}
                      >
                        <FileText size={16} aria-hidden />
                        {filesScenario === "missing"
                          ? t.missingFolder
                          : t.runFilesCount}
                      </Button>
                      <Button
                        variant="secondary"
                        onClick={() => navigate("settings")}
                      >
                        <KeyRound size={16} aria-hidden />
                        {runAvailability === "ready"
                          ? t.runKeyReady
                          : t.apiKeys}
                      </Button>
                    </div>
                  )}
                  {liveEngine && !live.online && (
                    <div className="studio-card studio-result" role="status">
                      <p>{live.checked ? t.engineDown : t.connectingEngine}</p>
                      <Button
                        variant="secondary"
                        onClick={() => void live.refresh()}
                      >
                        {t.retry}
                      </Button>
                    </div>
                  )}
                  {liveEngine && live.error && (
                    <p role="alert" className="studio-result text-danger">
                      {live.error === "workspace"
                        ? t.invalidWorkspace
                        : t.liveRequestError}
                    </p>
                  )}
                  {progress.phase === "idle" ? (
                    <section
                      className="studio-card studio-result"
                      aria-live="polite"
                    >
                      {running ? (
                        <Status tone="running">{t.startingRun}</Status>
                      ) : (
                        <StatePanel
                          title={t.emptyTitle}
                          description={t.emptyDescription}
                        />
                      )}
                    </section>
                  ) : (
                    <RunProgress
                      state={progress}
                      t={t}
                      report={[
                        recent[0],
                        ...progress.logs.map(
                          (log) => `${log.agent_id ?? ""} ${log.text}`,
                        ),
                        progress.result,
                      ].join("\n")}
                    />
                  )}
                  {!running && recent.length > 0 && (
                    <section className="studio-card studio-result">
                      <h2>{t.recentTasks}</h2>
                      <ul className="studio-recent">
                        {recent.map((text) => (
                          <li key={text}>
                            <Button
                              variant="quiet"
                              onClick={() => setTask(text)}
                            >
                              {text}
                            </Button>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                </div>
              ) : screen === "local" ? (
                liveEngine ? (
                  <EngineLocalModels
                    engine={liveEngine}
                    t={t}
                    locale={locale}
                  />
                ) : (
                  <LocalModels
                    t={t}
                    scenario={localScenario}
                    onSettings={() => navigate("settings")}
                  />
                )
              ) : screen === "agents" ? (
                liveEngine ? (
                  <EngineRoles
                    inventory={live.inventory}
                    engine={liveEngine}
                    refresh={live.refresh}
                    localModels={localRoleModels}
                    t={t}
                  />
                ) : (
                  <AgentsScreen roles={roles} setRoles={setRoles} t={t} />
                )
              ) : screen === "models" ? (
                liveEngine ? (
                  <LiveProviderCatalogue engine={liveEngine} t={t} />
                ) : (
                  <ModelsScreen t={t} />
                )
              ) : screen === "files" ? (
                liveEngine ? (
                  <ProjectFiles
                    key={project}
                    engine={liveEngine}
                    root={project}
                    t={t}
                    choosing={choosingProject}
                    choose={() => void chooseProject()}
                  />
                ) : (
                  <FilesScreen t={t} folder={folder} scenario={filesScenario} />
                )
              ) : liveEngine ? (
                <LivePreferences
                  engine={liveEngine}
                  t={t}
                  preferences={settings.preferences}
                  keys={settings.keys}
                  save={settings.save}
                  updateKeys={settings.updateKey}
                  failed={settings.failed}
                  retry={() => void settings.reload()}
                  appearance={appearance}
                  supplemental={<LiveConnections engine={liveEngine} t={t} />}
                />
              ) : (
                <StudioSettings
                  t={t}
                  mcpScenario={mcpScenario}
                  appearance={appearance}
                />
              )}
            </>
          )}
        </main>
      </div>
      <Dialog.Root
        open={updateOpen}
        onOpenChange={(open) => {
          if (!updating) setUpdateOpen(open);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="studio-overlay" />
          <Dialog.Content className="studio-dialog">
            <Dialog.Title>{t.updateTitle}</Dialog.Title>
            <Dialog.Description>
              {t.updateBody} {updateVersion}
            </Dialog.Description>
            <Dialog.Close asChild>
              <Button
                variant="quiet"
                className="studio-dialog-close"
                aria-label={t.close}
                disabled={updating}
              >
                <X size={20} aria-hidden />
              </Button>
            </Dialog.Close>
            {updateError && (
              <p role="alert" className="text-danger">
                {liveEngine ? t.liveUpdateFailed : t.updateError}
              </p>
            )}
            <div className="studio-actions">
              <Dialog.Close asChild>
                <Button variant="secondary" disabled={updating}>
                  {t.later}
                </Button>
              </Dialog.Close>
              <Button
                disabled={updating || running}
                onClick={() => void installUpdate()}
              >
                {updating ? t.updatingStudio : t.updateAction}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
