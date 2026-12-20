### Fixed

- Keep the full instruction of a long routine when an agent changes the routine. Before, the
  routine list showed agents only the first 1 000 characters of a long instruction, and an agent
  could save that start over the full text, so each later run got a cut instruction. Now the list
  shows no text for a long instruction, and the agent reads the full routine before it changes it.
  Update the server too, when your agent runs on a joined server.
