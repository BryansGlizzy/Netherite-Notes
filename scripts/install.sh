#!/usr/bin/env bash
# All-in-one installer and updater for Netherite Notes (systemd).
#
# Fresh install:
#   sudo ./scripts/install.sh [--dir /opt/netherite-notes] [--user netherite]
#
# Existing install (stops service -> backs up DB -> git pull -> npm ci & build -> restarts -> verifies health):
#   sudo ./scripts/install.sh

set -euo pipefail

REPO_URL_DEFAULT="https://github.com/BryansGlizzy/Netherite-Notes.git"
DEFAULT_INSTALL_DIR="/opt/netherite-notes"
SERVICE_NAME="${SERVICE_NAME:-netherite-notes}"
INSTALL_DIR="${INSTALL_DIR:-}"
SERVICE_USER="${SERVICE_USER:-}"
REPO_URL="${REPO_URL:-$REPO_URL_DEFAULT}"
BRANCH="${BRANCH:-}"
SKIP_PULL="${SKIP_PULL:-0}"

usage() {
  cat <<'EOF'
Usage: sudo ./scripts/install.sh [options]

Installs Netherite Notes with systemd (netherite-notes.service), or safely
updates an existing installation (stop service -> DB backup -> git pull ->
npm ci -> npm run build -> restart service -> health check).

Options:
  --dir <path>       Installation directory (auto-detected if run inside repo, else /opt/netherite-notes)
  --user <name>      System user to run the service as (default: existing unit User or "netherite")
  --repo <url>       Git repository URL for fresh installs
  --branch <name>    Git branch to clone/pull (default: current branch or "main")
  --service <name>   Systemd unit name without .service (default: netherite-notes)
  --skip-pull        Skip git pull during an update (deploy current working tree)
  -h, --help         Show this help message
EOF
}

log()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mWARN:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)       [[ $# -ge 2 ]] || die "--dir requires a path"; INSTALL_DIR="$2"; shift 2 ;;
    --user)      [[ $# -ge 2 ]] || die "--user requires a username"; SERVICE_USER="$2"; shift 2 ;;
    --repo)      [[ $# -ge 2 ]] || die "--repo requires a URL"; REPO_URL="$2"; shift 2 ;;
    --branch)    [[ $# -ge 2 ]] || die "--branch requires a branch name"; BRANCH="$2"; shift 2 ;;
    --service)   [[ $# -ge 2 ]] || die "--service requires a name"; SERVICE_NAME="$2"; shift 2 ;;
    --skip-pull) SKIP_PULL=1; shift ;;
    -h|--help)   usage; exit 0 ;;
    *)           die "Unknown option: $1 (run with --help)" ;;
  esac
done

[[ "${EUID}" -eq 0 ]] || die "Please run as root (e.g. sudo $0 $*)"

for cmd in git node npm systemctl openssl; do
  command -v "$cmd" >/dev/null 2>&1 || die "Required command not found: $cmd"
done

NODE_BIN="$(command -v node)"
NODE_MAJOR="$("$NODE_BIN" -p "process.versions.node.split('.')[0]")"
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  die "Node.js 22+ is required (found $("$NODE_BIN" -v) at $NODE_BIN)"
fi

# Auto-detect existing repo root when invoked from inside a Netherite Notes checkout.
if [[ -z "$INSTALL_DIR" ]]; then
  SCRIPT_REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd || true)"
  if [[ -n "$SCRIPT_REPO_DIR" && -f "$SCRIPT_REPO_DIR/package.json" && -f "$SCRIPT_REPO_DIR/server.js" ]] \
     && grep -q '"name"[[:space:]]*:[[:space:]]*"netherite-notes"' "$SCRIPT_REPO_DIR/package.json"; then
    INSTALL_DIR="$SCRIPT_REPO_DIR"
  else
    INSTALL_DIR="$DEFAULT_INSTALL_DIR"
  fi
fi
INSTALL_DIR="${INSTALL_DIR%/}"
[[ -n "$INSTALL_DIR" ]] || INSTALL_DIR="/"

UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}.service"

# Determine service user: explicit flag -> existing systemd unit -> "netherite"
if [[ -z "$SERVICE_USER" ]]; then
  if [[ -f "$UNIT_FILE" ]]; then
    SERVICE_USER="$(awk -F= '/^[[:space:]]*User=/{print $2; exit}' "$UNIT_FILE" | tr -d '[:space:]')"
  fi
  SERVICE_USER="${SERVICE_USER:-netherite}"
fi

read_env_var() {
  local key="$1"
  local default_val="${2:-}"
  local env_file="${INSTALL_DIR}/.env"
  if [[ ! -f "$env_file" ]]; then
    printf '%s' "$default_val"
    return
  fi
  local line
  line="$(grep -E "^[[:space:]]*${key}=" "$env_file" | tail -n 1 || true)"
  if [[ -z "$line" ]]; then
    printf '%s' "$default_val"
    return
  fi
  local val="${line#*=}"
  val="${val#"${val%%[![:space:]]*}"}"
  val="${val%"${val##*[![:space:]]}"}"
  if [[ "$val" =~ ^\"(.*)\"$ ]]; then
    val="${BASH_REMATCH[1]}"
  elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
    val="${BASH_REMATCH[1]}"
  fi
  printf '%s' "${val:-$default_val}"
}

resolve_path() {
  local p="$1"
  if [[ "$p" == /* ]]; then
    printf '%s' "$p"
  else
    printf '%s' "${INSTALL_DIR}/${p#./}"
  fi
}

run_git() {
  local origin_url=""
  if [[ -d "${INSTALL_DIR}/.git" ]]; then
    origin_url="$(git -c safe.directory="$INSTALL_DIR" -C "$INSTALL_DIR" remote get-url origin 2>/dev/null || true)"
  else
    origin_url="$REPO_URL"
  fi

  # Use SUDO_USER for SSH remotes so their SSH agent / keys remain available.
  if [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != "root" && ( "$origin_url" == git@* || "$origin_url" == ssh://* ) ]]; then
    su -s /bin/bash "$SUDO_USER" -c 'SSH_AUTH_SOCK="$1" git -c safe.directory="$2" "${@:3}"' _ "${SSH_AUTH_SOCK:-}" "$INSTALL_DIR" "$@"
  else
    git -c safe.directory="$INSTALL_DIR" "$@"
  fi
}

ensure_service_user() {
  if [[ "$SERVICE_USER" != "root" ]] && ! id "$SERVICE_USER" >/dev/null 2>&1; then
    log "Creating system user '${SERVICE_USER}'"
    local nologin_shell="/usr/sbin/nologin"
    [[ -x "$nologin_shell" ]] || nologin_shell="/sbin/nologin"
    [[ -x "$nologin_shell" ]] || nologin_shell="/bin/false"
    useradd --system --home-dir "$INSTALL_DIR" --shell "$nologin_shell" "$SERVICE_USER"
  fi
  SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
}

stop_existing_services() {
  if systemctl list-unit-files "${SERVICE_NAME}.service" >/dev/null 2>&1 \
     && systemctl is-active --quiet "${SERVICE_NAME}.service"; then
    log "Stopping existing service (${SERVICE_NAME}.service)"
    systemctl stop "${SERVICE_NAME}.service"
  fi

  # Stop legacy netherite.service if it shares this directory to avoid port conflicts.
  if [[ "$SERVICE_NAME" != "netherite" ]] && systemctl is-active --quiet "netherite.service"; then
    local legacy_wd
    legacy_wd="$(systemctl show -p WorkingDirectory --value netherite.service 2>/dev/null || true)"
    if [[ "$legacy_wd" == "$INSTALL_DIR" ]]; then
      log "Stopping legacy netherite.service pointing at ${INSTALL_DIR}"
      systemctl stop netherite.service
      systemctl disable netherite.service || true
    fi
  fi
}

backup_database() {
  local raw_db raw_backup abs_db abs_backup
  raw_db="$(read_env_var "DB_PATH" "./obsidian.db")"
  raw_backup="$(read_env_var "BACKUP_DIR" "./backups")"
  abs_db="$(resolve_path "$raw_db")"
  abs_backup="$(resolve_path "$raw_backup")"

  if [[ ! -f "$abs_db" ]]; then
    log "No existing database at ${abs_db}; skipping backup"
    return
  fi

  log "Backing up database (${abs_db})"
  if [[ -f "${INSTALL_DIR}/scripts/db-backup.js" && -d "${INSTALL_DIR}/node_modules/sqlite3" ]]; then
    if (cd "$INSTALL_DIR" && DB_PATH="$abs_db" BACKUP_DIR="$abs_backup" npm run db:backup); then
      return
    fi
    warn "npm run db:backup failed; falling back to direct file copy (service is stopped)"
  fi

  mkdir -p "$abs_backup"
  chmod 700 "$abs_backup"
  local stamp dest
  stamp="$(date +%Y%m%d-%H%M%S)"
  dest="${abs_backup}/obsidian-preupdate-${stamp}.db"
  cp -p "$abs_db" "$dest"
  chmod 600 "$dest"
  for suffix in -wal -shm; do
    if [[ -f "${abs_db}${suffix}" ]]; then
      cp -p "${abs_db}${suffix}" "${dest}${suffix}"
      chmod 600 "${dest}${suffix}"
    fi
  done
  log "Backup written: ${dest}"
}

ensure_env_file() {
  local env_file="${INSTALL_DIR}/.env"
  if [[ ! -f "$env_file" ]]; then
    [[ -f "${INSTALL_DIR}/.env.example" ]] || die "Missing .env and .env.example in ${INSTALL_DIR}"
    log "Creating .env from .env.example with generated secrets"
    cp "${INSTALL_DIR}/.env.example" "$env_file"
    local jwt_secret token_secret
    jwt_secret="$(openssl rand -hex 32)"
    token_secret="$(openssl rand -hex 32)"
    sed -i -E "s|^JWT_SECRET=.*|JWT_SECRET=${jwt_secret}|" "$env_file"
    sed -i -E "s|^TOKEN_SECRET=.*|TOKEN_SECRET=${token_secret}|" "$env_file"
  fi
  chmod 600 "$env_file"
}

install_dependencies_and_build() {
  log "Installing npm dependencies"
  if [[ -f "${INSTALL_DIR}/package-lock.json" ]]; then
    (cd "$INSTALL_DIR" && npm ci)
  else
    (cd "$INSTALL_DIR" && npm install)
  fi

  log "Building production client and service worker"
  (cd "$INSTALL_DIR" && npm run build)
}

write_systemd_unit() {
  local raw_db raw_backup abs_db abs_backup db_dir backup_dir
  raw_db="$(read_env_var "DB_PATH" "./obsidian.db")"
  raw_backup="$(read_env_var "BACKUP_DIR" "./backups")"
  abs_db="$(resolve_path "$raw_db")"
  abs_backup="$(resolve_path "$raw_backup")"
  db_dir="$(dirname "$abs_db")"
  backup_dir="$abs_backup"

  local protect_home="true"
  for p in "$INSTALL_DIR" "$db_dir" "$backup_dir"; do
    if [[ "$p" == /home/* || "$p" == /root/* || "$p" == "/home" || "$p" == "/root" ]]; then
      protect_home="false"
      break
    fi
  done

  local -a rw_paths=("$INSTALL_DIR")
  [[ "$db_dir" == "$INSTALL_DIR"* ]] || rw_paths+=("$db_dir")
  [[ "$backup_dir" == "$INSTALL_DIR"* || "$backup_dir" == "$db_dir" ]] || rw_paths+=("$backup_dir")
  local rw_joined
  rw_joined="${rw_paths[*]}"

  log "Writing systemd unit ${UNIT_FILE}"
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Netherite Notes
After=network.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
WorkingDirectory=${INSTALL_DIR}
Environment=NODE_ENV=production
ExecStart=${NODE_BIN} server.js
Restart=on-failure
RestartSec=3

# Sandboxing: write access restricted to the app, database, and backup paths
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=${protect_home}
ReadWritePaths=${rw_joined}
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

[Install]
WantedBy=multi-user.target
EOF
  chmod 644 "$UNIT_FILE"
}

verify_health() {
  local port host health_host health_url
  port="$(read_env_var "PORT" "20100")"
  host="$(read_env_var "HOST" "127.0.0.1")"
  if [[ -z "$host" || "$host" == "0.0.0.0" || "$host" == "::" ]]; then
    health_host="127.0.0.1"
  else
    health_host="$host"
  fi
  health_url="http://${health_host}:${port}"

  log "Verifying health at ${health_url}/api/v1/health"
  local attempt=1
  local max_attempts=15
  while [[ $attempt -le $max_attempts ]]; do
    if (cd "$INSTALL_DIR" && node scripts/smoke-test.js --url="$health_url" >/dev/null 2>&1); then
      (cd "$INSTALL_DIR" && node scripts/smoke-test.js --url="$health_url")
      return 0
    fi
    sleep 1
    attempt=$((attempt + 1))
  done

  warn "Health check failed after ${max_attempts}s. Service status and recent logs:"
  systemctl status "${SERVICE_NAME}.service" --no-pager || true
  journalctl -u "${SERVICE_NAME}.service" --no-pager -n 40 || true
  exit 1
}

# --- Main Flow ---

IS_EXISTING=0
if [[ -d "${INSTALL_DIR}/.git" || -f "${INSTALL_DIR}/server.js" || -f "$UNIT_FILE" ]]; then
  IS_EXISTING=1
fi

if [[ "$IS_EXISTING" -eq 1 ]]; then
  log "Existing Netherite Notes installation detected at ${INSTALL_DIR}"

  if [[ -z "$BRANCH" ]]; then
    if [[ -d "${INSTALL_DIR}/.git" ]]; then
      BRANCH="$(git -c safe.directory="$INSTALL_DIR" -C "$INSTALL_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)"
      [[ "$BRANCH" != "HEAD" ]] || BRANCH="main"
    else
      BRANCH="main"
    fi
  fi

  stop_existing_services
  backup_database

  if [[ "$SKIP_PULL" -eq 0 ]]; then
    if [[ -d "${INSTALL_DIR}/.git" ]]; then
      dirty="$(git -c safe.directory="$INSTALL_DIR" -c core.filemode=false -C "$INSTALL_DIR" status --porcelain --untracked-files=no)"
      if [[ -n "$dirty" ]]; then
        die "Working tree in ${INSTALL_DIR} has uncommitted tracked changes. Commit/stash them or re-run with --skip-pull."
      fi
      log "Pulling latest changes from origin/${BRANCH}"
      run_git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH"
    else
      warn "${INSTALL_DIR} is not a git repository; skipping git pull"
    fi
  else
    log "Skipping git pull (--skip-pull)"
  fi

  ensure_env_file
  install_dependencies_and_build
  ensure_service_user

  log "Setting ownership on ${INSTALL_DIR} (${SERVICE_USER}:${SERVICE_GROUP})"
  chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "$INSTALL_DIR"
  chmod 600 "${INSTALL_DIR}/.env"

  write_systemd_unit
  systemctl daemon-reload
  systemctl enable "${SERVICE_NAME}.service"
  log "Restarting ${SERVICE_NAME}.service"
  systemctl restart "${SERVICE_NAME}.service"

  verify_health
  log "Update complete! (${SERVICE_NAME}.service is running and healthy)"
else
  BRANCH="${BRANCH:-main}"
  log "Fresh install -> ${INSTALL_DIR} (branch: ${BRANCH}, service: ${SERVICE_NAME}.service)"

  mkdir -p "$(dirname "$INSTALL_DIR")"
  run_git clone --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"

  ensure_env_file
  install_dependencies_and_build
  ensure_service_user

  log "Setting ownership on ${INSTALL_DIR} (${SERVICE_USER}:${SERVICE_GROUP})"
  chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "$INSTALL_DIR"
  chmod 600 "${INSTALL_DIR}/.env"

  write_systemd_unit
  systemctl daemon-reload
  log "Enabling and starting ${SERVICE_NAME}.service"
  systemctl enable --now "${SERVICE_NAME}.service"

  verify_health
  cat <<EOF

Installation complete!
  Service:   ${SERVICE_NAME}.service (systemctl status ${SERVICE_NAME})
  Logs:      journalctl -u ${SERVICE_NAME} -f
  Directory: ${INSTALL_DIR}

Next steps:
  1. Review ${INSTALL_DIR}/.env (APP_URL, ADMIN_EMAILS, TRUST_PROXY, SMTP_*).
  2. If you edit .env, restart the service: sudo systemctl restart ${SERVICE_NAME}
  3. Create an admin user: cd ${INSTALL_DIR} && sudo -u ${SERVICE_USER} npm run admin:create -- --email you@example.com --username you
  4. Inspect config health: cd ${INSTALL_DIR} && sudo -u ${SERVICE_USER} npm run doctor
EOF
fi
