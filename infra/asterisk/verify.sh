#!/usr/bin/env bash
set -euo pipefail
export KUBECONFIG="$PWD/.ayerf/kubeconfig"
. .ayerf/network.env
cli() { kubectl -n ayerf exec deploy/asterisk -- asterisk -rx "$1"; }
check() {
  local result
  result=$(cli "$1")
  grep -Eq "$2" <<<"$result" || { echo "check failed: $1" >&2; exit 1; }
}
openssl verify -verify_ip "$VM_IP" -CAfile .ayerf/tls/ca.pem .ayerf/pbx/server.pem
openssl s_client -connect "$VM_IP:5061" -verify_ip "$VM_IP" -verify_return_error \
    -CAfile .ayerf/tls/ca.pem </dev/null 2>/dev/null | grep 'Verify return code: 0 (ok)'
for module in chan_pjsip chan_websocket res_srtp res_ari_channels res_ari_recordings app_stasis; do
  check "module show like $module" "Running"
done
check 'pjsip show transports' 'tls .*:5061'
for id in 1001 1002; do
  check "pjsip show endpoint $id" 'media_encryption +: sdes'
done
check 'dialplan show 600@phones' 'Echo\('
check 'moh show classes' 'default'
if [[ ${1:-} != --pbx-only ]]; then check 'stasis show apps' 'ayerf'; fi
echo 'Asterisk checks passed'
