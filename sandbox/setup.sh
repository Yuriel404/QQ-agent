#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
if [ "$#" -ne 1 ]; then
  echo 'Usage: sh setup.sh <private IPv4 address>' >&2
  exit 2
fi
python3 -c 'import ipaddress,sys; ipaddress.IPv4Address(sys.argv[1]); assert sys.version_info >= (3,10)' "$1"
for file in .env sandbox.key sandbox.pem; do
  if [ -e "$file" ]; then echo "Refusing to overwrite $file" >&2; exit 1; fi
done
docker pull python:3.13-slim-bookworm
openssl req -x509 -newkey rsa:3072 -sha256 -nodes -days 365 \
  -subj /CN=qq-sandbox -addext "subjectAltName=IP:$1" \
  -keyout sandbox.key -out sandbox.pem
token=$(openssl rand -hex 32)
{
  printf 'QQ_AGENT_MCP_SANDBOX=%s\n' "$token"
  printf 'SANDBOX_BIND=%s\n' "$1"
  printf 'SANDBOX_CERT=sandbox.pem\nSANDBOX_KEY=sandbox.key\n'
  printf 'SANDBOX_NETWORK=none\nSANDBOX_MAX_CONTAINERS=4\n'
  printf 'SANDBOX_CPUS=0.5\nSANDBOX_MEMORY_MB=256\nSANDBOX_PIDS=64\n'
  printf 'SANDBOX_TMP_MB=16\nSANDBOX_SHM_MB=8\nSANDBOX_NOFILE=256\n'
  printf 'SANDBOX_DEFAULT_SECONDS=60\nSANDBOX_MAX_SECONDS=600\n'
  printf 'SANDBOX_IDLE_SECONDS=3600\nSANDBOX_LIFETIME_SECONDS=86400\n'
} > .env
chmod 600 .env sandbox.key
echo 'Ready. Transfer only sandbox.pem and the QQ_AGENT_MCP_SANDBOX line via a secure channel.'
