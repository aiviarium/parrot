#!/usr/bin/env bash
# Exercise rookery-plugin/tasks/agents.yml against a throwaway Debian container using Ansible's Docker connection.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
IMAGE="${DEBIAN_IMAGE:-debian:bookworm-slim}"
CONTAINER="parrot-try-agents-$$"
WORKDIR="$(mktemp -d)"

cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$WORKDIR"
}
trap cleanup EXIT

cat >"$WORKDIR/playbook.yml" <<'YAML'
---
- name: Apply parrot/agents to test container
  hosts: all
  gather_facts: true
  tasks:
    - name: Run parrot/agents tasks
      ansible.builtin.include_tasks: "{{ rookery_plugin_dir }}/tasks/agents.yml"
YAML

cat >"$WORKDIR/ansible.cfg" <<'INI'
[defaults]
retry_files_enabled = False
host_key_checking = False
INI

echo "=== Starting $IMAGE container ($CONTAINER) ==="
docker run -d --rm --name "$CONTAINER" "$IMAGE" sleep infinity >/dev/null

echo "=== Bootstrapping packages and agent user ==="
docker exec "$CONTAINER" bash -euo pipefail -c '
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends ca-certificates curl tar unzip python3 >/dev/null
  useradd -m -s /bin/bash agent
'

run_apply() {
  local label="$1"
  local claude="$2"
  local codex="$3"
  local opencode="$4"
  local pi="$5"
  local gemini="$6"

  local extra_vars
  extra_vars=$(printf '{"rookery_user":"agent","rookery_plugin_dir":"%s","rookery_parrot_claude":%s,"rookery_parrot_codex":%s,"rookery_parrot_opencode":%s,"rookery_parrot_pi":%s,"rookery_parrot_gemini":%s}' \
    "$PLUGIN_DIR" "$claude" "$codex" "$opencode" "$pi" "$gemini")

  local start end elapsed log
  log="$WORKDIR/apply.log"
  start=$(date +%s)
  echo ""
  echo "=== $label ==="
  ANSIBLE_CONFIG="$WORKDIR/ansible.cfg" ansible-playbook \
    -i "${CONTAINER}," \
    -c community.docker.docker \
    -e "$extra_vars" \
    "$WORKDIR/playbook.yml" | tee "$log"
  end=$(date +%s)
  elapsed=$((end - start))
  echo "--- $label finished in ${elapsed}s ---"
  LAST_LOG="$log"
}

check_present() {
  local cli="$1"
  docker exec "$CONTAINER" runuser -u agent -- "/usr/local/bin/$cli" --version
  docker exec "$CONTAINER" test -f "/var/lib/parrot-agents/$cli"
}

check_absent() {
  local cli="$1"
  docker exec "$CONTAINER" bash -euo pipefail -c "
    test ! -e '/usr/local/bin/$cli'
    test ! -e '/var/lib/parrot-agents/$cli'
  "
}

# Run 1: enable all five CLIs.
run_apply "Run 1: install all five CLIs" true true true true true
for cli in claude codex opencode pi gemini; do
  check_present "$cli"
done

# Seed dummy credential/config files to prove uninstall never removes them.
docker exec "$CONTAINER" runuser -u agent -- bash -euo pipefail -c '
  mkdir -p ~/.claude ~/.codex ~/.config/parrot-test
  printf "claude-cred\n" > ~/.claude/.credentials.json
  printf "codex-auth\n" > ~/.codex/auth.json
  printf "config-keep\n" > ~/.config/parrot-test/config.json
'

# Run 2: apply again with all five enabled; expect zero changes.
run_apply "Run 2: idempotency check (all five enabled)" true true true true true
if ! grep -Eq "${CONTAINER}.*changed=0[[:space:]]+unreachable=0[[:space:]]+failed=0" "$LAST_LOG"; then
  echo "ERROR: Run 2 was not idempotent (expected changed=0)" >&2
  exit 1
fi

# Run 3: turn two off (opencode and pi) and verify only those are removed.
run_apply "Run 3: disable opencode and pi" true true false false true
for cli in claude codex gemini; do
  check_present "$cli"
done
for cli in opencode pi; do
  check_absent "$cli"
done
docker exec "$CONTAINER" bash -euo pipefail -c '
  test ! -e /home/agent/.opencode/bin/opencode
  test ! -e /home/agent/.local/bin/pi
  test ! -e /home/agent/.local/share/parrot/agents/pi
  test -f /home/agent/.claude/.credentials.json
  test -f /home/agent/.codex/auth.json
  test -f /home/agent/.config/parrot-test/config.json
'

# Run 4: install opencode by hand (no marker), keep opencode=false, verify it survives.
docker exec "$CONTAINER" bash -euo pipefail -c '
  runuser -u agent -- mkdir -p /home/agent/.opencode/bin
  cat > /home/agent/.opencode/bin/opencode <<EOF
#!/bin/sh
echo "hand-installed opencode 0.0.0"
EOF
  chown agent:agent /home/agent/.opencode/bin/opencode
  chmod 0755 /home/agent/.opencode/bin/opencode
  ln -sf /home/agent/.opencode/bin/opencode /usr/local/bin/opencode
'

run_apply "Run 4: opencode=false must preserve hand-installed opencode" true true false false true
docker exec "$CONTAINER" bash -euo pipefail -c '
  out="$(runuser -u agent -- /usr/local/bin/opencode --version)"
  test "$out" = "hand-installed opencode 0.0.0"
  test -x /home/agent/.opencode/bin/opencode
  test ! -e /var/lib/parrot-agents/opencode
'

echo ""
echo "=== All try-agents checks passed ==="
