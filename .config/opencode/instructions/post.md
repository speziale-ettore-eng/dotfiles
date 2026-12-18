# Posting messages

When posting a message anywhere on the user's behalf (GitHub comments and replies, Mattermost posts, Jira comments, etc.), start the message with a bold header on its own line followed by a blank line:

- `**[SlopBot -- Directed]**` when the user explicitly asked you to post the message.
- `**[SlopBot -- Unsupervised]**` when posting independently without being asked. Unsupervised posting is not supported yet; do not post without explicit direction.

Format the header and message so they render nicely on the target platform:

- Use the platform's native markup (Markdown on GitHub and Mattermost, Jira wiki markup such as `*[SlopBot -- Directed]*` on Jira).
- Keep spacing, lists, code blocks, and links well-formed so there are no broken or raw markup artifacts.
