#!/usr/bin/env python3
"""Serve this folder on http://localhost:8000 with the headers that make the page
cross-origin isolated, which lets ONNX Runtime Web use multiple CPU threads.

Usage:  python3 serve.py [port]
Then open http://localhost:8000/fastspeech2-browser.html
"""

import http.server
import sys


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        # 'credentialless' still allows the CDN scripts and fonts to load
        self.send_header("Cross-Origin-Embedder-Policy", "credentialless")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    print(f"Serving on http://localhost:{port}/fastspeech2-browser.html")
    http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
