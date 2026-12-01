#!/usr/bin/env bash
# Make a local CA and a server certificate for deskpro-webcall.
# Usage: scripts/make-cert.sh <server-ip-or-hostname> [more names...]
# Upload certs/ca.pem to the Desk Pro as a trusted CA, so its WebEngine accepts the server cert.
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "usage: $0 <server-ip-or-hostname> [more names...]" >&2
  exit 1
fi

dir="$(cd "$(dirname "$0")/.." && pwd)/certs"
mkdir -p "$dir"
cd "$dir"

san=""
for name in "$@"; do
  if [[ "$name" =~ ^[0-9.]+$ ]]; then san+="IP:$name,"; else san+="DNS:$name,"; fi
done
san="${san%,}"

if [ ! -f ca.pem ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj "/CN=deskpro-webcall local CA" \
    -keyout ca-key.pem -out ca.pem
fi

openssl req -newkey rsa:2048 -nodes -subj "/CN=$1" -keyout key.pem -out server.csr
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial -days 825 \
  -extfile <(printf "subjectAltName=%s\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n" "$san") \
  -out cert.pem
rm -f server.csr

echo "Wrote $dir/cert.pem and key.pem (SAN: $san). CA to trust on the Desk Pro: $dir/ca.pem"
