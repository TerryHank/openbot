### Fixed

- Stop the automatic "continues" turns while an agent waits for an event that it opened a wait for, such as
  the end of a background job. Before, a teammate's reply or a status question in the same chat made the agent
  check the same job again several times. Other work in the chat still continues on its open plan steps.
  Update the server too, when your agent runs on a joined server.
