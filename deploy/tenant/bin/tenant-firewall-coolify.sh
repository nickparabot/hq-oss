#!/usr/bin/env bash
# tenant-firewall-coolify.sh: tenant-only iptables rules for N HQ tenants on one Coolify host
# (card t_c05cd835 for the single-tenant version, t_404e34cf for multi-tenant).
#
#   tenant-firewall-coolify.sh [--apply] [options]    apply (idempotent, additive per tenant: a tenant
#                                                    whose rules already match the conf is not touched)
#   tenant-firewall-coolify.sh --remove [options]     rollback: delete exactly what apply added
#   tenant-firewall-coolify.sh --status [options]     print our chains, counters and the networks
#   tenant-firewall-coolify.sh --print  [options]     print the rules apply would install (no root)
#
# Options:
#   --conf FILE    tenant registry on this host (default /etc/hq-tenant-firewall/tenants.conf).
#                  ONE line per tenant, rendered from the operator's registry by
#                  deploy/tenant/bin/tenant-firewall-conf:
#                      net_id slug hermes_ip subnet gateway ip_range bridges coolify_net coolify_subnet \
#                        [allow_host_443=yes|no]
#                  e.g. 0 ayandas-salon 10.201.1.10 10.201.1.0/24 10.201.1.1 10.201.1.128/25 \
#                           hqt0,hqt0c 000000000000000000000000 10.201.2.0/24 allow_host_443=no
#                  `#` starts a comment. Bridges are the stack bridge, then Coolify's (hqt<n>, hqt<n>c).
#                  The 10th field is OPTIONAL and defaults to allow_host_443=no, so a conf rendered
#                  before this field existed keeps rendering the same rules.
#   --host-ip IP   host public IPv4 (default: source address of the default route)
#
# Why it looks like this (docs/runbooks/tenant-host.md, "Firewall"):
# - Coolify 4.5.3 renders its stack network as `external: true` with every service's entry nulled, so
#   neither its subnet nor a service address can be pinned from compose. The template therefore adds
#   one network per tenant (pinned subnet, hermes at a fixed ipv4_address, its own bridge) and this
#   script pre-creates Coolify's network per tenant as `--internal` (no route out). hermes's default
#   route is then always its own stack bridge, so everything hermes opens beyond its own two subnets
#   has source <hermes_ip>.
# - Rules are keyed on SOURCE (<hermes_ip>, plus that tenant's internal Coolify subnet for INPUT).
#   Traefik (coolify-proxy) -> edge -> hermes is bridged inside the tenant subnets; if br_netfilter
#   makes that traffic visible to iptables, the intra-tenant RETURNs keep it flowing.
# - Every tenant gets its OWN chains (HQT<n>-*) and its own jumps, so tenants never share a rule set:
#   A's chain only ever sees A's sources, its intra-tenant RETURNs are scoped to A's own subnets, and
#   anything A sends towards B (10.201.x sits inside 10.0.0.0/8) reaches A's DROP.
# - Only our own chains are created/flushed. INPUT and DOCKER-USER get one jump each per source, at
#   position 1; nothing else in any table is touched. The coolify container (SSH to host :22) is not
#   matched by any rule.
# - apply is ADDITIVE PER TENANT. One fingerprint file per tenant ($STATE_DIR/<net>-<slug>.sha256, the
#   hash of exactly the rules that tenant gets) records what was installed for it; a tenant whose
#   fingerprint matches the conf AND whose chains still pass a spot check is left completely alone.
#   So adding tenant N to the conf rebuilds only tenant N: tenant N-1 keeps its live rules and its
#   counters, there is no window in which its traffic is unfiltered, and `--apply` twice is a no-op.
#   A tenant removed from the conf has its chains and jumps swept; a tenant whose conf line changed
#   (new address, new --host-ip, allow_host_443 flipped) is rebuilt from scratch.
set -euo pipefail

CONF=/etc/hq-tenant-firewall/tenants.conf
HOST_IP=
MODE=apply

# Destinations a tenant may never reach (card t_c05cd835 + the host's public IP, added below).
BLOCKED=(0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24
         192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4)
LOGLIM=(-m limit --limit 10/min --limit-burst 20)
NET_LABEL=hq.tenant.created-by=tenant-firewall-coolify

die() { echo "tenant-firewall-coolify: $*" >&2; exit 2; }
usage() { sed -n '2,22p' "$0" >&2; exit 2; }

while (($#)); do
  case "$1" in
    --apply) MODE=apply ;;
    --remove) MODE=remove ;;
    --status) MODE=status ;;
    --print) MODE=print ;;
    --conf) CONF=${2:?}; shift ;;
    --host-ip) HOST_IP=${2:?}; shift ;;
    -h|--help) usage ;;
    -*) die "unknown option $1" ;;
    *) die "unexpected argument $1: tenants come from --conf" ;;
  esac
  shift
done

ipv4='^((25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])$'
cidr4() { [[ ${1%/*} =~ $ipv4 && $1 == */* && ${1#*/} =~ ^([0-9]|[12][0-9]|3[0-2])$ ]]; }
[[ -f $CONF ]] || die "no tenant registry at $CONF"
if [[ -z $HOST_IP ]]; then
  HOST_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')
fi
[[ $HOST_IP =~ $ipv4 ]] || die "cannot work out the host public IP; pass --host-ip"
[[ $MODE == print || $MODE == status || $EUID -eq 0 ]] || die "run as root"

# ------------------------------------------------------------------ registry
T_NET=(); T_SLUG=(); T_IP=(); T_SUB=(); T_GW=(); T_RANGE=(); T_STACKBR=(); T_CBR=(); T_CNET=(); T_CSUB=()
T_H443=()
lineno=0
while read -r line; do
  lineno=$((lineno + 1))
  line=${line%%#*}
  read -r -a f <<<"$line"
  ((${#f[@]})) || continue
  ((${#f[@]} == 9 || ${#f[@]} == 10)) || die "$CONF:$lineno: want 9 fields (net_id slug hermes_ip subnet gateway ip_range bridges coolify_net coolify_subnet) and optionally a 10th allow_host_443=yes|no, got ${#f[@]}"
  n=${f[0]} slug=${f[1]} ip=${f[2]} sub=${f[3]} gw=${f[4]} range=${f[5]} brs=${f[6]} cnet=${f[7]} csub=${f[8]}
  [[ $n =~ ^(0|[1-9][0-9]?|1[01][0-9]|12[0-6])$ ]] || die "$CONF:$lineno: bad net_id $n"
  [[ $slug =~ ^[a-z][a-z0-9-]{2,40}$ ]] || die "$CONF:$lineno: bad slug $slug"
  [[ $ip =~ $ipv4 ]] || die "$CONF:$lineno: bad hermes ip $ip"
  cidr4 "$sub" || die "$CONF:$lineno: bad subnet $sub"
  cidr4 "$csub" || die "$CONF:$lineno: bad coolify subnet $csub"
  cidr4 "$range" || die "$CONF:$lineno: bad ip_range $range"
  [[ $gw =~ $ipv4 ]] || die "$CONF:$lineno: bad gateway $gw"
  [[ $cnet =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || die "$CONF:$lineno: bad coolify network $cnet"
  # G4 broker exemption (card t_f90ac756): per tenant, explicit, and off unless the conf says yes.
  h443=${f[9]:-allow_host_443=no}
  [[ $h443 =~ ^allow_host_443=(yes|no)$ ]] || die "$CONF:$lineno: bad 10th field $h443 (want allow_host_443=yes or allow_host_443=no)"
  h443=${h443#allow_host_443=}
  IFS=, read -r -a br <<<"$brs"
  ((${#br[@]} == 2)) || die "$CONF:$lineno: bridges want stack,coolify (got $brs)"
  for b in "${br[@]}"; do [[ $b =~ ^[a-zA-Z0-9_.-]{1,15}$ ]] || die "$CONF:$lineno: bad bridge name: $b"; done
  # hermes must sit inside its own stack subnet; nothing may be reused across tenants on this host.
  python3 - "$ip" "$sub" <<'EOF' || die "$CONF:$lineno: hermes ip $ip is not inside subnet $sub"
import ipaddress, sys
sys.exit(0 if ipaddress.ip_address(sys.argv[1]) in ipaddress.ip_network(sys.argv[2]) else 1)
EOF
  for i in "${!T_NET[@]}"; do
    [[ ${T_NET[i]} != "$n" ]] || die "$CONF:$lineno: net_id $n already used by ${T_SLUG[i]}"
    [[ ${T_IP[i]} != "$ip" ]] || die "$CONF:$lineno: hermes ip $ip already used by ${T_SLUG[i]}"
    [[ ${T_STACKBR[i]} != "${br[0]}" ]] || die "$CONF:$lineno: bridge ${br[0]} already used by ${T_SLUG[i]}"
    [[ ${T_CBR[i]} != "${br[1]}" ]] || die "$CONF:$lineno: bridge ${br[1]} already used by ${T_SLUG[i]}"
    [[ ${T_CNET[i]} != "$cnet" ]] || die "$CONF:$lineno: coolify network $cnet already used by ${T_SLUG[i]}"
  done
  T_NET+=("$n"); T_SLUG+=("$slug"); T_IP+=("$ip"); T_SUB+=("$sub"); T_GW+=("$gw"); T_RANGE+=("$range")
  T_STACKBR+=("${br[0]}"); T_CBR+=("${br[1]}"); T_CNET+=("$cnet"); T_CSUB+=("$csub"); T_H443+=("$h443")
done < <(grep -v '^[[:space:]]*$' "$CONF" || true)
((${#T_NET[@]})) || die "$CONF lists no tenants"

# No two tenants may own overlapping address space (python3 keeps this readable; no ipcalc here).
python3 - "${#T_NET[@]}" "$(printf '%s\n' "${T_SUB[@]}" "${T_CSUB[@]}")" <<'EOF' || die "overlapping tenant subnets in $CONF"
import ipaddress, sys
nets = [ipaddress.ip_network(n) for n in sys.argv[2].split()]
for i, a in enumerate(nets):
    for b in nets[i + 1:]:
        if a.overlaps(b):
            print(f"overlap: {a} and {b}", file=sys.stderr)
            sys.exit(1)
sys.exit(0)
EOF

IPT="iptables -w 10"
IP6T="ip6tables -w 10"
# One fingerprint file per tenant under here records exactly what apply installed for it, so a re-apply
# that changes nothing for a tenant leaves that tenant's chains alone (adding tenant N never opens a
# window in tenant N-1's rules). Absolute: systemd runs this with its own CWD.
STATE_DIR=${HQT_STATE_DIR:-/etc/hq-tenant-firewall/applied}

have_chain() { $1 -S "$2" >/dev/null 2>&1; }
# Delete every copy of one rule (apply may have run more than once by hand).
del_all() { local t=$1 c=$2; shift 2; while $t -C "$c" "$@" 2>/dev/null; do $t -D "$c" "$@"; done; }

# ---- per-tenant chain / jump / rule sets. Every one of these takes an index into T_*, so a tenant can
# ---- be reconciled (kept or rebuilt) without touching any other tenant's chains.
v4_chains_of() {
  local n=${T_NET[$1]}
  echo "HQT${n}-IN"; echo "HQT${n}-FWD"; echo "HQT${n}-DROP-IN"; echo "HQT${n}-DROP-FWD"
}
v6_chains_of() { echo "HQT${T_NET[$1]}6-DROP"; }
v4_chains() { local i; for i in "${!T_NET[@]}"; do v4_chains_of "$i"; done; }
v6_chains() { local i; for i in "${!T_NET[@]}"; do v6_chains_of "$i"; done; }

# Every jump we put into a chain we do not own. Single source of truth for apply, remove and print.
jumps_v4_of() {  # prints "CHAIN args..."
  local i=$1 n=${T_NET[$1]}
  echo "INPUT -s ${T_IP[i]}/32 -j HQT${n}-IN"
  echo "INPUT -s ${T_CSUB[i]} -j HQT${n}-IN"
  echo "DOCKER-USER -s ${T_IP[i]}/32 -j HQT${n}-FWD"
  echo "DOCKER-USER -s ${T_CSUB[i]} -j HQT${n}-FWD"
}
jumps_v6_of() {
  local i=$1 n=${T_NET[$1]}
  echo "INPUT -i ${T_STACKBR[i]} -j HQT${n}6-DROP"
  echo "INPUT -i ${T_CBR[i]} -j HQT${n}6-DROP"
  echo "DOCKER-USER -i ${T_STACKBR[i]} -j HQT${n}6-DROP"
  echo "DOCKER-USER -i ${T_CBR[i]} -j HQT${n}6-DROP"
}
jumps_v4() { local i; for i in "${!T_NET[@]}"; do jumps_v4_of "$i"; done; }
jumps_v6() { local i; for i in "${!T_NET[@]}"; do jumps_v6_of "$i"; done; }

rules_v4_of() {  # prints "CHAIN args..." for -A
  local i=$1 n=${T_NET[$1]} d
  echo "HQT${n}-DROP-IN ${LOGLIM[*]} -j LOG --log-prefix hqt${n}-drop-in: --log-level 4"
  echo "HQT${n}-DROP-IN -j DROP"
  echo "HQT${n}-DROP-FWD ${LOGLIM[*]} -j LOG --log-prefix hqt${n}-drop-fwd: --log-level 4"
  echo "HQT${n}-DROP-FWD -j DROP"
  # INPUT: a tenant source may not OPEN anything to the host (any host address, every bridge gateway).
  echo "HQT${n}-IN -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
  if [[ ${T_H443[$1]} == yes ]]; then
    # G4 (HQ Connect broker on this host; card t_f90ac756, needs Kuda's G4 go + Anton's SR-28 read):
    # exactly <hermes_ip> -> <host-ip> tcp/443, one destination, one protocol. It lands HERE, not in
    # HQT<n>-FWD: with Docker's userland proxy on (prod default), the nat DOCKER chain RETURNs a
    # container's SYN to a published port, so docker-proxy on 0.0.0.0:443 takes it via INPUT and opens
    # its own connection to Traefik. If userland-proxy is ever turned off the SYN is DNATed instead and
    # HQT<n>-FWD drops it (fails closed). Bridge gateways and udp/443 stay dropped, and this RETURN is
    # inside this tenant's own chain, so no other tenant gets it.
    echo "HQT${n}-IN -s ${T_IP[i]}/32 -d ${HOST_IP}/32 -p tcp -m tcp --dport 443 -j RETURN"
  fi
  echo "HQT${n}-IN -j HQT${n}-DROP-IN"
  # DOCKER-USER: replies first, then intra-tenant (only seen with br_netfilter), then the blocked
  # ranges by current and by original (pre-DNAT) destination; internet egress RETURNs.
  echo "HQT${n}-FWD -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
  echo "HQT${n}-FWD -s ${T_SUB[i]} -d ${T_SUB[i]} -j RETURN"
  echo "HQT${n}-FWD -s ${T_CSUB[i]} -d ${T_CSUB[i]} -j RETURN"
  echo "HQT${n}-FWD -s ${T_IP[i]} -d ${T_CSUB[i]} -j RETURN"
  for d in "${BLOCKED[@]}" "$HOST_IP/32"; do
    echo "HQT${n}-FWD -d $d -j HQT${n}-DROP-FWD"
    echo "HQT${n}-FWD -m conntrack --ctorigdst $d -j HQT${n}-DROP-FWD"
  done
  echo "HQT${n}-FWD -j RETURN"
}
rules_v6_of() {  # the tenant networks have no IPv6; belt and braces: drop all v6 from their bridges
  local n=${T_NET[$1]}
  echo "HQT${n}6-DROP ${LOGLIM[*]} -j LOG --log-prefix hqt${n}6-drop: --log-level 4"
  echo "HQT${n}6-DROP -j DROP"
}
rules_v4() { local i; for i in "${!T_NET[@]}"; do rules_v4_of "$i"; done; }
rules_v6() { local i; for i in "${!T_NET[@]}"; do rules_v6_of "$i"; done; }

# ---- what apply installed, per tenant. The fingerprint covers the tenant's whole rule set plus its
# ---- jumps, so any change to its addressing (or to HOST_IP) shows up as a mismatch.
state_file() { echo "$STATE_DIR/${T_NET[$1]}-${T_SLUG[$1]}.sha256"; }
fp_of() {
  { rules_v4_of "$1"; rules_v6_of "$1"; jumps_v4_of "$1"; jumps_v6_of "$1"; } | sha256sum | cut -d' ' -f1
}

# tenant_intact: this tenant's rules are already exactly what apply would install, so leave them alone.
# The chain checks catch a hand-edited or flushed chain even when the fingerprint still matches.
tenant_intact() {
  local i=$1 n=${T_NET[$1]} f line
  f=$(state_file "$i")
  [[ -f $f ]] || return 1
  [[ $(<"$f") == "$(fp_of "$i")" ]] || return 1
  $IPT -C "HQT${n}-DROP-IN" -j DROP 2>/dev/null || return 1
  $IPT -C "HQT${n}-DROP-FWD" -j DROP 2>/dev/null || return 1
  $IPT -C "HQT${n}-FWD" -d 10.0.0.0/8 -j "HQT${n}-DROP-FWD" 2>/dev/null || return 1
  $IPT -C "HQT${n}-FWD" -d "$HOST_IP/32" -j "HQT${n}-DROP-FWD" 2>/dev/null || return 1
  if [[ ${T_H443[$i]} == yes ]]; then
    $IPT -C "HQT${n}-IN" -s "${T_IP[i]}/32" -d "$HOST_IP/32" -p tcp -m tcp --dport 443 -j RETURN 2>/dev/null \
      || return 1
  fi
  while read -r line; do
    [[ $($IPT -S "${line%% *}" 2>/dev/null | grep -cxF -- "-A $line") == 1 ]] || return 1
  done < <(jumps_v4_of "$i")
  if have_chain "$IP6T" "HQT${n}6-DROP"; then
    $IP6T -C "HQT${n}6-DROP" -j DROP 2>/dev/null || return 1
  fi
  return 0
}

remove_tenant_rules() {  # $1 = index: only this tenant's jumps and chains, nobody else's
  local i=$1 line c
  while read -r line; do
    # shellcheck disable=SC2086
    have_chain "$IPT" "${line%% *}" && del_all "$IPT" $line
  done < <(jumps_v4_of "$i")
  while read -r line; do
    # shellcheck disable=SC2086
    have_chain "$IP6T" "${line%% *}" && del_all "$IP6T" $line
  done < <(jumps_v6_of "$i")
  for c in $(v4_chains_of "$i"); do have_chain "$IPT" "$c" && { $IPT -F "$c"; $IPT -X "$c"; }; done
  for c in $(v6_chains_of "$i"); do have_chain "$IP6T" "$c" && { $IP6T -F "$c"; $IP6T -X "$c"; }; done
  return 0
}

# Delete every HQT* chain that is not in $1 (a space-padded list). A chain cannot be removed while
# another chain still jumps to it, so this repeats until nothing changes: HQT<n>-FWD goes before the
# HQT<n>-DROP-* chains it references, whatever order `iptables -S` lists them in.
drop_chains_by_prefix() {
  local keep=$1 c pass changed
  for pass in 1 2 3 4; do
    changed=0
    for c in $($IPT -S 2>/dev/null | sed -n 's/^-N \(HQT[0-9]\{1,3\}-[A-Z-]\{1,18\}\)$/\1/p'); do
      [[ $keep == *" $c "* ]] && continue
      $IPT -F "$c" 2>/dev/null || true
      if $IPT -X "$c" 2>/dev/null; then changed=1; fi
    done
    for c in $($IP6T -S 2>/dev/null | sed -n 's/^-N \(HQT[0-9]\{1,3\}6-DROP\)$/\1/p'); do
      [[ $keep == *" $c "* ]] && continue
      $IP6T -F "$c" 2>/dev/null || true
      if $IP6T -X "$c" 2>/dev/null; then changed=1; fi
    done
    ((changed)) || return 0
  done
  echo "warning: some HQT chains could not be deleted (still referenced)" >&2
  return 0
}

# A tenant taken out of the conf leaves its chains and jumps behind: sweep them by our own prefix.
prune_stale() {
  local keep c tgt line
  keep=" $(printf '%s ' $(v4_chains) $(v6_chains))"
  for c in INPUT DOCKER-USER; do
    while read -r line; do
      [[ $line == *"-j HQT"* ]] || continue
      tgt=${line##*-j }
      [[ $keep == *" $tgt "* ]] && continue
      # shellcheck disable=SC2086
      del_all "$IPT" $c ${line#-A $c }
    done < <($IPT -S "$c" 2>/dev/null | grep -- "-j HQT" || true)
  done
  for c in INPUT DOCKER-USER; do
    while read -r line; do
      [[ $line == *"-j HQT"* ]] || continue
      tgt=${line##*-j }
      [[ $keep == *" $tgt "* ]] && continue
      # shellcheck disable=SC2086
      del_all "$IP6T" $c ${line#-A $c }
    done < <($IP6T -S "$c" 2>/dev/null | grep -- "-j HQT" || true)
  done
  drop_chains_by_prefix "$keep"
  return 0
}

remove_rules() {
  local line c tgt
  while read -r line; do
    # shellcheck disable=SC2086
    have_chain "$IPT" "${line%% *}" && del_all "$IPT" $line
  done < <(jumps_v4)
  while read -r line; do
    # shellcheck disable=SC2086
    have_chain "$IP6T" "${line%% *}" && del_all "$IP6T" $line
  done < <(jumps_v6)
  for c in $(v4_chains); do have_chain "$IPT" "$c" && $IPT -F "$c"; done
  for c in $(v4_chains); do have_chain "$IPT" "$c" && $IPT -X "$c"; done
  for c in $(v6_chains); do have_chain "$IP6T" "$c" && { $IP6T -F "$c"; $IP6T -X "$c"; }; done
  # Any HQT* chain left behind (a tenant dropped from the conf): sweep by our own prefix.
  drop_chains_by_prefix ""
  # ... and any jump that points at an HQT chain which no longer exists.
  for c in INPUT DOCKER-USER; do
    while read -r line; do
      [[ $line == *"-j HQT"* ]] || continue
      tgt=${line##*-j }
      have_chain "$IPT" "$tgt" && continue
      # shellcheck disable=SC2086
      del_all "$IPT" $c ${line#-A $c }
    done < <($IPT -S "$c" 2>/dev/null | grep -- "-j HQT" || true)
  done
  for c in INPUT DOCKER-USER; do
    while read -r line; do
      [[ $line == *"-j HQT"* ]] || continue
      tgt=${line##*-j }
      have_chain "$IP6T" "$tgt" && continue
      # shellcheck disable=SC2086
      del_all "$IP6T" $c ${line#-A $c }
    done < <($IP6T -S "$c" 2>/dev/null | grep -- "-j HQT" || true)
  done
  rm -f "$STATE_DIR"/*.sha256 2>/dev/null || true
  return 0
}

ensure_coolify_net() {  # $1 = tenant index
  local i=$1 net=${T_CNET[$1]} sub=${T_CSUB[$1]} bridge=${T_CBR[$1]} shape
  if docker network inspect "$net" >/dev/null 2>&1; then
    shape=$(docker network inspect -f '{{.Internal}} {{range .IPAM.Config}}{{.Subnet}}{{end}} {{index .Options "com.docker.network.bridge.name"}}' "$net")
    [[ $shape == "true $sub $bridge" ]] || die "network $net (${T_SLUG[i]}) exists as [$shape], not [true $sub $bridge]: Coolify made it. Stop that app in Coolify (that removes it), then re-run apply BEFORE starting the app again"
    echo "network $net (${T_SLUG[i]}): present, internal, $sub, bridge $bridge"
  else
    docker network create --driver bridge --internal --attachable --subnet "$sub" \
      -o "com.docker.network.bridge.name=$bridge" --label "$NET_LABEL" "$net" >/dev/null
    echo "network $net (${T_SLUG[i]}): created internal, $sub, bridge $bridge"
  fi
}

print_rules() {
  local i line c
  for i in "${!T_NET[@]}"; do
    echo "# tenant ${T_SLUG[i]} (net ${T_NET[i]}): hermes ${T_IP[i]} on ${T_SUB[i]}/${T_STACKBR[i]}," \
         "coolify ${T_CNET[i]} internal ${T_CSUB[i]}/${T_CBR[i]}, host:443 allow ${T_H443[i]}"
  done
  echo "# host $HOST_IP, conf $CONF"
  for c in $(v4_chains); do echo "$IPT -N $c"; done
  for c in $(v6_chains); do echo "$IP6T -N $c"; done
  while read -r line; do echo "$IPT -A $line"; done < <(rules_v4)
  while read -r line; do echo "$IP6T -A $line"; done < <(rules_v6)
  while read -r line; do echo "$IPT -I ${line%% *} 1 ${line#* }"; done < <(jumps_v4)
  while read -r line; do echo "$IP6T -I ${line%% *} 1 ${line#* }"; done < <(jumps_v6)
}

apply_rules() {
  have_chain "$IPT" DOCKER-USER || die "iptables chain DOCKER-USER missing: is docker running?"
  # 1. Every tenant's Coolify network first: if any is missing or was made by Coolify itself, refuse
  #    before a single rule is touched (a half-applied host is worse than an unapplied one).
  local i c line lines j
  for i in "${!T_NET[@]}"; do ensure_coolify_net "$i"; done
  install -d -m 0700 "$STATE_DIR"
  # 2. Tenants that left the conf lose their chains; nothing else is swept.
  prune_stale
  # 3. Reconcile tenant by tenant. A tenant whose chains already match the conf is LEFT ALONE, so
  #    adding tenant N never flushes tenant N-1's rules (no unfiltered window, counters preserved).
  for i in "${!T_NET[@]}"; do
    if tenant_intact "$i"; then
      echo "tenant ${T_SLUG[i]} (net ${T_NET[i]}): unchanged, chains left in place"
      continue
    fi
    remove_tenant_rules "$i"
    for c in $(v4_chains_of "$i"); do $IPT -N "$c"; done
    for c in $(v6_chains_of "$i"); do $IP6T -N "$c" 2>/dev/null || echo "ip6tables off: skipped chain $c"; done
    while read -r line; do
      # shellcheck disable=SC2086
      $IPT -A $line
    done < <(rules_v4_of "$i")
    while read -r line; do
      have_chain "$IP6T" "${line%% *}" || continue
      # shellcheck disable=SC2086
      $IP6T -A $line
    done < <(rules_v6_of "$i")
    # Jumps into INPUT / DOCKER-USER, inserted at the top; reverse order keeps the jumps_v4_of order.
    mapfile -t lines < <(jumps_v4_of "$i")
    for ((j=${#lines[@]}-1; j>=0; j--)); do
      line=${lines[j]}
      # shellcheck disable=SC2086
      $IPT -I ${line%% *} 1 ${line#* }
    done
    while read -r line; do
      have_chain "$IP6T" "${line%% *}" || continue
      # shellcheck disable=SC2086
      $IP6T -I ${line%% *} 1 ${line#* }
    done < <(jumps_v6_of "$i")
    fp_of "$i" > "$(state_file "$i")"
    echo "tenant ${T_SLUG[i]} (net ${T_NET[i]}): chains rebuilt"
  done
}

status() {
  local i c net intact
  echo "host $HOST_IP, conf $CONF, ${#T_NET[@]} tenant(s)"
  for i in "${!T_NET[@]}"; do
    echo "tenant ${T_SLUG[i]}: net ${T_NET[i]} hermes ${T_IP[i]} stack ${T_SUB[i]} ${T_STACKBR[i]} coolify ${T_CNET[i]} internal ${T_CSUB[i]} ${T_CBR[i]} host:443 ${T_H443[i]}"
    intact=no
    tenant_intact "$i" >/dev/null 2>&1 && intact=yes
    echo "  rules: $intact (yes = apply would leave this tenant's chains alone)"
  done
  # The v4 jump targets are HQT<n>-IN / HQT<n>-FWD (the chains were renamed per tenant in t_404e34cf);
  # the pattern is deliberately narrower than the v6 one so HQT<n>6-DROP cannot match here.
  for c in INPUT DOCKER-USER; do $IPT -S "$c" 2>/dev/null | grep -E -- '-j HQT[0-9]+-(IN|FWD)' || echo "(no HQT jump in $c)"; done
  for c in $(v4_chains); do have_chain "$IPT" "$c" && $IPT -L "$c" -v -n -x || echo "(no chain $c)"; done
  for c in INPUT DOCKER-USER; do $IP6T -S "$c" 2>/dev/null | grep -E -- '-j HQT' || echo "(no HQT6 jump in v6 $c)"; done
  for c in $(v6_chains); do have_chain "$IP6T" "$c" && $IP6T -L "$c" -v -n -x || echo "(no v6 chain $c)"; done
  for net in "${T_CNET[@]}"; do
    docker network inspect -f '{{.Name}} internal={{.Internal}} {{range .IPAM.Config}}{{.Subnet}}{{end}} bridge={{index .Options "com.docker.network.bridge.name"}} labels={{.Labels}}' "$net" 2>/dev/null || echo "(no network $net)"
  done
}

case $MODE in
  apply)
    apply_rules
    echo "applied: ${#T_NET[@]} tenant(s) [${T_SLUG[*]}], host $HOST_IP" ;;
  remove)
    remove_rules
    for net in "${T_CNET[@]}"; do
      [[ -n $net ]] || continue
      [[ $(docker network inspect -f '{{index .Labels "hq.tenant.created-by"}}' "$net" 2>/dev/null) == tenant-firewall-coolify ]] || continue
      if [[ $(docker network inspect -f '{{len .Containers}}' "$net") == 0 ]]; then
        docker network rm "$net" >/dev/null && echo "network $net: removed (we created it, nothing attached)"
      else
        echo "network $net: kept (containers attached; Coolify Stop removes it)"
      fi
    done
    echo "removed: HQT chains and jumps (v4 + v6)" ;;
  status) status ;;
  print) print_rules ;;
esac
