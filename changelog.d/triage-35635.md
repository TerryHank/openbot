### Fixed

- On macOS and Linux, including servers, an agent no longer asks you to take over the OpenBot browser
  for a passkey, Touch ID or phone sign-in step. The OpenBot browser cannot use passkeys on these
  systems, so the takeover could not finish. The agent now uses another sign-in method on the page.
