# proxy.mjs

A logging proxy that sits between an AI agent and a llama.cpp server, so you can see the raw traffic.

```
AI agent  <-->  proxy.mjs  <-->  llama.cpp server
                    |
                    +--> console (readable summary)
                    +--> proxy-logs/session-<time>.log
```

Bytes are passed through unchanged at the TCP level. Logging works on a copy.

## Requirements

A recent Node.js (tested on Node 22). No packages to install.

## Quick start

```bash
PROXY_TARGET=http://10.10.10.10:11435 PROXY_PORT=8099 node proxy.mjs
```

Then point your agent at `http://localhost:8099` instead of the llama.cpp address. Keep the same path, for example `http://localhost:8099/v1`. Stop the proxy with Ctrl+C.

## Settings

| Variable        | Default                    | Meaning                                                                         |
| --------------- | -------------------------- | ------------------------------------------------------------------------------- |
| `PROXY_TARGET`  | `http://10.10.10.10:11435` | llama.cpp server. `host:port` also works. Only plain HTTP; any path is ignored. |
| `PROXY_PORT`    | `8099`                     | Port the proxy listens on.                                                      |
| `PROXY_HOST`    | all interfaces             | Address the proxy listens on. Use `127.0.0.1` to accept local connections only. |
| `PROXY_LOG_DIR` | `proxy-logs`               | Log folder, relative to where you start the proxy.                              |
| `PROXY_LIVE`    | off                        | Print thinking and answer tokens as they arrive.                                |
| `PROXY_BRIEF`   | off                        | Shorter console: no headers or tool schemas, long text cut.                     |
| `PROXY_MAX`     | unlimited (300 with brief) | Maximum characters per console text block.                                      |
| `PROXY_RAW`     | off                        | Also print the raw request body in the console.                                 |
| `NO_COLOR`      | off                        | Disable console colours.                                                        |

The on/off settings are enabled by any non-empty value, including `0`. Leave them unset to keep them off. The console settings do not change the log file or the traffic.

### Examples

Linux and macOS:

```bash
PROXY_TARGET=10.0.0.5:8080 PROXY_PORT=9000 PROXY_LIVE=1 node proxy.mjs

export PROXY_TARGET=http://10.0.0.5:8080   # keeps it for this terminal
node proxy.mjs
```

Windows PowerShell:

```powershell
$env:PROXY_TARGET="http://10.0.0.5:8080"; $env:PROXY_PORT="9000"; node proxy.mjs
```

Windows cmd:

```bat
set PROXY_TARGET=http://10.0.0.5:8080
set PROXY_PORT=9000
node proxy.mjs
```

## Session log

Each run creates one file. Events are in the order they happened and numbered per request (`#1`, `#2`). A new header line appears when the request or event type changes.

| Event                                | Content                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `REQUEST headers` / `REQUEST body`   | What the agent sent.                                                     |
| `RESPONSE headers` / `RESPONSE body` | What llama.cpp sent, including thinking and tool calls.                  |
| `END`                                | Response completed, with duration.                                       |
| `REQUEST body (partial)`             | Body of a request that had not fully arrived when the connection closed. |
| `CONNECTION CLOSED early`            | Cancel or connection error before completion, with the reason.           |

To analyze a session, share that one file.

The log is a readable record, not a byte copy: API keys in `Authorization`, `x-api-key` and `api-key` are masked, chunk framing is removed and compressed bodies are unpacked.

## Console

A summary of each request (settings, messages, tools) and response (thinking, answer, tool calls, token counts, timings). It understands OpenAI chat, Ollama, and streamed Anthropic `/v1/messages` and `/v1/responses` formats. Long base64 data is replaced with a placeholder. A streamed response is printed when it ends, unless `PROXY_LIVE` is set.

## Differences from a direct connection

- The `Host` header names the proxy, because that is what the agent connects to.
- If llama.cpp is unreachable, the agent's connection opens and is then reset, instead of being refused.
- There is one extra network hop.

## Security

- Logs contain full prompts, replies and any data the agent sends. Check them before sharing. Only the headers listed above are masked.
- By default, other machines on your network can connect to the proxy. Set `PROXY_HOST=127.0.0.1` if the agent runs on the same machine.
- Logs are never deleted automatically.

## Troubleshooting

| Problem                  | Check                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| `EADDRINUSE`             | The port is taken. Choose another `PROXY_PORT`.                                                      |
| Connection reset at once | Is llama.cpp running, and is `PROXY_TARGET` correct?                                                 |
| No thinking in the log   | llama.cpp is not sending it in a readable form. Check `--reasoning-format` and `--reasoning-budget`. |
