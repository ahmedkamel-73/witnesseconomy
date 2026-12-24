#!/bin/bash
# Witness Economy Backup & Restore
# Usage: ./scripts/backup.sh [backup|restore] [file]
set -e
DB_NAME="witness-economy-db"
DATE=$(date +%Y-%m-%d_%H-%M-%S)
BACKUP_FILE="backup-${DATE}.sql"

if [ "$1" == "backup" ]; then
  echo "Backing up D1..."
  npx wrangler d1 export $DB_NAME --remote --output=$BACKUP_FILE
  echo "Backup saved: $BACKUP_FILE"
elif [ "$1" == "restore" ]; then
  if [ -z "$2" ]; then echo "Usage: ./scripts/backup.sh restore <file>"; exit 1; fi
  echo "Restoring from $2..."
  npx wrangler d1 execute $DB_NAME --remote --file=$2
  echo "Restore complete"
else
  echo "Usage: ./scripts/backup.sh [backup|restore] [file]"
  exit 1
fi
