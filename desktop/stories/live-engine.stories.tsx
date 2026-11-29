import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import type {
  Inventory,
  LiveEngine,
  Preferences,
  McpServer,
  TaskInput,
} from "../src/shell/live-engine";
import data from "../src/shell/fixtures/studio-data.json";
import { Studio } from "../src/shell/studio";
import type { Locale } from "../src/locales";

const inventory: Inventory = {
  agents: [
    { id: "developer", name: "Test engine agent", model: "gemini/fixture" },
  ],
  swarms: [{ id: "code_only", name: "Fixture pipeline", steps: ["developer"] }],
};

function simulatedEngine(scenario: string): LiveEngine {
  let failFirstStream = scenario === "replay";
  let finishCancelled: (() => void) | undefined;
  let stopped = false;
  const items = [
    {
      name: "team/model:7b",
      title: "Fixture Model",
      summary: "",
      quant: "Q4",
      size_bytes: 4 * 1024 ** 3,
      ram_bytes: 8 * 1024 ** 3,
      vram_bytes: 0,
      disk_ok: true,
      ram_ok: true,
      vram_ok: true,
      message: "",
    },
    {
      name: "team/model:32b",
      title: "Large Fixture",
      summary: "",
      quant: "Q4",
      size_bytes: 16 * 1024 ** 3,
      ram_bytes: 32 * 1024 ** 3,
      vram_bytes: 0,
      disk_ok: false,
      ram_ok: false,
      vram_ok: true,
      message: "Fixture disk space is insufficient.",
    },
  ];
  let model:
    import("../src/contract/ulei-contract-v1").LocalModelStatus | null = null;
  let nextState: "paused" | "missing" | null = null;
  let preferences: Preferences = {
    theme: "auto",
    palette: "graphite",
    language: "auto",
    max_steps: 25,
    shell_timeout: 120,
    keep_awake: true,
    keep_display: false,
    onboarding_seen: false,
    workspace_path: "/tmp/ulei-workspace",
    ollama_base: "http://127.0.0.1:11434",
    ollama_models_dir: "",
  };
  const firstRun = scenario === "first-run";
  const keys: Record<string, boolean> = { GOOGLE_API_KEY: !firstRun };
  let mcp: McpServer[] = [];
  let savedAgent = inventory.agents[0];
  return {
    async checkUpdate() {
      return scenario === "update" ? "0.2.0" : null;
    },
    async installUpdate() {
      throw Error("fixture_install_failed");
    },
    async pickProject() {
      return "/tmp/ulei-fixture";
    },
    async listProject(path) {
      return {
        entries: path
          ? [{ name: "child.txt", directory: false }]
          : [
              { name: "docs", directory: true },
              { name: "README.md", directory: false },
            ],
        truncated: false,
      };
    },
    async readProject(path) {
      return { text: `Fixture content of ${path}`, truncated: false };
    },
    async preferences() {
      return preferences;
    },
    async savePreferences(changes) {
      preferences = { ...preferences, ...changes };
      return preferences;
    },
    async saveRole(_id, changes) {
      savedAgent = {
        ...savedAgent,
        model: changes.model ?? inventory.agents[0].model,
        enabled: changes.enabled ?? true,
        temperature: changes.temperature ?? 0.2,
      };
      return {};
    },
    async checkSsh() {
      return { output: "Fixture connection is ready." };
    },
    async mcpServers() {
      return mcp;
    },
    async saveMcp(input) {
      mcp = [
        ...mcp.filter(({ name }) => name !== input.name),
        { ...input, transport: "http" },
      ];
      return {};
    },
    async checkMcp() {
      return { tools: ["fixture_list"] };
    },
    async removeMcp(name) {
      mcp = mcp.filter((item) => item.name !== name);
      return {};
    },
    async providerCatalogue() {
      return data.models;
    },
    async providerKeys() {
      return { ...keys };
    },
    async saveProviderKey(name, value) {
      keys[name] = !!value;
      return { present: keys[name] };
    },
    async inventory() {
      return { agents: [savedAgent], swarms: inventory.swarms };
    },
    async ollamaStatus() {
      return {
        runtime: {
          running: true,
          external: true,
          binary: "",
          error: "",
          gpu_note: "",
        },
        installation: { state: "idle", completed: 0, total: 0, message: "" },
        disk_bytes: 64 * 1024 ** 3,
        ram_bytes: null,
        log: "",
      };
    },
    async controlOllama() {
      return {};
    },
    async deleteModel() {
      return {};
    },
    async localModels() {
      if (nextState && model) {
        model = { ...model, state: nextState };
        nextState = null;
      }
      return [
        ...(!firstRun
          ? [{ name: "fixture:3b", state: "running" } as const]
          : []),
        ...(model ? [model] : []),
      ];
    },
    async modelCatalogue(query, fits) {
      return items.filter(
        (item) => item.name.includes(query) && (!fits || item.disk_ok),
      );
    },
    async transferModel(name, action) {
      if (action === "pull" || action === "resume") {
        model = {
          name,
          state: "downloading",
          progress: 0.25,
          completed: 1024 ** 3,
          total: 4 * 1024 ** 3,
        };
      } else if (action === "pause") {
        nextState = "paused";
      } else if (model?.state === "paused") {
        model = { name, state: "missing" };
      } else {
        nextState = "missing";
      }
      if (!model) throw Error("model_not_downloading");
      return model;
    },
    async create(input: TaskInput) {
      stopped = false;
      if (scenario === "early-stop")
        await new Promise((done) => setTimeout(done, 700));
      return { id: "task_0001", ...input };
    },
    async start() {
      return {};
    },
    async cancel() {
      stopped = true;
      finishCancelled?.();
      return {};
    },
    async events(id, onFrame) {
      if (scenario === "early-stop") throw Error("unexpected_launch");
      const common = { task_id: id, version: "1" };
      onFrame({
        ...common,
        type: "start",
        pipeline: "code_only",
        agents: ["developer"],
      });
      onFrame({
        ...common,
        type: "step",
        agent_id: "developer",
        title: "Fixture agent",
        index: 1,
        total: 1,
      });
      onFrame({ ...common, type: "log", text: "Fixture log from API" });
      if (failFirstStream) {
        failFirstStream = false;
        throw Error("stream_closed");
      }
      if (scenario === "stop" && !stopped) {
        await new Promise<void>((resolve) => {
          finishCancelled = resolve;
        });
      }
      onFrame({
        ...common,
        type: "done",
        outcome: stopped ? "stopped" : "ok",
        result: stopped ? "" : "Fixture result from API",
      });
    },
  };
}

function LiveDemo({ scenario, locale }: { scenario: string; locale: Locale }) {
  const [engine] = useState(() => simulatedEngine(scenario));
  return <Studio initialLocale={locale} liveEngine={engine} />;
}

const meta = {
  id: "ulei-engine",
  title: "Улей/Подключение движка",
  component: LiveDemo,
  args: { scenario: "replay", locale: "en" },
  render: (args, { globals }) => (
    <LiveDemo
      key={`${args.scenario}-${globals.locale}`}
      {...args}
      locale={globals.locale}
    />
  ),
} satisfies Meta<typeof LiveDemo>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Replay: Story = { name: "Восстановление потока" };
export const Stop: Story = {
  name: "Остановка через API",
  args: { scenario: "stop" },
};
export const EarlyStop: Story = {
  name: "Остановка до старта",
  args: { scenario: "early-stop" },
};

export const Update: Story = {
  name: "Ответ обновления из Tauri",
  args: { scenario: "update" },
};

export const FirstRun: Story = {
  name: "Настройка первого запуска",
  args: { scenario: "first-run" },
};
