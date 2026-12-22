import type { ChannelBlueprintStep } from "@openbot/contracts/ipc";

export function createChannelBlueprintSaves(options: {
  saved: () => readonly ChannelBlueprintStep[] | undefined;
  save: (plan: ChannelBlueprintStep[]) => Promise<boolean>;
  pending: (count: number) => void;
}) {
  let count = 0;
  let desired = "";
  let waiting = Promise.resolve(true);
  function enqueue(plan: ChannelBlueprintStep[]) {
    const stamp = JSON.stringify(plan);
    if (stamp === desired || (count === 0 && stamp === JSON.stringify(options.saved()))) return;
    desired = stamp;
    count++;
    options.pending(count);
    waiting = waiting
      .then(() => options.save(plan))
      .catch(() => false)
      .then((saved) => {
        if (!saved && desired === stamp) desired = "";
        count--;
        if (count === 0) desired = "";
        options.pending(count);
        return saved;
      });
  }
  async function settled() {
    for (;;) {
      const current = waiting;
      const saved = await current;
      if (current === waiting) return saved;
    }
  }
  return { enqueue, settled };
}
