### Fixed

- The local MCP bridge reads the current host port again after a disconnect. A stalled or failed request reports its own error while other requests continue. Only reads and writes with a request ID can retry after a connection failure.
