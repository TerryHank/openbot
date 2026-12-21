### Fixed

- When an agent asks for an API key, the phone now asks "Save for" first and the key last, and the
  key goes to the server as soon as you send it. Before, the phone kept the key until you chose
  "Save for". If you sent a chat message before that choice, the form closed as skipped and the key
  was not saved.
