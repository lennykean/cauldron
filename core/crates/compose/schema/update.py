"""Makes compose-spec.json from the schema of the Compose specification.

    python3 update.py PATH/TO/compose-go/schema/compose-spec.json

It leaves out what does not decide whether a file is valid: titles, descriptions and defaults. The editor
explains the keys with those, so it gets the whole schema.
"""

import json
import pathlib
import sys

TEXTS = {"title", "description", "default", "deprecated"}
NAMES = {"properties", "patternProperties", "$defs"}


def reduced(value, has_names=False):
    if isinstance(value, list):
        return [reduced(item) for item in value]
    if not isinstance(value, dict):
        return value
    return {
        key: reduced(item, key in NAMES and not has_names)
        for key, item in value.items()
        if has_names or key not in TEXTS
    }


original = pathlib.Path(sys.argv[1]).read_text()
target = pathlib.Path(__file__).resolve().with_name("compose-spec.json")
target.write_text(json.dumps(reduced(json.loads(original)), indent=1) + "\n")
editor = target.parents[4] / "extension/container-tools/schema"
editor.joinpath(target.name).write_text(original)
