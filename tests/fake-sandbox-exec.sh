#!/bin/sh
# A stand-in for /usr/bin/sandbox-exec: `-f PROFILE COMMAND ARGS...`. It fences nothing; it checks
# that a profile was really written, then becomes the command, as the real one does.
[ "$1" = "-f" ] && [ -s "$2" ] || { echo "sandbox-exec: no profile at $2" >&2; exit 65; }
[ -n "$FAKE_PROFILE_COPY" ] && cp "$2" "$FAKE_PROFILE_COPY"
shift 2
exec "$@"
