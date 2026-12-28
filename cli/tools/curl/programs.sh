#!/bin/sh
# Prints the folder whose contents belong in /opt/cauldron: curl, and the list of authorities that
# it and git trust in images without one.
set -eu
folder=$(sh "$(dirname "$0")/libraries.sh")
echo "$folder/image"
