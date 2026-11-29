import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import type {
  Inventory,
  LiveEngine,
  TaskInput,
} from "../src/shell/live-engine";
import { Studio } from "../src/shell/studio";
import type { Locale } from "../src/locales";

const inventory: Inventory = {
  agents: [
    { id: "developer", name: "Test engine agent", model: "fixture/model" },
  ],
  swarms: [{ id: "code_only", name: "Fixture pipeline", steps: ["developer"] }],
};

function simulatedEngine(scenario: string): LiveEngine {
  let failFirstStream = scenario === "replay";
  let finishCancelled: (() => void) | undefined;
  let stopped = false;
  return {
    async inventory() {
      return inventory;
    },
    async localModels() {
      return [{ name: "fixture:3b", state: "running" }];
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
