#!/bin/bash
# usage: bench.sh <serial> <mode> <pkgs...>   (modes: checks, bench, net, clock)
# Reads only the launched process's log lines (logcat --pid), because `logcat -c` does not clear on the API 28 image.
S=$1; MODE=$2; shift 2
A="$ANDROID_HOME/platform-tools/adb -s $S"
for pkg in "$@"; do
  $A shell am force-stop $pkg; $A logcat -c
  $A shell am start -n $pkg/spike.app.BenchLauncher --es mode $MODE >/dev/null
  pid=""; for k in $(seq 1 50); do pid=$($A shell pidof $pkg | tr -d '\r'); [ -n "$pid" ] && break; sleep 0.2; done
  for k in $(seq 1 240); do $A logcat -d --pid=$pid -s 'SpikeBench:*' | grep -q "DONE" && break; sleep 1; done
  echo "== $pkg ($MODE) pid=$pid"
  $A logcat -d --pid=$pid | grep -E "SpikeBench|AndroidRuntime" | grep -E "CHECKS|BENCH|NET|CLOCK|FAIL|Exception|DONE|threw" | sed -E 's/^.*(SpikeBench|AndroidRuntime)[^:]*: //'
  $A logcat -d --pid=$pid | grep -i -E "VerifyError|lock verification|verification fail" | head -5
  $A shell am force-stop $pkg
done
