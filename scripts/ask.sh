#!/bin/bash
# Usage: scripts/ask.sh <projectId> "<message>"  — sends a Studio message to the local server and waits for the reply.
P="$1"; MSG="$2"
BODY=$(node -e 'console.log(JSON.stringify({text: process.argv[1]}))' "$MSG")
J=$(curl -s -X POST -H 'Content-Type: application/json' -d "$BODY" "http://127.0.0.1:5178/api/projects/$P/chat")
JOB=$(echo "$J" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);if(!j.jobId){console.error(d);process.exit(1)}console.log(j.jobId)})') || exit 1
for i in $(seq 1 400); do
  S=$(curl -s "http://127.0.0.1:5178/api/jobs/$JOB" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);process.stdout.write(j.status)})')
  if [ "$S" != "running" ] && [ "$S" != "queued" ]; then break; fi
  sleep 3
done
curl -s "http://127.0.0.1:5178/api/jobs/$JOB" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);console.log("JOB",j.status,JSON.stringify(j.usage),j.error?JSON.stringify(j.error):"");for(const s of j.stages)console.log("  ",s.id,s.status,s.detail||"")})'
curl -s "http://127.0.0.1:5178/api/projects/$P" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const v=JSON.parse(d);const m=v.messages[v.messages.length-1];console.log("VERSION v"+v.project.currentVersion, "| reply kind:", m.kind, "| tools:", (m.meta&&m.meta.tools||[]).join(","));console.log(m.text)})'
