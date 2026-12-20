### Fixed

- Start a new Devin or custom agent session when the agent cannot open its saved session and gives
  only "Internal error", for example when the Devin session database is damaged. The agent continues
  from its OpenBot chat history. Before, each message to the agent failed with "Internal error".
  Update the server too, when your agent runs on a joined server.
