# Self-hosting

Use a machine that stays on if you want Kou to work while your laptop sleeps. Linux and Docker support are experimental: x64 or arm64, with glibc 2.28 or newer (Debian 10, Ubuntu 20.04 and later).

## Docker Compose

```sh
cp .env.example .env
cp kou.config.example.json kou.config.json
mkdir -p data
docker compose up --build -d
docker compose exec kou kou pair
```

The container runs as user 1000. If your user has a different id, run `sudo chown -R 1000:1000 data skills kou.config.json` first. Keep the configuration file writable. Pair a client with the code, then configure a model in the app.

## From source, and server administration

From the repository root, with a recent stable Rust toolchain, a C and C++ compiler and Node.js 22.16 or newer (it supervises the server and its updates), run:

```sh
npm ci
npm run build:server
npm run start
```

The server starts even without a model. Pair a client and configure your default model profile in the app. For a manual endpoint, set `API_KEY` and either `PROVIDER` or `BASE_URL` in `.env`.

Use a second terminal for administration. From a source checkout, replace `kou` with `npm run kou --`. In Docker, prefix each command with `docker compose exec kou`.

| Command | Action |
| --- | --- |
| `kou pair` | Show a pairing code and QR code |
| `kou devices list` | List paired devices |
| `kou devices revoke <id>` | Remove a device’s access |
| `kou update --check` | Check for a server update |
| `kou update` | Apply an available server update |

Use the desktop app for chat. Keep pairing codes private.

To build the desktop app from source, see the [desktop guide](../desktop/README.md).
