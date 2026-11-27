#!/bin/sh
# Run this BEFORE git push to remove your Cesium token from the code.
grep -rl "PPlBZCylG56" frontend 2>/dev/null | xargs -r sed -i "s#eyJhbGci[A-Za-z0-9._-]*#YOUR_CESIUM_ION_TOKEN#g"
echo "Token blanked. Commit and push now, then restore it for local dev."
