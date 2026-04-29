# pi-extensions

Two extensions for [pi-coding-agent](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent).

## `read-folder.ts`

Auto-loads folder contents when the user mentions a directory path. Detects path-like tokens (`./src/cli`, `@src/components`, `~/code/foo`, absolute paths) in the user's message, walks each folder, and injects the file contents into the next turn as a `<context>` block — so the model can act on the files immediately without spending tool calls reading them.

Caps: 3 folders/turn, 50 files/folder, 64KB/file, 512KB total, depth 4. Skips `node_modules`, `.git`, `dist`, `build`, common binaries.

```sh
pi -e ./read-folder.ts
```

Then type a message that mentions a directory:

```
look at ./src/cli and tell me what tools exist
```

If the message is *just* the path with no task (e.g. `@src/cli`), the extension substitutes an implicit "familiarize yourself with this code and summarize" so the model takes initiative instead of asking what to do.

## `user-input.ts`

Adds a footer status line `U<tokens> (<n> msg)` that sums chars/4 across every `role: "user"` message in the current branch. Useful for tracking how much of your context window is taken up by your own typing (vs. tool output, system prompt, etc.).

```sh
pi -e ./user-input.ts
```

## Loading both at once

```sh
pi -e ./read-folder.ts -e ./user-input.ts
```
