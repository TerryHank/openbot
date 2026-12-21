### Fixed

- When an agent or a local script creates or switches an agent and names only the provider, the new
  model is now one that the model picker shows. Before, it could be a model that an admin turned off
  in Server settings > Providers > Models, for example the first model of an OpenCode endpoint, and
  the agent's model list gave that model as the provider default. Update the server too, when your
  agents run on a joined server.
