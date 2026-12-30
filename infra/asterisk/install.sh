#!/usr/bin/env bash
# Render private configuration for the Asterisk pod, without putting secrets in Helm values.
set -euo pipefail
umask 077
while (( $# )); do
  case "$1" in
    --region) region=$2; shift 2 ;;
    --config-src) config=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
: "${region:?pass --region path}" "${config:?pass --config-src path}"
: "${VM_IP:?run scripts/cluster first}"
export ARI_IP=${ARI_IP:-10.42.0.1} VM_IP
state=${STATE_DIR:-.ayerf}
out=$state/pbx
tls=$state/tls
mkdir -p "$out" "$tls"
if [[ ! -s $tls/ca.key ]]; then
  openssl req -x509 -newkey rsa:3072 -nodes -days 1825 -subj '/CN=ayerf local CA' \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout "$tls/ca.key" -out "$tls/ca.pem" 2>/dev/null
fi
if [[ ! -f "$out/server.pem" || ! -f "$out/server.key" ]] ||
   ! openssl verify -verify_ip "$VM_IP" -CAfile "$tls/ca.pem" "$out/server.pem" >/dev/null 2>&1 ||
   ! openssl x509 -in "$out/server.pem" -checkend 604800 -noout >/dev/null; then
  openssl req -new -newkey rsa:2048 -nodes -subj '/CN=ayerf.local' \
    -keyout "$out/server.key" -out "$tls/server.csr" 2>/dev/null
  printf 'subjectAltName=DNS:ayerf.local,IP:%s\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n' "$VM_IP" > "$tls/ext"
  openssl x509 -req -in "$tls/server.csr" -CA "$tls/ca.pem" -CAkey "$tls/ca.key" \
    -CAcreateserial -days 180 -extfile "$tls/ext" -out "$out/server.pem"
fi
python3 - "$region" "$config" "$out" <<'PY'
import os, re, sys, ipaddress
from pathlib import Path
region, config, dest = map(Path, sys.argv[1:])
values = {name: os.environ[name] for name in ('VM_IP','ARI_IP','SIP_1001','SIP_1002','ARI_PASSWORD','PIPECAT_TOKEN')}
for field in ('VM_IP','ARI_IP'):
    ipaddress.IPv4Address(values[field])
for line in region.read_text().splitlines():
    if not line.strip() or line.lstrip().startswith('#'):
        continue
    key, value = line.split('=', 1)
    if key not in ('STASIS_APP','WS_CONNECTION_ID','VOICE_WS_URL') or not re.fullmatch(r'[a-zA-Z0-9_./:-]+', value):
        sys.exit(f"invalid region setting {key}")
    values[key] = value
# Empty optional config files select the module defaults without enabling demo services.
for name in "acl ccss cel features pjproject udptl".split():
    (dest / f"{name}.conf").write_text("; use defaults\n")
for path in config.glob('*.conf'):
    result = re.sub(r'@([A-Z0-9_]+)@', lambda m: values[m[1]], path.read_text())
    (dest / path.name).write_text(result)
(dest / 'asterisk.env').write_text(''.join(f'{k}={values[k]}\n' for k in ('PIPECAT_TOKEN','ARI_PASSWORD')))
PY
