#!/bin/sh
set -eu
cd "$(dirname "$0")"
plugins=$(mktemp -d)
trap 'rm -rf "$plugins"' EXIT
go build -o "$plugins/" tool
mkdir -p gen
PATH="$plugins:$PATH" protoc -I ../../proto --go_out=paths=source_relative:gen \
  --go-grpc_out=paths=source_relative:gen ../../proto/*/v1/*.proto
