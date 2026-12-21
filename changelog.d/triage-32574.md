### Fixed

- An app that you signed in to, such as Notion, no longer asks you to sign in again when OpenBot could not reach its
  sign-in service for a short time, for example right after the computer wakes up. Before, a scheduled routine
  stopped and said that the sign-in had ended, although the sign-in was still active. Now the agent is told to try
  again later, the app stays signed in, and Test connection says that you are still signed in.
