# acacia: long-horizon minecraft agent
Acacia is an AI Agent and RL Gym for long-horizon agents to beat Minecraft in Hardcore Mode.

https://github.com/user-attachments/assets/8ee8df35-56d3-44f2-885c-c0d8a9e840e1

## what is acacia?
At its core, Acacia is the software layer around a Large Language Model, like GPT-6 or Opus 5.5. It empowers these models to embody a stateful player in a digital environment (Minecraft), and to take actions within it.

<img width="3598" height="2720" alt="Acacia-1" src="https://github.com/user-attachments/assets/cd3fd336-6fc1-4709-82e8-eb9d12ebb6d0" />

## how i built it

Acacia is a highly adaptable agent system, inspired by Cursor and Cognition's long-horizon software agents. It uses a fork of [Pi](https://pi.dev), a minimal agent harness to drive agent-native (AXI) MCP tools, built off a fork from the [Mine AI MCP](https://github.com/aibengineering/mine-ai-mcp). These tools utilize the [Mineflayer API](https://github.com/prismarinejs/mineflayer), a Minecraft bot library that allows the agent to control the player in space. Tool outputs are sandboxed with Docker Sandboxes on remote dev environments, and the system uses a VPN to allow users to spectate the agent on its journey.

Upon death, the model creates a reflection on why it died, deriving the earliest possible action that led it to enter a dangerous position. Additionally, a novel checkpointing system turns the moment before an agent dies into an environment for reinforcement learning (RL), allowing us to train more risk-adverse agents. On simulated environments, RL-trained models choose risk-aware alternatives 15% more often compared to untrained counterparts.

## so what?
Acacia represents a fundamental shift in AI systems, with implications for physical intelligence, robotics, and recursive self-improvement. Traditional long-horizon agent tasks like those found in Software Engineering have a static environment - if you don't change anything, nothing happens. In Minecraft, the world is constantly changing around you, and no two environments will ever be the same. Acacia shows that dynamic environments demand continuous learning and adaptation that persist past training cutoffs, especially for Transformer-based models (LLMs, VLAs, etc). 

## closing
Acacia is still a work-in-progress. Currently, the agent is capable enough to beat the game in Easy and Normal mode. However, beating the game in Hardcore Mode is the current challenge, and requires a lot of engineering efforts to make it a reality due to the long-horizon and costly nature.
