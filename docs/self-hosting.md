# Self-hosting Mailfit on a server

On your own computer, `npm run dev` is enough (README). To let your team use Mailfit, and to send real emails whose
links and images your readers can open, put it on a server with a public HTTPS address. This guide does that with
Docker and Caddy (automatic HTTPS), or without Docker behind the proxy of your choice.

## What you need

- A Linux server with Docker and Docker Compose, ports 80 and 443 open to the internet.
- A domain or subdomain (for example `newsletter.example.com`) whose DNS record (A or AAAA) points to the server.
- An AI: an OpenRouter key is enough, or an Anthropic key, or any OpenAI-compatible service (docs/ai-providers.md).
  You can also choose it later in Settings > AI and enrichment.
- For workflows and API emails: an Amazon SES or Resend account (docs/workflows.md and docs/api-emails.md).

## Install with Docker

1. Get the code on the server:

   ```sh
   git clone https://github.com/Mailfit-ai/Mailfit.ai.git mailfit
   cd mailfit
   ```

2. Create `.env` next to `docker-compose.yml`, readable by you only (`chmod 600 .env`):

   ```sh
   MAILFIT_DOMAIN=newsletter.example.com
   MASTER_KEY=           # output of: openssl rand -base64 32
   BETTER_AUTH_SECRET=   # output of: openssl rand -base64 32
   # AI (or leave empty and choose it in Settings > AI and enrichment):
   OPENROUTER_API_KEY=
   ```

   Keep a copy of `MASTER_KEY` somewhere safe: the credentials of your connected tools are encrypted with it, and a
   backup of the database is useless without it.

3. Start:

   ```sh
   docker compose up -d --build
   ```

   Caddy asks for the certificate on the first visit. Follow the start with `docker compose logs -f mailfit`: the
   last line says `listening on http://0.0.0.0:5310`, with the edition, the AI and the email driver in use.

4. Open `https://newsletter.example.com`. The first visit lands on sign-up: the account you create is the owner of
   the installation, and sign-up closes behind it.

5. Invite your teammates in Settings > Team: each invitation gives a link to copy and send them yourself. The link is
   the only way to create another account.

## Settings

Every variable is listed in `.env.example`. The ones that matter on a server:

| Variable | Default | On a server |
|---|---|---|
| `PUBLIC_URL` | `http://127.0.0.1:5311` | The public address, in `https://`. Required with `NODE_ENV=production`. `docker-compose.yml` builds it from `MAILFIT_DOMAIN`. |
| `TRUST_PROXY` | empty | Address (or network, `10.0.0.0/8` style) of the HTTPS proxy in front of Mailfit: `127.0.0.1` when it runs on the same machine, its Docker network otherwise (`docker-compose.yml` sets it). Required in production when `PUBLIC_URL` is in `https://`: without it, every visitor would seem to come from the proxy, and a stranger's failed sign-ins would lock the owner out. |
| `HOST` | `127.0.0.1` | Address the server listens on. `0.0.0.0` in a container (set by the `Dockerfile`), never on a machine reachable from the internet without a proxy. |
| `API_PORT` | `5310` | Port of the server. |
| `API_REQUESTS_PER_MINUTE`, `API_TEMPLATE_SENDS_PER_HOUR` | `600`, `10000` | Rates of the public API and the MCP server, for the whole installation ([docs/api-emails.md](api-emails.md#limits)). |
| `NODE_ENV` | empty | `production`: the server also serves the built interface (`dist/`), refuses an `http://` public address and asks for `TRUST_PROXY`. |
| `MAIL_DRIVER` | `journal` | Emails of the product itself (password reset, invitations, sending alerts): `resend` or `ses` with `MAIL_FROM` and their keys, `off`, or `journal` (nothing is sent, see below). |
| `AI_MODE`, `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` | empty | The AI (docs/ai-providers.md). Settings > AI and enrichment wins over them. Without any, the server starts and the interface says that no AI is set up. |

### Product emails without an email service

With `MAIL_DRIVER=journal` (the default), Mailfit sends nothing. Each product email writes its kind, its recipient and
its links in the server's output (`docker compose logs mailfit`) and in `data/product-emails.log`. A forgotten
password: ask for the link on the sign-in page, then read it there. Invitations do not need it: their link is shown
in Settings > Team. The page `/api/dev/emails` lists, to a signed-in person, the emails addressed to them only.

## What the public address unlocks

Without a public address, a real send cannot contain anything that points to the computer Mailfit runs on, since
readers could not open it. With one:

- the unsubscribe page hosted by Mailfit, and the images you upload to Mailfit, work in every email;
- the sending tools that report bounces and complaints by webhook (Resend among them) can reach Mailfit;
- real sends through Resend are no longer limited to test emails.

Amazon SES covers the unsubscribe link and the bounces itself, so it sends without a public address too. Open and
click statistics come from the sending tool, with or without a public address.

## Back up and restore

Everything is in the `mailfit-data` volume (`/app/data` in the container): the SQLite database `app.sqlite`, the
uploaded images (`media/`), the product email journal. The database runs in WAL mode: never copy `app.sqlite` while
Mailfit runs, take a consistent copy with SQLite's backup instead:

```sh
docker compose exec mailfit node -e "require('better-sqlite3')('data/app.sqlite').backup('data/backup.sqlite').then(() => console.log('backup written'))"
docker compose cp mailfit:/app/data/backup.sqlite ./mailfit-backup.sqlite
docker compose cp mailfit:/app/data/media ./mailfit-media
```

Keep these files with `.env` (or at least `MASTER_KEY`).

To restore, stop Mailfit, put the copy in place of the database (and the images back), then start again:

```sh
docker compose stop mailfit
docker compose run --rm --no-deps -v "$PWD/mailfit-backup.sqlite:/restore.sqlite:ro" mailfit \
  sh -c "cp /restore.sqlite data/app.sqlite && rm -f data/app.sqlite-wal data/app.sqlite-shm"
docker compose start mailfit
```

## Update

```sh
git pull
docker compose up -d --build
```

The database is migrated when the server starts. Sends that a restart interrupted are paused, never resumed on their
own: resume them from the newsletter. Back up before an update.

## Without Docker

Node.js 26 (the version in `.nvmrc`), then:

```sh
npm ci
npm run setup     # creates .env with MASTER_KEY and BETTER_AUTH_SECRET
npm run build     # the interface, in dist/
NODE_ENV=production PUBLIC_URL=https://newsletter.example.com TRUST_PROXY=127.0.0.1 npm start
```

The server listens on `127.0.0.1:5310` and serves the interface, `/api`, `/v1` (public API) and `/mcp` (MCP server).
Put an HTTPS proxy in front of it on the same machine, for example Caddy:

```
newsletter.example.com {
	reverse_proxy 127.0.0.1:5310 {
		flush_interval -1
	}
}
```

Run a single process: the database is one SQLite file, and the scheduled tasks (sends, syncs, workflows) run inside
it. Keep it running with the service manager of your system (systemd, for example), and back up `data/` as above,
with `node -e` run from the Mailfit folder.
