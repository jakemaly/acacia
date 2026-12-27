# Acacia
Read how Acacia became the first open-source (third in the world) agent to beat Minecraft Hardcore [here :)](https://www.jakemaly.me/writing/acacia.html)

https://github.com/user-attachments/assets/20d70f1c-b300-441d-9271-a638bbf14143


## Requirements

- Linux
- Docker
- Git
- Node.js 24.15+
- A model sign-in: Claude Agent SDK or ChatGPT
- Python 3, FFmpeg and Chromium for the dashboard video

## Install

```sh
git clone https://github.com/jakemaly/acacia
cd acacia
npm ci
pip install -r requirements.txt
```

## Sign in

Claude Agent SDK:

```sh
node_modules/@anthropic-ai/claude-agent-sdk-linux-*/claude auth login
```

ChatGPT, then enter `/login`:

```sh
PI_CODING_AGENT_DIR=~/.local/share/acacia/agent npx pi
```

## Run

```sh
npm start
ACACIA_PROVIDER=openai npm start
```

## Resume

```sh
npm start -- <run-id>
```

## Watch

- Browser: `http://127.0.0.1:3177`
- Minecraft Java 1.21.4: `127.0.0.1:25677`

## Options

| Variable | Default |
| --- | --- |
| `ACACIA_PROVIDER` | `claude` (`openai`) |
| `ACACIA_MODEL` | `claude-sonnet-5-6`, `gpt-6-luna` |
| `ACACIA_RUNS` | `~/.local/share/acacia` |
| `ACACIA_IMAGE` | `minecraft-mine-ai:latest` |
| `ACACIA_DASHBOARD_VIDEO` | `1` |
| `ACACIA_AFTER_RUN` | executable, called with the run directory |
| `CLAUDE_PATH` | bundled with the Claude Agent SDK |
| `CHROME_PATH` | found automatically |
| `MINECRAFT_SERVER_JAR` | downloaded |

## Develop

```sh
npm run build
npm test
cd mine-ai-mcp && bun install && bun run test
```
