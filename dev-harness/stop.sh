#!/bin/bash
for pid in $(ps -eo pid,args | grep -E "node (src/index.js|mock-auth.mjs|fake-cloudinary.mjs)" | grep -v grep | awk '{print $1}'); do kill $pid 2>/dev/null; done
sleep 1
