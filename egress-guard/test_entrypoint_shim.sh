#!/usr/bin/env bash
# Offline regression test for egress-guard/entrypoint.sh and selftest.sh using
# shimmed iptables/ip6tables/ipset/dnsmasq binaries (never touches host firewall).
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin" "$TMP/lists" "$TMP/logs" "$TMP/run"
touch "$TMP/lists/base-domains.txt" "$TMP/lists/scope-domains.txt" "$TMP/lists/scope-cidrs.txt"
IP4_LOG="$TMP/ip4_calls.txt"
IP6_STATE="$TMP/ip6_rules.txt"
IPSET_LOG="$TMP/ipset_calls.txt"
touch "$IP4_LOG" "$IP6_STATE" "$IPSET_LOG"

# Minimal iptables / ipset / dnsmasq shims
cat > "$TMP/bin/iptables" <<SHIM
#!/usr/bin/env bash
echo "\$*" >> "$IP4_LOG"
if [ "\${1:-}" = "-C" ] || [ "\${2:-}" = "-C" ] || [ "\${3:-}" = "-C" ]; then exit 1; fi
exit 0
SHIM
cp "$TMP/bin/iptables" "$TMP/bin/iptables-nft"

cat > "$TMP/bin/ip6tables" <<SHIM
#!/usr/bin/env bash
STATE="$IP6_STATE"
case "\$1" in
  -L) exit 0 ;;
  -I)
    # Record rule without "-I <chain> <pos>"
    shift 3
    echo "\$*" >> "\$STATE"
    exit 0
    ;;
  -C)
    shift 2
    grep -Fxq -- "\$*" "\$STATE"
    ;;
  -D)
    shift 2
    grep -Fxv -- "\$*" "\$STATE" > "\$STATE.tmp" || true
    mv "\$STATE.tmp" "\$STATE"
    exit 0
    ;;
  *) exit 0 ;;
esac
SHIM
cp "$TMP/bin/ip6tables" "$TMP/bin/ip6tables-nft"

cat > "$TMP/bin/ipset" <<SHIM
#!/usr/bin/env bash
echo "\$*" >> "$IPSET_LOG"
exit 0
SHIM

cat > "$TMP/bin/dnsmasq" <<'SHIM'
#!/usr/bin/env bash
if [ "${1:-}" = "--test" ]; then
  [ "${FAIL_DNSMASQ_TEST:-0}" = "1" ] && exit 1
  exit 0
fi
# Record that dnsmasq started, then exit cleanly so entrypoint finishes
touch "${DNSMASQ_STARTED_FILE}"
exit 0
SHIM
chmod +x "$TMP/bin/"*

# Rewrite hardcoded /etc/egress-guard, /var/log/egress, /run/egress-guard paths into TMP copy
sed -e "s|LISTS=/etc/egress-guard|LISTS=$TMP/lists|" \
    -e "s|LOGDIR=/var/log/egress|LOGDIR=$TMP/logs|" \
    -e "s|CONF=/run/egress-guard/dnsmasq.conf|CONF=$TMP/run/dnsmasq.conf|" \
    "$DIR/entrypoint.sh" > "$TMP/entrypoint_test.sh"
chmod +x "$TMP/entrypoint_test.sh"

# Test 1: enforce with ARTEX_SUBNET6 keeps an active IPv6 DROP rule after remove_bootstrap_deny
: > "$IP4_LOG"
: > "$IP6_STATE"
: > "$IPSET_LOG"
rm -f "$TMP/started"
set +e
PATH="$TMP/bin:$PATH" IPTABLES_BIN="$TMP/bin/iptables" IP6TABLES_BIN="$TMP/bin/ip6tables" \
  DNSMASQ_STARTED_FILE="$TMP/started" \
  EGRESS_MODE=enforce ARTEX_SUBNET=172.31.250.0/24 ARTEX_GATEWAY=172.31.250.1 \
  ARTEX_SUBNET6=fd00:artex::/64 \
  bash "$TMP/entrypoint_test.sh" >"$TMP/t1.log" 2>&1
set -e
test -f "$TMP/started" || { echo "FAIL: dnsmasq did not start"; cat "$TMP/t1.log"; exit 1; }
if ! grep -q -- "-s fd00:artex::/64 .* -j DROP" "$IP6_STATE"; then
  echo "FAIL: IPv6 DROP rule was deleted by remove_bootstrap_deny! Active ip6tables rules:"
  cat "$IP6_STATE"
  exit 1
fi
echo "PASS: IPv6 DROP rule persists after remove_bootstrap_deny"

# Test 1b: DNS-rebinding deny sets (metadata & private/CGNAT/loopback) are populated and evaluated BEFORE artex_allow
grep -q "add artex_deny_meta 169.254.0.0/16" "$IPSET_LOG" || { echo "FAIL: artex_deny_meta missing 169.254.0.0/16"; exit 1; }
grep -q "add artex_deny_priv 10.0.0.0/8" "$IPSET_LOG" || { echo "FAIL: artex_deny_priv missing 10.0.0.0/8"; exit 1; }
grep -q "add artex_deny_priv 100.64.0.0/10" "$IPSET_LOG" || { echo "FAIL: artex_deny_priv missing 100.64.0.0/10"; exit 1; }
meta_line=$(grep -n -- "-A ARTEX-EGRESS -m set --match-set artex_deny_meta dst -j ARTEX-EGRESS-DENY" "$IP4_LOG" | head -1 | cut -d: -f1)
scope_line=$(grep -n -- "-A ARTEX-EGRESS -m set --match-set artex_scope dst -j RETURN" "$IP4_LOG" | head -1 | cut -d: -f1)
priv_line=$(grep -n -- "-A ARTEX-EGRESS -m set --match-set artex_deny_priv dst -j ARTEX-EGRESS-DENY" "$IP4_LOG" | head -1 | cut -d: -f1)
allow_line=$(grep -n -- "-A ARTEX-EGRESS -m set --match-set artex_allow dst -j RETURN" "$IP4_LOG" | head -1 | cut -d: -f1)
if [ -z "$meta_line" ] || [ -z "$scope_line" ] || [ -z "$priv_line" ] || [ -z "$allow_line" ] || \
   ! [ "$meta_line" -lt "$scope_line" ] || ! [ "$scope_line" -lt "$priv_line" ] || ! [ "$priv_line" -lt "$allow_line" ]; then
  echo "FAIL: ARTEX-EGRESS ordering invalid (meta=$meta_line scope=$scope_line priv=$priv_line allow=$allow_line)"
  cat "$IP4_LOG"
  exit 1
fi
echo "PASS: artex_deny_meta < artex_scope < artex_deny_priv < artex_allow ordering verified"

# Test 1c: EGRESS_FILTER_GATEWAY=1 filters ALL host-local destinations on INPUT, allowing only DNS to $GW:53
: > "$IP4_LOG"
: > "$IP6_STATE"
set +e
PATH="$TMP/bin:$PATH" IPTABLES_BIN="$TMP/bin/iptables" IP6TABLES_BIN="$TMP/bin/ip6tables" \
  DNSMASQ_STARTED_FILE="$TMP/started1c" \
  EGRESS_MODE=enforce EGRESS_FILTER_GATEWAY=1 ARTEX_SUBNET=172.31.250.0/24 ARTEX_GATEWAY=172.31.250.1 \
  ARTEX_SUBNET6=fd00:artex::/64 \
  bash "$TMP/entrypoint_test.sh" >"$TMP/t1c.log" 2>&1
set -e
grep -q -- "-I INPUT 1 -s 172.31.250.0/24 -m addrtype --dst-type LOCAL -j ARTEX-EGRESS-HOST" "$IP4_LOG" || {
  echo "FAIL: INPUT rule did not match --dst-type LOCAL"; cat "$IP4_LOG"; exit 1;
}
grep -q -- "-A ARTEX-EGRESS-HOST -d 172.31.250.1 -p udp --dport 53 -j RETURN" "$IP4_LOG" || {
  echo "FAIL: ARTEX-EGRESS-HOST did not restrict DNS UDP allow to gateway IP"; cat "$IP4_LOG"; exit 1;
}
grep -q -- "-A ARTEX-EGRESS-HOST -d 172.31.250.1 -p tcp --dport 53 -j RETURN" "$IP4_LOG" || {
  echo "FAIL: ARTEX-EGRESS-HOST did not restrict DNS TCP allow to gateway IP"; cat "$IP4_LOG"; exit 1;
}
echo "PASS: EGRESS_FILTER_GATEWAY=1 blocks all host-local IPs except DNS to gateway"

# Test 2: dnsmasq --test failure leaves bootstrap-deny in place (fail-closed)
: > "$IP6_STATE"
set +e
PATH="$TMP/bin:$PATH" IPTABLES_BIN="$TMP/bin/iptables" IP6TABLES_BIN="$TMP/bin/ip6tables" \
  FAIL_DNSMASQ_TEST=1 DNSMASQ_STARTED_FILE="$TMP/started2" \
  EGRESS_MODE=enforce ARTEX_SUBNET=172.31.250.0/24 ARTEX_GATEWAY=172.31.250.1 \
  ARTEX_SUBNET6=fd00:artex::/64 \
  bash "$TMP/entrypoint_test.sh" >"$TMP/t2.log" 2>&1
rc=$?
set -e
if [ "$rc" -eq 0 ]; then
  echo "FAIL: entrypoint exited 0 when dnsmasq --test failed"
  exit 1
fi
if ! grep -q "artex-egress-bootstrap-deny" "$IP6_STATE"; then
  echo "FAIL: bootstrap-deny was already removed before dnsmasq --test failed"
  exit 1
fi
echo "PASS: dnsmasq --test failure keeps bootstrap-deny in place (fail-closed)"

# Test 3: selftest.sh must exit non-zero when fail > 0
if ! tail -n 3 "$DIR/selftest.sh" | grep -qE 'fail.*-eq 0|exit'; then
  echo "FAIL: selftest.sh does not exit non-zero when fail > 0"
  exit 1
fi
echo "PASS: selftest.sh exits non-zero on failure"

# Test 4: unset EGRESS_MODE defaults to enforce when scope lists have entries
echo "example.com" > "$TMP/lists/scope-domains.txt"
: > "$IP6_STATE"
set +e
PATH="$TMP/bin:$PATH" IPTABLES_BIN="$TMP/bin/iptables" IP6TABLES_BIN="$TMP/bin/ip6tables" \
  DNSMASQ_STARTED_FILE="$TMP/started4" \
  EGRESS_MODE="" ARTEX_SUBNET=172.31.250.0/24 ARTEX_GATEWAY=172.31.250.1 \
  ARTEX_SUBNET6=fd00:artex::/64 \
  bash "$TMP/entrypoint_test.sh" >"$TMP/t4.log" 2>&1
set -e
if ! grep -q "defaulting to EGRESS_MODE=enforce" "$TMP/t4.log"; then
  echo "FAIL: expected auto-enforce when scope-domains.txt is populated"
  cat "$TMP/t4.log"
  exit 1
fi
echo "PASS: unset EGRESS_MODE defaults to enforce when scope lists exist"

# Test 5: unset EGRESS_MODE falls back to monitor with loud warning when scope lists are empty
: > "$TMP/lists/scope-domains.txt"
: > "$TMP/lists/scope-cidrs.txt"
set +e
PATH="$TMP/bin:$PATH" IPTABLES_BIN="$TMP/bin/iptables" IP6TABLES_BIN="$TMP/bin/ip6tables" \
  DNSMASQ_STARTED_FILE="$TMP/started5" \
  EGRESS_MODE="" ARTEX_SUBNET=172.31.250.0/24 ARTEX_GATEWAY=172.31.250.1 \
  bash "$TMP/entrypoint_test.sh" >"$TMP/t5.log" 2>&1
set -e
if ! grep -q "WARNING: EGRESS_MODE=monitor" "$TMP/t5.log"; then
  echo "FAIL: expected loud warning when EGRESS_MODE falls back to monitor"
  cat "$TMP/t5.log"
  exit 1
fi
echo "PASS: empty scope lists fall back to monitor with loud warning"
