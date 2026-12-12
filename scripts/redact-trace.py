#!/usr/bin/env python3
"""OTA-012 (#13): redact secrets from Playwright trace zips before upload.

CI retains a trace only when an e2e test fails. A trace records
request/response headers and bodies, which for this app include the
guest-session cookie and the x-csrf-token header (plus the csrfToken
in the GET /api/v1/session body) — values that must never leave CI
in an artefact, even though the e2e environment is fake-only and
short-lived. This script rewrites each trace zip in place, replacing
the values of cookie / Set-Cookie / x-csrf-token / authorization /
token-like fields in every text entry with "[REDACTED]" while
preserving entry names, order and zip structure, so the result still
opens with `playwright show-trace`.

Usage:
    python3 scripts/redact-trace.py <file-or-dir> [...]

Directories are scanned recursively for *.zip. Exit code is
non-zero if any zip cannot be read/rewritten — CI must then NOT
upload the unredacted artefacts (see .github/workflows/ci.yml).
Only counts are printed, never the redacted values.
"""

from __future__ import annotations

import os
import re
import sys
import tempfile
import zipfile

REDACTED = "[REDACTED]"

# Header/field names whose values are credentials or session material.
_SENSITIVE_NAMES = (
    r"cookie|set-cookie|x-csrf-token|authorization|proxy-authorization|"
    r"x-api-key|api[-_]?key|csrf[-_]?token|access[-_]?token|"
    r"refresh[-_]?token|id[-_]?token|auth[-_]?token|token|"
    r"password|secret|otp|grant|x-lookup-grant"
)

# Playwright trace/network entries are JSON lines. Headers appear as
# {"name":"cookie","value":"..."} pairs; bodies are JSON-encoded
# strings, so their fields appear escaped: \"csrfToken\":\"...\".
# Hence the optional backslashes before each quote (\\*": plain,
# escaped, or double-escaped JSON-in-JSON) and the
# (?:\\.|[^"\\])* value body instead of a plain [^"]*.
_Q = r'\\*"'
_JSON_STRING = r'(?:\\.|[^"\\])*'
_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    # {"name":"<sensitive>","value":"<secret>"}
    (
        re.compile(
            r"(" + _Q + r"name" + _Q + r"\s*:\s*" + _Q + r"(?:"
            + _SENSITIVE_NAMES + r")" + _Q + r"\s*,\s*" + _Q + r"value"
            + _Q + r"\s*:\s*" + _Q + r")"
            + _JSON_STRING + r"(" + _Q + r")",
            re.IGNORECASE,
        ),
        r"\g<1>" + REDACTED + r"\g<2>",
    ),
    # {"value":"<secret>","name":"<sensitive>"} (reversed pair order)
    (
        re.compile(
            r"(" + _Q + r"value" + _Q + r"\s*:\s*" + _Q + r")"
            + _JSON_STRING
            + r"(" + _Q + r"\s*,\s*" + _Q + r"name" + _Q + r"\s*:\s*"
            + _Q + r"(?:" + _SENSITIVE_NAMES + r")" + _Q + r")",
            re.IGNORECASE,
        ),
        r"\g<1>" + REDACTED + r"\g<2>",
    ),
    # "<sensitive>": "<secret>" (plain or JSON-escaped)
    (
        re.compile(
            r"(" + _Q + r"(?:"
            + _SENSITIVE_NAMES + r")" + _Q + r"\s*:\s*" + _Q + r")"
            + _JSON_STRING + r"(" + _Q + r")",
            re.IGNORECASE,
        ),
        r"\g<1>" + REDACTED + r"\g<2>",
    ),
    # "<sensitive>": 123456 (numeric token/OTP, unquoted)
    (
        re.compile(
            r"(" + _Q + r"(?:"
            + _SENSITIVE_NAMES + r")" + _Q + r"\s*:\s*)-?\d+(?:\.\d+)?",
            re.IGNORECASE,
        ),
        r'\g<1>"' + REDACTED + r'"',
    ),
    # Header-line style:  Cookie: session=...   (also inside bodies)
    (
        re.compile(
            r"^((?:cookie|set-cookie|x-csrf-token|authorization)\s*:\s*).*$",
            re.IGNORECASE | re.MULTILINE,
        ),
        r"\g<1>" + REDACTED,
    ),
    # Bearer tokens anywhere in text.
    (
        re.compile(r"\b(Bearer\s+)[A-Za-z0-9._~+/=-]+", re.IGNORECASE),
        r"\g<1>" + REDACTED,
    ),
    # token-like query/form parameters: ?token=..., &csrfToken=...,
    # a form body starting with csrfToken=..., or a session id in the URL.
    (
        re.compile(
            r"((?:^|[?&])(?:token|access_token|csrf[-_]?token|api[-_]?key|otp|grant|ota_session|session[-_]?id|session)=)[^&\s\"']+",
            re.IGNORECASE | re.MULTILINE,
        ),
        r"\g<1>" + REDACTED,
    ),
]


def redact_text(text: str) -> tuple[str, int]:
    """Return (redacted text, number of replacements)."""
    total = 0
    for pattern, replacement in _PATTERNS:
        text, count = pattern.subn(replacement, text)
        total += count
    return text, total


def _is_probably_text(data: bytes) -> bool:
    if b"\x00" in data:
        return False
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        return False
    return True


def redact_zip(path: str) -> tuple[int, int]:
    """Rewrite one zip in place. Returns (entries, redactions)."""
    with zipfile.ZipFile(path, "r") as source:
        infos = source.infolist()
        payloads = [(info, source.read(info.filename)) for info in infos]

    redactions = 0
    fd, tmp_path = tempfile.mkstemp(
        prefix=".redact-trace-", suffix=".zip", dir=os.path.dirname(os.path.abspath(path))
    )
    os.close(fd)
    try:
        with zipfile.ZipFile(tmp_path, "w") as target:
            for info, data in payloads:
                if _is_probably_text(data):
                    redacted, count = redact_text(data.decode("utf-8"))
                    redactions += count
                    data = redacted.encode("utf-8")
                # Preserve name/order/timestamp/attrs so show-trace
                # sees the same archive layout as Playwright wrote.
                clone = zipfile.ZipInfo(info.filename, date_time=info.date_time)
                clone.compress_type = info.compress_type
                clone.external_attr = info.external_attr
                clone.create_system = info.create_system
                target.writestr(clone, data)
        os.replace(tmp_path, path)
    except BaseException:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise
    return len(payloads), redactions


def collect_zips(paths: list[str]) -> list[str]:
    found: list[str] = []
    for path in paths:
        if os.path.isdir(path):
            for root, _dirs, files in os.walk(path):
                for name in sorted(files):
                    if name.lower().endswith(".zip"):
                        found.append(os.path.join(root, name))
        elif os.path.isfile(path):
            found.append(path)
        else:
            raise FileNotFoundError(f"no such file or directory: {path}")
    return found


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__.strip().splitlines()[-6], file=sys.stderr)
        print("usage: redact-trace.py <file-or-dir> [...]", file=sys.stderr)
        return 2
    try:
        zips = collect_zips(argv)
    except FileNotFoundError as exc:
        print(f"redact-trace: {exc}", file=sys.stderr)
        return 1
    if not zips:
        print("redact-trace: no zip files found, nothing to redact")
        return 0
    failures = 0
    for path in zips:
        try:
            entries, redactions = redact_zip(path)
        except (OSError, zipfile.BadZipFile) as exc:
            failures += 1
            print(f"redact-trace: FAILED {path}: {exc}", file=sys.stderr)
            continue
        print(f"redact-trace: {path}: {entries} entries, {redactions} value(s) redacted")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
