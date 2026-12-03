import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  proxyAddonSource,
  proxyEntrypointSource,
} from "../src/sessions/infrastructure/network-proxy/source.js";

const python = Bun.which("python3");

test(
  "network proxy sources compile and route without exposing request secrets",
  {
    skip: !python && "Python is unavailable.",
  },
  () => {
    const result = spawnSync(
      python ?? "python3",
      [
        "-c",
        `
import io
import json
import os
import sys
from types import ModuleType, SimpleNamespace

source = json.load(sys.stdin)
compile(source["entrypoint"], "start.py", "exec")
mitmproxy = ModuleType("mitmproxy")
mitmproxy.http = SimpleNamespace(Response=SimpleNamespace(make=lambda status, content, headers=None: SimpleNamespace(status_code=status, content=content, headers=headers)))
sys.modules["mitmproxy"] = mitmproxy
os.environ["STUNTHOG_PROXY_RULES"] = json.dumps([
    {"sourceOrigin": "https://production.example", "targetOrigin": "http://localhost:8000"},
    {"sourceOrigin": "http://production.example:8080", "targetOrigin": "https://dev.example:8443"},
])
os.environ["STUNTHOG_PROXY_LOG_FD"] = "1"
os.environ["STUNTHOG_PROXY_TOKEN"] = "fixture-private-token"
namespace = {}
exec(compile(source["addon"], "addon.py", "exec"), namespace)
proxy = namespace["addons"][0]
proxy.log = io.StringIO()

def flow(url, host="198.18.0.1", port=443):
    from urllib.parse import urlsplit
    parsed = urlsplit(url)
    return SimpleNamespace(
        id="request-1",
        metadata={},
        client_conn=SimpleNamespace(id="client-1", proxy_mode=SimpleNamespace(type_name="transparent")),
        request=SimpleNamespace(pretty_url=url, pretty_host=parsed.hostname, host=host, port=port,
            scheme=parsed.scheme, path=parsed.path + "?" + parsed.query, host_header=parsed.netloc,
            headers={"authorization": "Bearer secret", "cookie": "session=private"}, content=b"private body"),
        response=None,
    )

request = flow("https://production.example/oauth/token/?code=private#fragment")
proxy.requestheaders(request)
assert request.request.host == "host.docker.internal"
assert request.request.port == 8000
assert request.request.scheme == "http"
assert request.request.host_header == "production.example"
assert request.request.headers["X-Forwarded-Host"] == "production.example"
assert request.request.headers["X-Forwarded-Proto"] == "https"
assert request.request.path == "/oauth/token/?code=private"
assert request.request.headers["authorization"] == "Bearer secret"
assert request.request.content == b"private body"
request.response = SimpleNamespace(status_code=201, headers={"location": "http://localhost:8000/device?code=private#approve", "alt-svc": 'h3=":443"'})
proxy.responseheaders(request)
assert request.response.headers["location"] == "https://production.example/device?code=private#approve"
assert "alt-svc" not in request.response.headers
proxy.error(request)
events = [json.loads(line) for line in proxy.log.getvalue().splitlines()]
assert len(events) == 3
assert {event["requestId"] for event in events} == {"request-1"}
assert [event["status"] for event in events] == [None, 201, None]
assert events[-1]["error"] == "The development server request failed."
assert all(event["sourceUrl"] == "https://production.example/oauth/token/" for event in events)
assert all(event["targetUrl"] == "http://localhost:8000/oauth/token/" for event in events)
assert not any(secret in proxy.log.getvalue() for secret in ["private", "secret", "fragment", "code=", "authorization", "cookie"])

request = flow("http://production.example:8080/api/", port=8080)
proxy.requestheaders(request)
assert request.request.scheme == "https"
assert request.request.host == "dev.example"
assert request.request.port == 8443
assert request.request.host_header == "production.example:8080"

request = flow("https://production.example./api/?code=private")
proxy.requestheaders(request)
assert request.request.host == "host.docker.internal"
assert request.request.host_header == "production.example."
assert request.metadata["stunthog_route"]["sourceUrl"] == "https://production.example/api/"

before = proxy.log.getvalue()
request = flow("https://unrelated.example/path", "unrelated.example")
proxy.requestheaders(request)
assert request.request.host == "unrelated.example"
assert request.response is None
assert proxy.log.getvalue() == before

request = flow("http://production.example/path", port=443)
proxy.requestheaders(request)
assert request.response.status_code == 502
assert request.request.host == "198.18.0.1"

for address in [("198.18.0.1", 443), ("production.example", 443), ("production.example", 8080), ("production.example.", 443)]:
    server = SimpleNamespace(address=address, error=None)
    proxy.server_connect(SimpleNamespace(server=server))
    assert server.error == "The request has no development route."
server = SimpleNamespace(address=("host.docker.internal", 8000), error=None)
proxy.server_connect(SimpleNamespace(server=server))
assert server.error is None

before = proxy.log.getvalue()
request = flow("https://production.example/protected")
request.client_conn.proxy_mode.type_name = "regular"
proxy.http_connect(request)
assert request.response.status_code == 407
proxy.requestheaders(request)
assert request.response.status_code == 407
assert proxy.log.getvalue() == before

request = flow("https://production.example/protected")
request.client_conn.proxy_mode.type_name = "regular"
request.request.headers["Proxy-Authorization"] = proxy.authorization
proxy.http_connect(request)
assert request.response is None
assert "Proxy-Authorization" not in request.request.headers
proxy.requestheaders(request)
assert request.request.host == "host.docker.internal"
assert "fixture-private-token" not in proxy.log.getvalue()
proxy.client_disconnected(request.client_conn)
request = flow("https://production.example/protected")
request.client_conn.proxy_mode.type_name = "regular"
proxy.requestheaders(request)
assert request.response.status_code == 407
`,
      ],
      {
        encoding: "utf8",
        input: JSON.stringify({
          addon: proxyAddonSource,
          entrypoint: proxyEntrypointSource,
        }),
      },
    );
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  },
);
