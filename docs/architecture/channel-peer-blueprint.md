# Channel data flow

The channel roster owns agent identity. A blueprint stores only each member's input member IDs. It adds no manager, role, agent copy, model runtime or external service. Node positions and zoom stay on the client. The execution plan stays in the host's existing channel JSON. This change adds no database migration.

A new channel made by a capable desktop or web client starts with all members as parallel roots. A channel from an older client keeps its old behavior until a capable client enables its flow. The first ordinary send in that client saves the default plan before it sends. Explicit mentions, replies and a selected canvas recipient keep the existing addressed route.

`set-blueprint` changes future requests. Ordinary sends read the current host plan and do not overwrite it with a stale client copy. An optional plan on a send applies only to that request. An edit does not rewrite the dependencies of work that is already running. Roster changes keep valid inputs and add new members as roots. Cycles and missing members are rejected.

Channel threads inherit their parent's plan. A canvas edit from a thread saves to the parent, announces that change and waits for the thread view to refresh before another send. Thread messages and task history stay in the thread.

Existing continuation rules run before a new plan is expanded. If a channel has a lead and open work, its existing router can classify a pause or correction first. The pending plan stays in the task JSON until a new-work decision; it is not in either wire projection. Invalid routing answers and unknown members retain the official fallback. A channel without a lead keeps direct flow execution. Resuming a blueprint task preserves its real input task IDs. No extra routing turn is used for an idle channel.

The existing ChannelService scheduler owns concurrency, retries, task state and messages. Blueprint tasks carry the same real dependency IDs as other tasks. Completed input tasks are exempt from sibling-history hiding. ChannelHistory includes their completed, non-superseded messages in the receiver's actual prepared history. Bounded extra delivery can include up to 32 messages in a 12,000-character budget, also limited by the remaining history budget. Long results can require the existing channel-history tool; the canvas does not prove that an agent read every byte.

The optional `channel-blueprint-v1` capability extends channel routes after frozen decoding. Older peers receive the old projection, cannot set a plan and preserve a saved plan when they update other channel fields. Host access checks still apply to each participant. Saving an explicit plan requires chat access to its participants. The new capability does not grant MCP or agent authority.

The computer canvas is available in desktop and web side panes, including joined servers. Native mobile needs no new canvas to send into an existing saved flow: the host resolves it. The canvas reuses shared controls and conversation pane resizing. It has no shared-board panel, member creation, profile editor or General chat integration in this change.

`scripts/channel-peer-blueprint-e2e.ts` uses the real temporary database and channel service to check parallel roots, isolated nodes, dependency waits, two distinct input bodies, persistence, direct routes, roster updates and old codecs. `scripts/channel-blueprint-continuation-e2e.ts` checks native and model-routed corrections, pauses, graph resume, routing fallbacks, parent/thread inheritance and queued-plan storage reload. Its routing responses are local fixtures. `scripts/channel-blueprint-http-e2e.ts` checks the real HTTP route, permissions, old peers and stale per-request plans. `scripts/channel-blueprint-canvas-e2e.ts` drives the actual Storybook canvas with pointer input, including a slow save followed by Undo. These fixtures use no real model or user database.

The result-delivery adapter was developed with reference to Microsoft Agensh at commit `b1b4a11e67d5dae759240b56c2babbbbf1344f73`. Its MIT license and notice are in `src/backend/agensh/`. OpenBot keeps its existing license.
