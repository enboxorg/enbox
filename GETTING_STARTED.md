# Getting Started with Enbox

## Prerequisites

Enbox uses [Bun](https://bun.sh) **>= 1.4.5** (exact version pinned in `package.json`'s `packageManager` field).

```bash
# macOS / Linux
curl -fsSL https://bun.sh/install | bash

# Windows
powershell -c "irm bun.sh/install.ps1 | iex"
```

## Quick Start

```bash
git clone https://github.com/enboxorg/enbox.git
cd enbox
bun install
bun run build
bun run dev:ensure   # starts local did:dht gateway + :3000 DWN server + writes .env.test
bun run test:node
```

See [AGENTS.md](./AGENTS.md) for contributor workflow and [docs/TESTING.md](./docs/TESTING.md) for database-backed and browser test suites.
