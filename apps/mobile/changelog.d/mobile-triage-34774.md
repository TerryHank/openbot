### Fixed

- After you send a one-time code in the "One-time code" bar of a chat, the agent now knows that the
  code was entered. Before, when the site stayed on the same page, the agent saw an empty code field
  and could ask you to type the code in the chat. Now it checks the page and, if the code was wrong
  or expired, asks for a new code in a new "One-time code" bar. The server must also be on the new
  version.
