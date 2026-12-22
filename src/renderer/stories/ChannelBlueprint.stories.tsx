import type { ChannelBlueprintStep } from "@openbot/contracts/ipc";
import { Button } from "@openbot/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createChannelBlueprintSaves } from "../src/features/channels/channel-blueprint-saves";
import { OrganizationCanvas } from "../src/features/organization/OrganizationCanvas";
import { blueprint, type OrgGraph } from "../src/features/organization/organization-graph";

function ChannelBlueprintStory() {
  const agents = ["Alpha", "Beta", "Joiner"].map((name) => ({
    id: name.toLowerCase(),
    name,
    description: "Works on the shared channel goal.",
  }));
  const [plan, setPlan] = createSignal<ChannelBlueprintStep[]>(agents.map(({ id }) => ({ agentId: id, inputs: [] })));
  const [recipient, setRecipient] = createSignal<string>();
  const [pending, setPending] = createSignal(0);
  let release: (() => void) | undefined;
  let gate = Promise.resolve();
  const saves = createChannelBlueprintSaves({
    saved: plan,
    pending: setPending,
    save: async (next) => {
      await gate;
      setPlan(next);
      window.dispatchEvent(new CustomEvent("channel-blueprint-saved", { detail: next }));
      return true;
    },
  });
  function changed(graph: OrgGraph, persist = true) {
    window.dispatchEvent(new CustomEvent("channel-blueprint-graph", { detail: { graph, persist } }));
    if (persist) saves.enqueue(blueprint(graph));
  }
  return (
    <div style={{ height: "100vh", display: "flex", "flex-direction": "column" }}>
      <Button
        onClick={() =>
          setPlan([
            { agentId: "alpha", inputs: [] },
            { agentId: "beta", inputs: [] },
            { agentId: "joiner", inputs: ["alpha", "beta"] },
          ])
        }
      >
        Receive another window's saved flow
      </Button>
      <Button
        onClick={() => {
          gate = new Promise<void>((done) => {
            release = done;
          });
        }}
      >
        Hold saves
      </Button>
      <Button
        onClick={() => {
          release?.();
        }}
      >
        Release saves
      </Button>
      <OrganizationCanvas
        serverId="channel-blueprint-story"
        agents={agents}
        channel={{
          name: "Shared flow",
          goal: "Check two sources and combine the results.",
          blueprint: plan(),
          saving: pending() > 0,
          recipient: recipient(),
          onAddress: (id) => {
            setRecipient(id);
            window.dispatchEvent(new CustomEvent("channel-blueprint-recipient", { detail: id }));
          },
          onGraph: changed,
          activity: { states: new Map(), links: [] },
          readOnly: false,
        }}
      />
    </div>
  );
}

export default {
  title: "Conversation/Channel blueprint",
  component: ChannelBlueprintStory,
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof ChannelBlueprintStory>;
type Story = StoryObj<typeof ChannelBlueprintStory>;
export const DataFlow: Story = {};
