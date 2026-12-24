#!/bin/sh
# Records all 1,000 images for every variant, then packs chip-data.js.
#   sh record.sh <path to ic-dv-portfolio/SoC>
set -e
SOC=$(cd "$1" && pwd)
cd "$(dirname "$0")"
mkdir -p runs
printf '%s\n' "0 0" "1 0" "2 0" "3 0" "4 0" "4 1" "0 1" |
  xargs -P2 -L1 sh -c 'build/native '"$SOC"'/data/mnist $0 $1 1000 runs/v$0_p$1.csv'
python3 pack.py "$SOC" ../chip-data.js
