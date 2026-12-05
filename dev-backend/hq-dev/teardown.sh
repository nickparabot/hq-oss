#!/usr/bin/env bash
# hq-dev/teardown.sh — destroy the throwaway hq-dev backend completely (SA-14).
# Idempotent. Root steps use sudo (Nick). Ends with a verification block; paste its output
# into the Kanban card.
set -uo pipefail
cd "$(dirname "$0")"
PIN=3ac54e1012be

echo "== 1. Containers, network, named volume (HERMES_HOME, device table, sessions), local images"
docker compose down --volumes --remove-orphans --rmi local
docker image rm -f "hqdev-hermes:$PIN" hqdev-stub-llm:local 2>/dev/null || true
docker network rm hqdev_hqdev-net 2>/dev/null || true
docker volume rm hqdev_hqdev-data 2>/dev/null || true

echo "== 2. Edge: remove the hq-dev site and reload Caddy (validate first)"
sudo rm -f /etc/caddy/sites.d/hq-dev.caddy
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy
sudo rm -f /var/log/caddy/hq-dev-access.log*

echo "== 3. Host firewall rule for br-hqdev"
while sudo iptables -C INPUT -i br-hqdev -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; do
  sudo iptables -D INPUT -i br-hqdev -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
done

echo "== 4. DNS (manual): delete the hq-dev.ourhost.example A record at the DNS provider."
echo "== 5. Any device paired with hq-dev holds a key for a backend that no longer exists:"
echo "      remove 'hq-dev' from the test phone's backend list."

echo "== VERIFY (all four must be empty / refused)"
echo "containers: $(docker ps -a --filter name=hqdev --format '{{.Names}}' | tr '\n' ' ')"
echo "volumes:    $(docker volume ls --filter name=hqdev --format '{{.Name}}' | tr '\n' ' ')"
echo "networks:   $(docker network ls --filter name=hqdev --format '{{.Name}}' | tr '\n' ' ')"
echo "fw rule:    $(sudo iptables -S INPUT | grep br-hqdev || true)"
echo "edge:       $(curl -s -o /dev/null -w '%{http_code}' --max-time 10 https://hq-dev.ourhost.example/api/plugins/hq/capabilities || true) (expect 000 once DNS is gone)"
