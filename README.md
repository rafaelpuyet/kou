# Kou

**A personal AI assistant that remembers what you’re working on and follows up when it matters.**

You’ve wanted to quit the gym since March. Kou remembers, writes the cancellation letter and asks before sending it.

[Download for Windows](https://github.com/rafaelpuyet/kou/releases/latest) · [Run your own server](#run-your-own-server)

![Kou on Windows bringing up a gym membership, attaching the cancellation letter, and sending it once approved](docs/kou-desktop.gif)

> Kou runs on your computer or your own server, so your conversations and files stay with you.

## What Kou does

- Remembers projects and decisions between conversations.
- Turns notes, messages and voice notes into tasks, routines and follow-ups.
- Connects to other services through MCP servers, with permissions you control.
- Runs scheduled work while Kou is running, and can take over a page when a website asks you to sign in.
- Can run on a server that stays on, so it keeps working while your computer sleeps.

## Try Kou on Windows

Kou is in active development. The Windows app includes the server, so you can get started on one computer.

1. Download the latest **Kou-Setup** installer ending in **.exe** from [Releases](https://github.com/rafaelpuyet/kou/releases). If a build isn’t available yet, run the app [from source](desktop/README.md).
2. Open Kou and choose a model. Connect a supported account, enter a provider’s API key, or point Kou at a compatible model running on your computer. Your provider may charge for usage.
3. Try this in chat.

> I keep putting off three things. Quit the gym, claim the repair on my washing machine before the warranty ends on Friday, and renew my license. Make me a checklist and ask me tomorrow evening what’s still open.

Open **Tasks** to see the checklist and **Routines** to check when Kou will follow up. You can close the chat window and leave Kou running in the system tray.

## A few things to try next

| When you… | Ask Kou |
| --- | --- |
| Get a bill that looks wrong | “Compare this bill with last month’s. If something doesn’t add up, write the dispute for me to review.” |
| Have a long voice note | “Pull out the decisions and make a task for anything I promised to do.” |
| Pick up a project after a week away | “Where did we leave off? Show me what we decided and what’s still open.” |
| Keep checking the same website | “Every afternoon, check this page for schedule changes. Only notify me if something is different.” |
| Can’t find a receipt | “Find the washing machine receipt in this folder and remind me a week before the warranty ends.” |

Add MCP servers in **Integrations**. In **Settings → Permissions**, choose which actions Kou can take, which need your approval, and which to block.

## Run your own server

Use a machine that stays on if you want Kou to work while your laptop sleeps. Linux and Docker support are experimental. The [self-hosting guide](docs/self-hosting.md) covers Docker Compose, Node.js and administration commands. Building the Windows app from source is covered in the [desktop guide](desktop/README.md).

---

[Architecture](docs/architecture.md) · [Release guide](docs/releases.md) · [Self-hosting guide](docs/self-hosting.md) · [MIT license](LICENSE) · [Issues](https://github.com/rafaelpuyet/kou/issues)
