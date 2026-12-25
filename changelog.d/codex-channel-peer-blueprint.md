### Added

- Channels can use a saved data flow in a side canvas. Agents with no inputs can run in parallel. A receiver waits for all input tasks and gets their available results. New work uses the saved flow; continuations, direct messages and replies keep their existing routes. Threads inherit their parent's flow, and resumed tasks keep their input dependencies. A joined server also needs this update.
