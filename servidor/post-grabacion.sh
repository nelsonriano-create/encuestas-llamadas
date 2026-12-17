#!/bin/bash
# Lo ejecuta Asterisk al terminar cada grabación: WAV -> MP3 mono 24 kbps (~180 KB/min)
set -u
BASE=$(echo "${1:-}" | tr -cd 'A-Za-z0-9_-')
DIR=/var/grabaciones
[ -z "$BASE" ] && exit 0
WAV="$DIR/$BASE.wav"
MP3="$DIR/$BASE.mp3"
[ -f "$WAV" ] || exit 0
if lame --quiet -m m -b 24 "$WAV" "$MP3.tmp"; then
  mv "$MP3.tmp" "$MP3" && chmod 644 "$MP3" && rm -f "$WAV"
fi
