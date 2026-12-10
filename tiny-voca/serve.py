#!/usr/bin/env python3
"""Serve this folder on http://localhost:8000 with the headers that make the page
cross-origin isolated, which lets ONNX Runtime Web use multiple CPU threads.

Usage:  python3 serve.py [port] [--strict]
Then open http://localhost:8000/<page>.html and check the page's Engine panel:
it should say "CPU work uses N threads".

--strict uses COEP 'require-corp' instead of 'credentialless'. Use it for Safari,
which does not support 'credentialless'. In strict mode, CDN files load only if the
CDN allows it (jsDelivr does); web fonts may fall back to system fonts.
"""
import http.server
import sys

args = [a for a in sys.argv[1:] if not a.startswith("--")]
STRICT = "--strict" in sys.argv
PORT = int(args[0]) if args else 8000
COEP = "require-corp" if STRICT else "credentialless"


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", COEP)
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


if __name__ == "__main__":
    print(f"Serving this folder on http://localhost:{PORT}/  (COEP: {COEP})")
    print("Open the .html page from that address, not by double-clicking the file.")
    http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
