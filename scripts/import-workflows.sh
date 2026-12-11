#!/usr/bin/env sh
# Import the workflow ConfigMap into a running n8n instance.
# Workflows import INACTIVE; activate them in the UI after configuring credentials.
set -eu

NAMESPACE="${NAMESPACE:-social}"
DEPLOYMENT="${DEPLOYMENT:-n8n}"
POD="$(kubectl -n "$NAMESPACE" get pods -l app.kubernetes.io/name=marafis-social,app.kubernetes.io/component=n8n -o jsonpath='{.items[0].metadata.name}')"

if [ -z "$POD" ]; then
  echo "no n8n pod found in namespace $NAMESPACE" >&2
  exit 1
fi

echo "importing workflows into $POD ..."
kubectl -n "$NAMESPACE" exec "$POD" -- n8n import:workflow --separate --input=/workflows
echo "done. Workflows are imported inactive - activate them in the n8n UI."