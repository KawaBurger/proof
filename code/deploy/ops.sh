#!/bin/sh
# Run as an operator on the target host. No shell expansion of secret files.
set -eu
cd /opt/proof/current
exec systemd-run --quiet --wait --pipe --collect --service-type=exec \
  --uid=proof-web --gid=proof-web --working-directory=/opt/proof/current \
  -p SupplementaryGroups=proof-ipc -p NoNewPrivileges=yes -p UMask=0077 \
  -p EnvironmentFile=/etc/proof/hosts.env -p EnvironmentFile=/etc/proof/web.env \
  -p ProtectSystem=strict -p ReadWritePaths=/var/lib/proof -p PrivateTmp=yes \
  -p ProtectHome=yes -p LimitCORE=0 -E NODE_ENV=production \
  /usr/bin/node --import tsx server/ops.ts "$@"
