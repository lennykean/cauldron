"""Makes a Python package without any tool: greeting-1.0-py3-none-any.whl."""
import base64
import hashlib
import zipfile

files = {
    "greeting/__init__.py": "def main():\n    print('hello from the package')\n",
    "greeting-1.0.dist-info/METADATA": "Metadata-Version: 2.1\nName: greeting\nVersion: 1.0\n",
    "greeting-1.0.dist-info/WHEEL": "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
    "greeting-1.0.dist-info/entry_points.txt": "[console_scripts]\ngreet = greeting:main\n",
}
record = "greeting-1.0.dist-info/RECORD"
lines = [
    f"{name},sha256={base64.urlsafe_b64encode(hashlib.sha256(text.encode()).digest()).rstrip(b'=').decode()},{len(text)}"
    for name, text in files.items()
]
with zipfile.ZipFile("greeting-1.0-py3-none-any.whl", "w", zipfile.ZIP_DEFLATED) as wheel:
    for name, text in {**files, record: "\n".join([*lines, f"{record},,"]) + "\n"}.items():
        wheel.writestr(name, text)
