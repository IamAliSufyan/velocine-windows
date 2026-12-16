#!/bin/bash
# Cuts the logo for the top bar out of the app icon, with a see-through background.
cd "$(dirname "$0")/.." || exit 1
m='max(r(X,Y),max(g(X,Y),b(X,Y)))'
ffmpeg -y -v error -i src-tauri/icons/icon.png -vf "scale=512:512,format=gbrap,crop=360:240:85:131,geq=r='min(255,255*r(X,Y)/max(1,$m))':g='min(255,255*g(X,Y)/max(1,$m))':b='min(255,255*b(X,Y)/max(1,$m))':a='if(lt($m,10),0,$m)',scale=180:120,format=rgba" -frames:v 1 src/brand.png
