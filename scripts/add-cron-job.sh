#!/bin/sh
set -eu

CRON_TAG="# obsidianscout-server-cron"
SERVICE_NAME="obsidianscout-server"
INTERVAL=1
MODE="install"
USE_SYSTEMD=0
INSTALL_DIR=""

usage() {
    cat <<'EOF'
Usage: ./add-cron-job.sh [options]

Creates cron jobs that start the ObsidianScout server on boot (@reboot) and
automatically restart it if it goes down.

Options:
  --dir <path>         ObsidianScout install directory (contains run.sh).
                       Auto-detected from the script directory or
                       /opt/obsidianscout-server if omitted.
  --interval <minutes> How often (1-59 minutes) to check if the server is
                       running and restart it if down (default: 1).
  --systemd            Manage the systemd service (obsidianscout-server)
                       instead of launching run.sh directly.
  --remove, --uninstall
                       Remove ObsidianScout cron jobs from the current crontab.
  --status             Show installed ObsidianScout cron jobs and current
                       server status.
  --ensure             Internal mode invoked by cron to start the server only
                       if it is not already running.
  -h, --help           Show this help message.

Examples:
  ./add-cron-job.sh
  ./add-cron-job.sh --dir /opt/obsidianscout-server --interval 2
  sudo ./add-cron-job.sh --systemd
  ./add-cron-job.sh --status
  ./add-cron-job.sh --remove
EOF
}

die() {
    printf 'Error: %s\n' "$1" >&2
    exit 1
}

while [ $# -gt 0 ]; do
    case "$1" in
        --dir)
            [ $# -ge 2 ] || die "--dir requires a path argument."
            INSTALL_DIR="$2"
            shift 2
            ;;
        --dir=*)
            INSTALL_DIR="${1#--dir=}"
            shift
            ;;
        --interval)
            [ $# -ge 2 ] || die "--interval requires a number between 1 and 59."
            INTERVAL="$2"
            shift 2
            ;;
        --interval=*)
            INTERVAL="${1#--interval=}"
            shift
            ;;
        --systemd)
            USE_SYSTEMD=1
            shift
            ;;
        --remove|--uninstall)
            MODE="remove"
            shift
            ;;
        --status)
            MODE="status"
            shift
            ;;
        --ensure)
            MODE="ensure"
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            die "Unknown option: $1 (use --help for usage)."
            ;;
    esac
done

case "$INTERVAL" in
    ''|*[!0-9]*)
        die "Invalid --interval value '$INTERVAL'. Must be an integer from 1 to 59."
        ;;
esac
if [ "$INTERVAL" -lt 1 ] || [ "$INTERVAL" -gt 59 ]; then
    die "Invalid --interval value '$INTERVAL'. Must be an integer from 1 to 59."
fi

resolve_script_path() {
    script_arg="$0"
    script_dir=$(CDPATH= cd -- "$(dirname -- "$script_arg")" && pwd)
    script_base=$(basename -- "$script_arg")
    printf '%s/%s\n' "$script_dir" "$script_base"
}

resolve_install_dir() {
    if [ -n "$INSTALL_DIR" ]; then
        if [ -d "$INSTALL_DIR" ]; then
            INSTALL_DIR=$(CDPATH= cd -- "$INSTALL_DIR" && pwd)
        else
            die "Install directory does not exist: $INSTALL_DIR"
        fi
        return 0
    fi

    script_dir=$(dirname -- "$(resolve_script_path)")
    if [ -f "$script_dir/run.sh" ]; then
        INSTALL_DIR="$script_dir"
    elif [ -f "/opt/obsidianscout-server/run.sh" ]; then
        INSTALL_DIR="/opt/obsidianscout-server"
    else
        die "Could not find run.sh in $script_dir or /opt/obsidianscout-server. Pass --dir <path>."
    fi
}

require_crontab() {
    if ! command -v crontab >/dev/null 2>&1; then
        die "'crontab' command not found. Install cron first (e.g. 'sudo apt install cron' or 'sudo dnf install cronie')."
    fi
}

# True when process $2 is the server the watchdog started in $1. A saved process ID alone proves nothing: after a crash
# or a reboot the system may have given it to an unrelated program.
is_server_process() {
    kill -0 "$2" 2>/dev/null || return 1

    pid_args=""
    if [ -r "/proc/$2/cmdline" ]; then
        pid_args=$(tr '\000' ' ' < "/proc/$2/cmdline" 2>/dev/null || true)
    fi
    if [ -z "$pid_args" ] && command -v ps >/dev/null 2>&1; then
        pid_args=$(ps -p "$2" -o args= 2>/dev/null || true)
    fi
    case "$pid_args" in
        *run.sh*|*obsidianscout-server*) ;;
        *) return 1 ;;
    esac

    # Another program's run.sh runs in another folder.
    pid_dir=$(readlink "/proc/$2/cwd" 2>/dev/null || true)
    [ -z "$pid_dir" ] || [ "$pid_dir" = "$(CDPATH= cd -- "$1" && pwd -P)" ]
}

is_running_process() {
    lock_file="$1/.obsidianscout-cron.lock"
    pid_file="$1/logs/cron-runner.pid"

    if command -v flock >/dev/null 2>&1 && [ -f "$lock_file" ]; then
        if ! flock -n "$lock_file" true 2>/dev/null; then
            return 0
        fi
    fi

    if [ -f "$pid_file" ]; then
        saved_pid=$(cat "$pid_file" 2>/dev/null || true)
        case "$saved_pid" in
            ''|*[!0-9]*) ;;
            *)
                if is_server_process "$1" "$saved_pid"; then
                    return 0
                fi
                ;;
        esac
    fi

    if command -v pgrep >/dev/null 2>&1; then
        if pgrep -f 'obsidianscout-server\.jar|obsidianscout-server-native' >/dev/null 2>&1; then
            return 0
        fi
    fi

    return 1
}

ensure_running() {
    export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$HOME/.graalvm/graalvm-jdk-25/bin${PATH:+:$PATH}"

    if [ "$USE_SYSTEMD" -eq 1 ]; then
        if ! command -v systemctl >/dev/null 2>&1; then
            die "systemctl not found."
        fi
        if systemctl is-active --quiet "$SERVICE_NAME"; then
            exit 0
        fi
        systemctl start "$SERVICE_NAME"
        exit 0
    fi

    resolve_install_dir
    run_script="$INSTALL_DIR/run.sh"
    [ -f "$run_script" ] || die "run.sh not found in $INSTALL_DIR."
    chmod +x "$run_script" 2>/dev/null || true

    log_dir="$INSTALL_DIR/logs"
    log_file="$log_dir/cron.log"
    lock_file="$INSTALL_DIR/.obsidianscout-cron.lock"
    pid_file="$log_dir/cron-runner.pid"
    mkdir -p "$log_dir"

    if is_running_process "$INSTALL_DIR"; then
        exit 0
    fi

    timestamp=$(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null || date)
    printf '[%s] [cron] ObsidianScout server not running; starting %s\n' "$timestamp" "$run_script" >> "$log_file"

    if command -v flock >/dev/null 2>&1; then
        nohup flock -n "$lock_file" /bin/sh -c 'cd "$1" && echo $$ > "$1/logs/cron-runner.pid" && exec ./run.sh >> "$1/logs/cron.log" 2>&1' _ "$INSTALL_DIR" </dev/null >/dev/null 2>&1 &
    else
        nohup /bin/sh -c 'cd "$1" && echo $$ > "$1/logs/cron-runner.pid" && exec ./run.sh >> "$1/logs/cron.log" 2>&1' _ "$INSTALL_DIR" </dev/null >/dev/null 2>&1 &
    fi
    exit 0
}

show_status() {
    require_crontab
    echo "=== ObsidianScout Cron Jobs ==="
    existing=$( (crontab -l 2>/dev/null || true) | grep -F "$CRON_TAG" || true )
    if [ -n "$existing" ]; then
        printf '%s\n' "$existing"
    else
        echo "(none installed for user $(id -un))"
    fi

    echo "=== Server Status ==="
    if [ "$USE_SYSTEMD" -eq 1 ]; then
        if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet "$SERVICE_NAME"; then
            echo "systemd service '$SERVICE_NAME': active"
        else
            echo "systemd service '$SERVICE_NAME': inactive"
        fi
    else
        if [ -n "$INSTALL_DIR" ]; then
            resolve_install_dir
        else
            script_dir=$(dirname -- "$(resolve_script_path)")
            if [ -f "$script_dir/run.sh" ]; then
                INSTALL_DIR="$script_dir"
            elif [ -f "/opt/obsidianscout-server/run.sh" ]; then
                INSTALL_DIR="/opt/obsidianscout-server"
            fi
        fi

        if [ -n "$INSTALL_DIR" ] && is_running_process "$INSTALL_DIR"; then
            echo "process: running (dir: $INSTALL_DIR)"
        elif [ -n "$INSTALL_DIR" ]; then
            echo "process: not running (dir: $INSTALL_DIR)"
        else
            echo "process: unknown (pass --dir <path> to check)"
        fi
    fi
}

remove_cron() {
    require_crontab
    filtered=$( (crontab -l 2>/dev/null || true) | grep -vF "$CRON_TAG" || true )
    if [ -n "$filtered" ]; then
        printf '%s\n' "$filtered" | crontab -
    else
        crontab -r 2>/dev/null || true
    fi
    echo "Removed ObsidianScout cron jobs from crontab for user $(id -un)."
}

install_cron() {
    require_crontab
    script_path=$(resolve_script_path)
    chmod +x "$script_path" 2>/dev/null || true

    if [ "$INTERVAL" -eq 1 ]; then
        schedule="* * * * *"
    else
        schedule="*/$INTERVAL * * * *"
    fi

    if [ "$USE_SYSTEMD" -eq 1 ]; then
        command -v systemctl >/dev/null 2>&1 || die "systemctl not found."
        if [ "$(id -u)" -ne 0 ]; then
            echo "Warning: Not running as root. 'systemctl start $SERVICE_NAME' usually requires root's crontab (sudo ./add-cron-job.sh --systemd)." >&2
        fi
        job_cmd="\"$script_path\" --ensure --systemd"
    else
        resolve_install_dir
        [ -f "$INSTALL_DIR/run.sh" ] || die "run.sh not found in $INSTALL_DIR."
        chmod +x "$INSTALL_DIR/run.sh" 2>/dev/null || true
        job_cmd="\"$script_path\" --ensure --dir \"$INSTALL_DIR\""
    fi

    reboot_line="@reboot $job_cmd $CRON_TAG"
    watchdog_line="$schedule $job_cmd $CRON_TAG"

    existing=$( (crontab -l 2>/dev/null || true) | grep -vF "$CRON_TAG" || true )
    if [ -n "$existing" ]; then
        printf '%s\n%s\n%s\n' "$existing" "$reboot_line" "$watchdog_line" | crontab -
    else
        printf '%s\n%s\n' "$reboot_line" "$watchdog_line" | crontab -
    fi

    echo "=== ObsidianScout Cron Jobs Installed (user: $(id -un)) ==="
    printf '%s\n' "$reboot_line"
    printf '%s\n' "$watchdog_line"
    if [ "$USE_SYSTEMD" -eq 0 ]; then
        echo "Logs: $INSTALL_DIR/logs/cron.log"
    fi
    echo "To check status: \"$script_path\" --status"
    echo "To remove:       \"$script_path\" --remove"
}

case "$MODE" in
    ensure)  ensure_running ;;
    status)  show_status ;;
    remove)  remove_cron ;;
    install) install_cron ;;
esac
