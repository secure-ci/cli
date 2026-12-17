#!/bin/sh
# The SecureCI CLI is installed with npm and needs Node.js 20+.
#
# secure-ci.dev/install.sh redirects here. This script used to install a
# standalone binary; those are no longer published (v1.7.1 was the last
# release with them). It now prints how to install with npm and exits 1, so
# `curl -fsSL https://secure-ci.dev/install.sh | sh` fails clearly instead of
# looking like it worked. It downloads and installs nothing.

{
  printf '%s\n' 'SecureCI CLI standalone binaries are no longer published.'
  printf '%s\n' 'Install the CLI with npm (Node.js 20+):'
  printf '\n%s\n\n' '  npm install -g @secureci/cli'
  printf '%s\n' 'or run it without installing:'
  printf '\n%s\n\n' '  npx @secureci/cli --help'
  printf '%s\n' 'Docs: https://secure-ci.dev/docs#install'
} >&2
exit 1
