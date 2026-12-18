# Running T3 on an always-on home box

T3 is a long-running Node server that spawns local CLIs, writes files, uses a
SQLite database, and holds WebSockets. “Deploying” it means running it as a
service on a machine that stays on, with a persistent disk and your coding CLIs
installed and authenticated.

The runbook below targets **Ubuntu Server 24.04 LTS** and uses **Tailscale** for
remote access. A Windows/NSSM section is included at the end.

> ⚠️ T3 can run arbitrary commands through your CLIs. Treat the box as trusted:
> use a dedicated user, keep T3 on loopback or a private tailnet, and never
> expose it to the public internet without TLS + `T3_AUTH_TOKEN`.

---

## 1. Prepare the box

Any mini PC / laptop / NUC with 8 GB RAM and an SSD is enough; the CLIs you run
are the real load. Install the OS, set a hostname, and create a dedicated user:

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl ca-certificates build-essential sqlite3

sudo useradd --create-home --shell /bin/bash t3
sudo mkdir -p /opt/t3 /var/lib/t3 /srv/workspaces
sudo chown -R t3:t3 /opt/t3 /var/lib/t3 /srv/workspaces
```

## 2. Install Node 22+

Ubuntu’s packaged Node is too old (`node:sqlite` needs ≥ 22.5). Use NodeSource:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # v22.x — must be >= 22.5
```

## 3. Install and log into your CLIs

Install the CLIs you actually use. Known npm packages:

```bash
sudo npm install -g @openai/codex @anthropic-ai/claude-code opencode-ai
```

Install Antigravity (`agy`) and Clixad with their official installers. `agy`
installs as a single binary at `~/.local/bin/agy`; the bundled systemd unit
already puts `~/.local/bin` on the service `PATH`, so install it as `t3`.

Authenticate **as the `t3` user**, because CLI credentials are per-user:

```bash
sudo -iu t3
codex login --device-auth
claude auth login
opencode auth login   # interactive TUI — run it from an SSH terminal
exit
```

Check what T3 will detect later:

```bash
sudo -iu t3 bash -lc 'codex --version; claude --version; agy --version; opencode --version'
```

## 4. Install T3

```bash
sudo -u t3 git clone https://github.com/RITH-1437/T3.git /opt/t3
sudo -u t3 bash -lc 'cd /opt/t3 && npm install'
```

## 5. Configure `/opt/t3/.env`

```bash
sudo -u t3 cp /opt/t3/.env.example /opt/t3/.env
sudo -u t3 nano /opt/t3/.env
```

Recommended values:

```dotenv
T3_HOST=127.0.0.1
T3_PORT=7433
T3_ARCHIVE_PORT=7434
T3_DB_PATH=/var/lib/t3/t3.db
T3_ARCHIVE_DB_PATH=/var/lib/t3/t3-archive.db
T3_WORKSPACE_ROOT=/srv/workspaces
# Only needed if you access T3 through something other than localhost.
T3_AUTH_TOKEN=<output of: openssl rand -hex 32>
# With `tailscale serve`, the browser sends your tailnet hostname as Host.
T3_ALLOWED_HOSTS=<hostname>.<tailnet>.ts.net
T3_REQUIRE_COMMAND_APPROVAL=true
T3_AGENT_WRITE_ACCESS=true
T3_AGENT_FULL_ACCESS=false
T3_LOG_LEVEL=info
T3_LOG_RETENTION_DAYS=14
T3_CONTEXT_TOKEN_LIMIT=400000
```

```bash
sudo chown t3:t3 /opt/t3/.env
sudo chmod 600 /opt/t3/.env
```

Notes:
- Keep `T3_HOST=127.0.0.1`; expose it through Tailscale instead of opening ports.
- The archive port (7434) is server-to-server only; do not expose it.
- Use absolute DB paths so data survives updates in `/opt/t3`.

## 6. Install the systemd service

```bash
sudo cp /opt/t3/deploy/t3.service /etc/systemd/system/t3.service
sudo systemctl daemon-reload
sudo systemctl enable --now t3
```

Check it (the API requires the token when `T3_AUTH_TOKEN` is set):

```bash
TOKEN=$(sudo awk -F= '/^T3_AUTH_TOKEN=/{print $2}' /opt/t3/.env)
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7433/api/health; echo
curl -s -H "x-t3-token: $TOKEN" http://127.0.0.1:7434/archive/health; echo
journalctl -u t3 -f
```

The first start takes ~30 s while T3 probes each CLI (`--help`, `--version`,
auth status); the service is running during that time but the port is not open
yet. Later restarts do the same probe.

## 7. Remote access with Tailscale

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
sudo tailscale serve --bg 7433
sudo tailscale serve status
```

Open the HTTPS URL it prints. `tailscale serve` proxies to
`127.0.0.1:7433`, so T3 never listens on a public interface. Add that exact
hostname to `T3_ALLOWED_HOSTS` (step 5) or T3 will answer `421 Host not allowed`.

If you prefer the raw tailnet IP instead:

```dotenv
T3_HOST=100.x.y.z        # your tailscale0 address
T3_AUTH_TOKEN=<long random>
```

…then browse `http://100.x.y.z:7433` (WireGuard encrypts the traffic). Do **not**
use `tailscale funnel` — that publishes the UI to the public internet.

Firewall (optional, Tailscale manages its own interface):

```bash
sudo ufw allow OpenSSH
sudo ufw allow in on tailscale0
sudo ufw enable
```

## 8. Updates, backups, logs

```bash
# Update
sudo systemctl stop t3
sudo -u t3 git -C /opt/t3 pull --ff-only
sudo -u t3 bash -lc 'cd /opt/t3 && npm install'
sudo systemctl start t3

# Backup (safe while running; keep the .env too)
sudo mkdir -p /var/backups/t3
sudo sqlite3 /var/lib/t3/t3.db ".backup '/var/backups/t3/t3-$(date +%F).db'"
sudo sqlite3 /var/lib/t3/t3-archive.db ".backup '/var/backups/t3/archive-$(date +%F).db'"

# Logs
journalctl -u t3 -f
journalctl -u t3 --since '1 hour ago'
```

Cron example for a nightly DB backup:

```cron
0 3 * * * sqlite3 /var/lib/t3/t3.db ".backup '/var/backups/t3/t3-$(date +\%F).db'"
```

## 9. Windows box (NSSM)

If the always-on box runs Windows:

1. Install Node 22 LTS, Git, and your CLIs as the account that will own T3.
2. Clone to `C:\t3` and run `npm install` in it.
3. Create `C:\t3\.env` with forward-slash paths, e.g.
   `T3_DB_PATH=C:/t3/data/t3.db` and `T3_WORKSPACE_ROOT=C:/work`.
4. Install [NSSM](https://nssm.cc/) and register the service:

```powershell
nssm install T3 "C:\Program Files\nodejs\node.exe" "--experimental-sqlite --disable-warning=ExperimentalWarning src/server/start.js"
nssm set T3 AppDirectory C:\t3
nssm set T3 AppStdout C:\t3\data\t3.out.log
nssm set T3 AppStderr C:\t3\data\t3.err.log
nssm set T3 Start SERVICE_AUTO_START
nssm start T3
```

**Important:** a service running as `LocalSystem` cannot see the CLIs’ OAuth
login from your user profile. Run the service as the same user who logged in
(`nssm set T3 ObjectName "MACHINE\youruser" "password"` and grant “Log on as a
service”), or use Task Scheduler with *Run whether user is logged on or not*.

## 10. Docker on the home box (optional)

Docker is fine for the server, but CLI OAuth inside a container is painful:
mount the CLI auth directories (for example `~/.codex`, `~/.claude`,
`~/.config/opencode`) and a persistent volume for `/var/lib/t3`. Use
`restart: unless-stopped`, publish only `7433`, and keep `7434` on the compose
network. No Dockerfile is shipped yet; native install is the recommended path
for a home box because the CLIs need your real login.

## 11. WSL2 note (Windows laptop as the box)

If T3 runs inside WSL2 rather than a dedicated Linux machine:

- **WSL is not truly always-on.** It stops when Windows sleeps, hibernates, or shuts down. On AC power, set the Windows plan to never sleep, and trigger WSL at logon with Task Scheduler:
  `wsl.exe -d Ubuntu -u root --exec /bin/true`
  (an enabled systemd service then starts with the distro).
- **Enable systemd.** Add to `/etc/wsl.conf`:
  ```ini
  [boot]
  systemd=true
  ```
  then run `wsl --shutdown` in PowerShell and reopen Ubuntu. Verify with
  `ps -p 1 -o comm=` (should print `systemd`).
- **Install CLIs system-wide** (as root) so the service can find them. A
  user-level `~/.npm-global` prefix is not on systemd’s `PATH`; if you must use
  one, add `Environment=PATH=/home/t3/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`
  to the unit.
- **Do not `sudo` as `t3`.** The account is deliberately not in sudoers; after
  `sudo -iu t3` run commands directly.
- **Remote access:** run Tailscale on **Windows**, not inside WSL, and
  `tailscale serve --bg 7433`; Windows `localhostForwarding` normally reaches
  the WSL service. Add the tailnet hostname to `T3_ALLOWED_HOSTS`. If localhost
  forwarding misbehaves, install Tailscale inside WSL instead.
- **Keep the service on Linux paths** (`/opt/t3`, `/var/lib/t3`,
  `/srv/workspaces`), not `/mnt/c/...`; agents are much slower on the Windows
  filesystem.

---

## Checklist

- [ ] Node ≥ 22.5
- [ ] CLIs installed and authenticated as the `t3` user
- [ ] `/opt/t3/.env` with absolute `T3_DB_PATH`, `T3_ARCHIVE_DB_PATH`, `T3_WORKSPACE_ROOT`
- [ ] `systemctl enable --now t3`
- [ ] `/api/health` returns `ok: true`
- [ ] Tailscale `serve` (or tailnet bind) works from another device
- [ ] Nightly SQLite backup
- [ ] No public port 7433/7434
