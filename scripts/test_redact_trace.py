#!/usr/bin/env python3
"""OTA-012: synthetic-zip test for scripts/redact-trace.py.

Builds a trace-like zip containing clearly fake secrets in every
shape the redactor claims to cover, runs the script as a subprocess
(the way CI does), then asserts: no fake secret survives anywhere
in the archive, non-sensitive content is untouched, and the zip is
still a readable archive with the same entries (show-trace layout).

Run: python3 scripts/test_redact_trace.py   (also pytest-compatible)
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import zipfile

FAKE_SECRETS = [
    "FAKE-SESSION-COOKIE-VALUE",
    "FAKE-SET-COOKIE-VALUE",
    "FAKE-CSRF-HEADER-VALUE",
    "FAKE-CSRF-BODY-VALUE",
    "FAKE-BEARER-VALUE",
    "FAKE-QUERY-TOKEN-VALUE",
    "FAKE-HEADER-LINE-VALUE",
    "FAKE-REVERSED-PAIR-VALUE",
    "FAKE-DOUBLE-ESCAPED-VALUE",
    "987654321",
    "FAKE-FORM-START-VALUE",
    "FAKE-SESSION-QUERY-VALUE",
]

TRACE_NETWORK = "\n".join([
    '{"type":"resource-snapshot","snapshot":{"request":{"headers":['
    '{"name":"cookie","value":"session=FAKE-SESSION-COOKIE-VALUE"},'
    '{"name":"x-csrf-token","value":"FAKE-CSRF-HEADER-VALUE"},'
    '{"name":"authorization","value":"Bearer FAKE-BEARER-VALUE"},'
    '{"name":"content-type","value":"application/json"}]},'
    '"response":{"headers":['
    '{"name":"set-cookie","value":"session=FAKE-SET-COOKIE-VALUE; HttpOnly"}]}}}',
    '{"type":"resource-snapshot","snapshot":{"request":{"url":'
    '"http://127.0.0.1:4173/api/v1/session?token=FAKE-QUERY-TOKEN-VALUE"},'
    '"response":{"content":{"text":"{\\"csrfToken\\":\\"FAKE-CSRF-BODY-VALUE\\"}"}}}}',
    "Cookie: session=FAKE-HEADER-LINE-VALUE",
    # QA #148 shapes: reversed name/value pair, double-escaped JSON,
    # numeric token, form body starting with the field, session in URL.
    '{"value":"session=FAKE-REVERSED-PAIR-VALUE","name":"cookie"}',
    r'{\"snapshot\":\"{\\\"csrfToken\\\":\\\"FAKE-DOUBLE-ESCAPED-VALUE\\\"}\"}',
    '{"token":987654321}',
    "csrfToken=FAKE-FORM-START-VALUE&next=/checkout",
    '{"url":"http://127.0.0.1:4173/?ota_session=FAKE-SESSION-QUERY-VALUE"}',
    '{"packageId":"offer-fake-eco-plus","totalPriceVnd":1234000}',
]) + "\n"


def build_synthetic_trace(path: str) -> None:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("trace.trace", '{"type":"context-options","browserName":"chromium"}\n')
        zf.writestr("trace.network", TRACE_NETWORK)
        # Binary entry must pass through byte-identical.
        zf.writestr("resources/fake-screenshot.png", b"\x89PNG\r\n\x1a\n\x00\x01\x02")


def test_redact_trace() -> None:
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "redact-trace.py")
    with tempfile.TemporaryDirectory() as tmp:
        trace = os.path.join(tmp, "trace.zip")
        build_synthetic_trace(trace)

        result = subprocess.run(
            [sys.executable, script, tmp], capture_output=True, text=True, check=False
        )
        assert result.returncode == 0, f"redact-trace failed: {result.stderr}"
        for secret in FAKE_SECRETS:
            assert secret not in result.stdout + result.stderr, "script printed a secret"

        with zipfile.ZipFile(trace) as zf:
            assert zf.testzip() is None, "zip no longer readable"
            assert zf.namelist() == [
                "trace.trace",
                "trace.network",
                "resources/fake-screenshot.png",
            ], f"entry layout changed: {zf.namelist()}"
            network = zf.read("trace.network").decode("utf-8")
            binary = zf.read("resources/fake-screenshot.png")

        for secret in FAKE_SECRETS:
            assert secret not in network, f"secret survived redaction: {secret}"
        assert network.count("[REDACTED]") >= len(FAKE_SECRETS)
        # Non-sensitive evidence stays intact for debugging.
        assert '"packageId":"offer-fake-eco-plus"' in network
        assert '"name":"content-type","value":"application/json"' in network
        assert binary == b"\x89PNG\r\n\x1a\n\x00\x01\x02"


if __name__ == "__main__":
    test_redact_trace()
    print("test_redact_trace: OK (synthetic secrets redacted, zip readable)")
