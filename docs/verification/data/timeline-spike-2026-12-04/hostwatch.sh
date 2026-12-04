#!/bin/bash
# Samples host state every 20 s while a batch runs: other emulators, Gradle/Kotlin daemons, load average.
OUT=$1
while true; do
  ts=$(python3 -c 'import time;print(f"{time.time():.0f}")')
  qemu=$(pgrep -fl qemu-system | grep -o -- '-avd [^ ]*' | tr '\n' ',' )
  devs=$($ANDROID_HOME/platform-tools/adb devices | grep -v List | awk 'NF{print $1}' | tr '\n' ',')
  gradle=$(pgrep -f 'GradleDaemon|KotlinCompileDaemon|GradleWorkerMain' | wc -l | tr -d ' ')
  load=$(uptime | sed -E 's/.*load averages?: //')
  echo "$ts qemu=[$qemu] devices=[$devs] gradleProcs=$gradle load=$load" >> "$OUT"
  sleep 20
done
