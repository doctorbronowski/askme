#!/usr/bin/env bash
set -e

source /home/hoffma12/nodevenv/askme/22/bin/activate
cd /home/hoffma12/askme

RAYON_NUM_THREADS=2 TOKIO_WORKER_THREADS=2 \
  corepack pnpm@12.16.1 install --prod --frozen-lockfile \
  --network-concurrency=2 --child-concurrency=1
