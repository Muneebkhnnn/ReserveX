#!/bin/bash
/tmp/rx3/stop.sh; redis-cli flushall >/dev/null; rm -f /tmp/rx3/sent.jsonl /tmp/rx3/stripe-created.jsonl /tmp/rx3/paid-* /tmp/rx3/refunds-created.jsonl /tmp/rx3/refund-mode-* /tmp/rx3/refund-settled-* /tmp/rx3/cloudinary-mode
/tmp/rx3/reset-db.sh && /tmp/rx3/start.sh; sleep 4
