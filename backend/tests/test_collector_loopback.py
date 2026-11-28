import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from newma_policy.collector import collect_policy_feeds


@pytest.mark.parametrize("url,expected", [
    ("http://127.0.0.1:1200", True), ("http://127.0.0.2:1200", True),
    ("http://localhost:1200", True), ("http://[::1]:1200", True),
    ("http://[::ffff:127.0.0.1]:1200", True),
    ("https://rsshub.example", False), ("http://localhost.example", False),
])
def test_loopback_detection_is_limited_to_local_addresses(url, expected):
    from newma_policy.collector import _loopback_collector

    assert _loopback_collector(url) is expected


@pytest.mark.asyncio
async def test_loopback_collector_does_not_use_environment_proxy(monkeypatch):
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.setenv(name, "http://127.0.0.1:1")
    monkeypatch.setenv("NO_PROXY", "")
    monkeypatch.setenv("no_proxy", "")
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            calls.append(self.path)
            body = b"<rss><channel><item><title>Policy notice</title><link>https://example.gov.cn/a</link><pubDate>Fri, 15 Aug 2026 08:00:00 GMT</pubDate></item></channel></rss>"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    source = {"id": "pbc", "name": "央行", "url": "https://example.gov.cn",
              "categories": ["货币政策"], "rssHubPath": "/test"}
    try:
        events, result = await collect_policy_feeds([source], f"http://127.0.0.1:{server.server_port}", 2)
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
    assert calls == ["/test"]
    assert result["status"] == "ready" and len(events) == 1


@pytest.mark.asyncio
async def test_government_fallback_keeps_its_normal_external_proxy_policy(monkeypatch):
    from newma_policy.service import OFFICIAL_SOURCES

    original_client = httpx.AsyncClient
    client_settings = []
    requests = []

    def handler(request):
        requests.append(str(request.url))
        if request.url.host == "127.0.0.1":
            return httpx.Response(503)
        return httpx.Response(200, json=[{"TITLE": "测试政策通知", "URL": "https://www.gov.cn/test.html", "DOCRELPUBTIME": "2026-09-24"}])

    def factory(**kwargs):
        client_settings.append(kwargs.get("trust_env", True))
        return original_client(transport=httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr("newma_policy.collector.httpx.AsyncClient", factory)
    events, result = await collect_policy_feeds([OFFICIAL_SOURCES[0]], "http://127.0.0.1:18958", 2)
    assert client_settings == [False, True]
    assert requests[0].startswith("http://127.0.0.1:18958/")
    assert requests[1] == "https://www.gov.cn/zhengce/zuixin/ZUIXINZHENGCE.json"
    assert result["status"] == "ready" and len(events) == 1


@pytest.mark.asyncio
async def test_remote_collector_keeps_its_normal_external_proxy_policy(monkeypatch):
    original_client = httpx.AsyncClient
    client_settings = []
    body = """<rss><channel><item><title>Policy notice</title><link>https://example.gov.cn/a</link>
      <pubDate>Fri, 15 Aug 2026 08:00:00 GMT</pubDate></item></channel></rss>"""

    def factory(**kwargs):
        client_settings.append(kwargs.get("trust_env", True))
        return original_client(transport=httpx.MockTransport(lambda _request: httpx.Response(200, text=body)), **kwargs)

    monkeypatch.setattr("newma_policy.collector.httpx.AsyncClient", factory)
    source = {"id": "pbc", "name": "央行", "url": "https://example.gov.cn",
              "categories": ["货币政策"], "rssHubPath": "/test"}
    events, result = await collect_policy_feeds([source], "https://rsshub.example", 2)
    assert client_settings == [True]
    assert result["status"] == "ready" and len(events) == 1
