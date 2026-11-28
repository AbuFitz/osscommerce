#!/bin/bash
# Sum RSS (MB) and CPU ticks over a process tree. Usage: proc.sh <pid>
kids() { local p=$1; echo $p; for c in $(pgrep -P $p); do kids $c; done; }
rss=0; ticks=0; for p in $(kids $1); do r=$(awk '/VmRSS/{print $2}' /proc/$p/status 2>/dev/null); [ -n "$r" ] && rss=$((rss+r)); t=$(awk '{print $14+$15}' /proc/$p/stat 2>/dev/null); [ -n "$t" ] && ticks=$((ticks+t)); done
echo "$((rss/1024)) $ticks"
