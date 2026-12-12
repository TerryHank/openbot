### Fixed

- An OpenCode agent's next message no longer waits behind the agent's own stuck work and then fails
  with "OpenCode stopped responding". The agent starts this work by itself after a background job
  ends. Before, OpenBot ended that work in the chat at its time limit, or when you pressed Stop, but
  OpenCode kept it running, so the next message never reached the model. Now OpenBot also stops the
  work in OpenCode, and the next message runs normally. On a joined server, the server must also be
  on the new version.
