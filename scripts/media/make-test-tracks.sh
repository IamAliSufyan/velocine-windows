#!/bin/sh
# Makes test-tracks.mkv: 5:30 of colour bars with two sounds, two subtitles and three chapters. Needs ffmpeg.
set -e
cd "$(dirname "$0")"
tmp=$(mktemp -d)

lines() {
  awk -v text="$1" 'BEGIN { for (n = 0; n < 66; n++) { s = n * 5; e = s + 4
    printf "%d\n00:%02d:%02d,000 --> 00:%02d:%02d,000\n%s %d\n\n", n + 1, s / 60, s % 60, e / 60, e % 60, text, n + 1 } }'
}
lines 'English line' > "$tmp/eng.srt"
lines 'Linea en espanol' > "$tmp/spa.srt"

chapter() { printf '[CHAPTER]\nTIMEBASE=1/1\nSTART=%s\nEND=%s\ntitle=%s\n' "$1" "$2" "$3"; }
{ echo ';FFMETADATA1'; chapter 0 60 Opening; chapter 60 200 'The harbour'; chapter 200 330 Closing; } > "$tmp/chapters.txt"

ffmpeg -v error -y -f lavfi -i pal100bars=s=640x360:r=10:d=330 -f lavfi -i sine=f=440:d=330 -f lavfi -i sine=f=660:d=330 \
  -i "$tmp/eng.srt" -i "$tmp/spa.srt" -i "$tmp/chapters.txt" -map 0 -map 1 -map 2 -map 3 -map 4 -map_chapters 5 \
  -c:v libx264 -preset slow -crf 30 -g 50 -pix_fmt yuv420p -c:a libopus -b:a 12k -c:s srt \
  -metadata:s:a:0 language=eng -metadata:s:a:0 title=English -metadata:s:a:1 language=deu -metadata:s:a:1 title=German \
  -metadata:s:s:0 language=eng -metadata:s:s:1 language=spa -fflags +bitexact test-tracks.mkv
