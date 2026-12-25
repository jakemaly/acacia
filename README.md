# Acacia

## Requirements

- Linux
- Docker
- Git
- Node.js 24.15+
- [Claude Code](https://claude.com/claude-code), signed in
- Python 3, FFmpeg and Chromium for the dashboard video

## Install

```sh
git clone https://github.com/jakemaly/acacia
cd acacia
npm ci
pip install -r requirements.txt
```

## Run

```sh
npm start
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
| `ACACIA_RUNS` | `~/.local/share/acacia` |
| `ACACIA_IMAGE` | `minecraft-mine-ai:latest` |
| `ACACIA_DASHBOARD_VIDEO` | `1` |
| `ACACIA_AFTER_RUN` | executable, called with the run directory |
| `CLAUDE_PATH` | `claude` on `PATH` |
| `CHROME_PATH` | found automatically |
| `MINECRAFT_SERVER_JAR` | downloaded |

## Develop

```sh
npm run build
npm test
cd mine-ai-mcp && bun install && bun run test
```
