#!/bin/bash
# Builds the five round-2 variants from one source tree and copies each APK and its label table.
# usage: build-variants.sh <spike2 dir> <round2 dir> [variant...]
set -e
SP=$1; R=$2; shift 2
export JAVA_HOME=$(/usr/libexec/java_home -v 17)
EXT="androidx.emoji2.,androidx.compose.,androidx.recyclerview.,com.google.protobuf.,androidx.core.,androidx.appcompat.,androidx.room.,androidx.sqlite.,okio.,androidx.lifecycle.,androidx.activity."
VARIANTS=${@:-p a e b a0}
cd "$SP"
for v in $VARIANTS; do
  rm -f "$R/labels/$v.tsv"
  common="-Pspike.suffix=.$v -Pspike.labels=$R/labels/$v.tsv -Pspike.nonce=$(date +%s)"
  case $v in
    p)  args="-Pspike.instrument=false -Pspike.probeOn=false" ;;
    a)  args="-Pspike.mode=all -Pspike.probeOn=true" ;;
    e)  args="-Pspike.mode=all -Pspike.probeOn=true -Pspike.skip=$EXT" ;;
    b)  args="-Pspike.mode=boundary -Pspike.probeOn=true" ;;
    a0) args="-Pspike.mode=all -Pspike.probeOn=false" ;;
  esac
  s=$(date +%s)
  ./gradlew -q --console=plain --no-build-cache :app:assembleDebug $common $args 2>&1 | grep -v '^w: ' | tail -20
  cp app/build/outputs/apk/debug/app-debug.apk "$R/apks/$v.apk"
  echo "built $v in $(( $(date +%s) - s ))s labels=$(wc -l < "$R/labels/$v.tsv" 2>/dev/null || echo 0)"
done
