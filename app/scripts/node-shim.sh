#!/bin/sh
# Node for the extension's side programs (URUN_LIVE_NODE): the app's own runtime, so none has to be installed.
ELECTRON_RUN_AS_NODE=1 exec "$URUN_LIVE_APP" "$@"
