#!/usr/bin/env bash
# Construit la version d'essai pour Windows : un dossier « Commandes Bormann » avec le programme (.exe) et le dossier « app »,
# puis un fichier .zip à transmettre.   Usage : bash scripts/build-windows.sh
# L'exécutable est le Node.js officiel pour Windows, dans lequel on embarque un petit lanceur (fonction « single executable » de Node).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/build/windows"
DIR="$OUT/Commandes Bormann"
VERSION="$(node -p 'process.version')"   # même version que le Node local : le lanceur embarqué en dépend
rm -rf "$OUT" && mkdir -p "$DIR/app" "$OUT/tmp"

echo "1/4 Fichiers de l'application"
cp -r "$ROOT/server" "$ROOT/public" "$ROOT/catalog" "$ROOT/package.json" "$ROOT/package-lock.json" "$DIR/app/"
cp "$ROOT/windows/launcher.js" "$DIR/app/"
cp "$ROOT/windows/LISEZ-MOI.txt" "$DIR/"
sed -i 's/$/\r/' "$DIR/LISEZ-MOI.txt"   # fins de ligne Windows, pour le Bloc-notes
(cd "$DIR/app" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null 2>&1 && rm -f package-lock.json)
# allègement : cartes de débogage et fichiers inutiles à l'exécution
find "$DIR/app/node_modules" \( -name '*.map' -o -name '*.md' -o -name '*.ts' -o -name '*.gz' \) -type f -delete

echo "2/4 Node.js $VERSION pour Windows"
curl -fsSL -o "$OUT/tmp/node.exe" "https://nodejs.org/dist/$VERSION/win-x64/node.exe"

echo "3/4 Lanceur embarqué dans l'exécutable"
cp "$ROOT/windows/sea-main.js" "$OUT/tmp/"
cat > "$OUT/tmp/sea.json" <<JSON
{ "main": "$OUT/tmp/sea-main.js", "output": "$OUT/tmp/sea.blob", "disableExperimentalSEAWarning": true }
JSON
node --experimental-sea-config "$OUT/tmp/sea.json" >/dev/null
# La signature de node.exe ne vaut plus une fois le fichier modifié : on la retire proprement.
python3 - "$OUT/tmp/node.exe" <<'PY'
import struct, sys
p = sys.argv[1]; b = bytearray(open(p, 'rb').read())
pe = struct.unpack_from('<I', b, 0x3c)[0]
opt = pe + 24
magic = struct.unpack_from('<H', b, opt)[0]
dirs = opt + (112 if magic == 0x20b else 96)
off, size = struct.unpack_from('<II', b, dirs + 4 * 8)   # entrée 4 : table des certificats
if off and off + size >= len(b) - 8:
    del b[off:]
struct.pack_into('<II', b, dirs + 4 * 8, 0, 0)
open(p, 'wb').write(b)
PY
npx --yes postject@1.0.0-alpha.6 "$OUT/tmp/node.exe" NODE_SEA_BLOB "$OUT/tmp/sea.blob" \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 --overwrite >/dev/null
mv "$OUT/tmp/node.exe" "$DIR/Commandes Bormann.exe"

echo "4/4 Fichier .zip"
rm -rf "$OUT/tmp"
(cd "$OUT" && rm -f commandes-bormann-windows.zip && zip -qr9 commandes-bormann-windows.zip "Commandes Bormann")
du -sh "$DIR" "$OUT/commandes-bormann-windows.zip"
