#!/bin/sh
set -eu
# Resolve the service account, not the system manager's UID.
export DOCKER_HOST="unix:///run/user/$(id -u)/docker.sock"
exec /usr/bin/node --import tsx server/runner/main.ts
