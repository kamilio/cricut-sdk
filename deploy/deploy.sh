#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 ]]; then
  echo "Usage: $0 user@server" >&2
  exit 1
fi
target=$1
cd "$(dirname "$0")/.."
git diff --quiet HEAD -- . || { echo "Commit tracked changes before deploying." >&2; exit 1; }
revision=$(git rev-parse HEAD)
release=$(ssh "$target" 'mktemp -d /opt/cricut-mcp-release.XXXXXXXX')
[[ $release =~ ^/opt/cricut-mcp-release\.[A-Za-z0-9]+$ ]]
cleanup() {
  ssh "$target" "if [ \"\$(readlink -f /opt/cricut-mcp)\" != '$release' ]; then rm -rf -- '$release'; fi"
}
trap cleanup EXIT
git archive "$revision" | ssh "$target" "tar -xf - -C '$release'"
ssh "$target" bash -s -- "$release" "$revision" <<'REMOTE'
set -euo pipefail
release=$1
revision=$2
exec 9>/run/lock/cricut-mcp-deploy.lock
flock -n 9 || { echo 'Another deployment is running.' >&2; exit 1; }
cd "$release"
curl --fail --silent --show-error --location \
  https://nodejs.org/dist/v26.15.0/node-v26.15.0-linux-x64.tar.xz -o node.tar.xz
printf '%s\n' '8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6  node.tar.xz' | sha256sum -c -
mkdir node
tar -xJf node.tar.xz --strip-components=1 -C node
rm node.tar.xz
export PATH="$release/node/bin:$PATH"
npm ci --no-audit --no-fund
npm run build
npm run test:types
node --experimental-wasm-compilation-hints --test tests/*.test.mjs
printf '%s\n' "$revision" > REVISION
chmod 755 "$release"

previous=$(readlink -f /opt/cricut-mcp)
if [[ -f /etc/systemd/system/cricut-mcp.service ]]; then
  cp /etc/systemd/system/cricut-mcp.service previous.service
fi
switched=false
recover() {
  result=$?
  if (( result != 0 )); then
    if $switched; then
      systemctl stop cricut-mcp
      ln -sfn "$previous" /opt/cricut-mcp.next
      mv -Tf /opt/cricut-mcp.next /opt/cricut-mcp
    fi
    if [[ -f previous.service ]]; then
      install -m 644 previous.service /etc/systemd/system/cricut-mcp.service
      systemctl daemon-reload
    fi
    systemctl start cricut-mcp
    echo 'Deployment failed. Previous release retained.' >&2
  fi
  exit "$result"
}
trap recover EXIT
install -m 644 deploy/cricut-mcp.service /etc/systemd/system/cricut-mcp.service
install -m 644 deploy/cricut-mcp.logrotate /etc/logrotate-cricut-mcp.conf
install -m 644 deploy/cricut-mcp-logrotate.service deploy/cricut-mcp-logrotate.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now cricut-mcp-logrotate.timer
systemctl stop cricut-mcp
if [[ ! -L /opt/cricut-mcp ]]; then
  previous=$(mktemp -d /opt/cricut-mcp-release.XXXXXXXX)
  rmdir "$previous"
  mv /opt/cricut-mcp "$previous"
  switched=true
fi
ln -s "$release" /opt/cricut-mcp.next
mv -Tf /opt/cricut-mcp.next /opt/cricut-mcp
switched=true
systemctl start cricut-mcp
ready=false
for attempt in {1..30}; do
  if [[ $(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:8080/mcp || true) == 401 ]]; then
    ready=true
    break
  fi
  sleep 1
done
$ready || { echo 'MCP did not become ready.' >&2; exit 1; }
public_url=$(sed -n 's/^PUBLIC_URL=//p' /etc/cricut-mcp.env)
[[ $public_url == https://*/mcp ]]
curl --fail --silent --show-error --max-time 15 "${public_url%/mcp}/.well-known/oauth-authorization-server" > /dev/null
[[ $(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "$public_url") == 401 ]]
systemctl is-active --quiet cricut-mcp
trap - EXIT
rm -f previous.service
rm -rf -- "$previous"
printf 'Deployed %s\nMCP: %s\n' "$revision" "$public_url"
REMOTE
