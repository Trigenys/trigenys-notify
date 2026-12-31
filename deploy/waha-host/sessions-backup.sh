#!/bin/sh
# Cold copy of the WhatsApp session volumes. The archives give access to the accounts:
# keep them mode 600 and let the host backup chain encrypt them before they leave the server.
# Usage: sessions-backup.sh backup <directory>
#        sessions-backup.sh restore <archive.tar> <volume>   (the volume must be empty)
set -eu
umask 077
here=$(cd "$(dirname "$0")" && pwd)
image=$(sed -n 's/^  image: \(devlikeapro\/waha:.*\)$/\1/p' "$here/compose.yaml")
# in_volume <volume> <ro|rw> <command> [args...]
in_volume() { v=$1; mode=$2; entry=$3; shift 3; docker run --rm -i --network none --memory 256m --cpus 1 --user 0 \
  -v "$v:/data:$mode" --entrypoint "$entry" "$image" "$@"; }

case "${1:-}" in
  backup)
    out=${2:?destination directory}
    mkdir -p "$out"
    stamp=$(date -u +%Y%m%dT%H%M%SZ)
    trap 'docker compose -f "$here/compose.yaml" start waha waha-bot' EXIT
    docker compose -f "$here/compose.yaml" stop waha waha-bot
    for v in waha-main-sessions waha-bot-sessions; do
      docker volume inspect "$v" >/dev/null
      in_volume "$v" ro tar -C /data -cf - . > "$out/$v-$stamp.tar"
      tar -tf "$out/$v-$stamp.tar" >/dev/null
      (cd "$out" && sha256sum "$v-$stamp.tar" > "$v-$stamp.tar.sha256")
    done
    ;;
  restore)
    archive=${2:?archive}; volume=${3:?volume}
    (cd "$(dirname "$archive")" && sha256sum -c "$(basename "$archive").sha256")
    docker volume create "$volume" >/dev/null
    [ -z "$(in_volume "$volume" ro ls -A /data)" ] || { echo "volume $volume is not empty" >&2; exit 1; }
    in_volume "$volume" rw tar -C /data -xf - < "$archive"
    ;;
  *) echo "usage: $0 backup <directory> | restore <archive.tar> <volume>" >&2; exit 64 ;;
esac
