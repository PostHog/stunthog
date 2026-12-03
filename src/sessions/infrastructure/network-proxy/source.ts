// Embed the gateway sources so standalone releases need no Python files on the host.
export const proxyDockerfile = `FROM mitmproxy/mitmproxy:12.3.1
USER root
RUN apt-get update && apt-get install -y --no-install-recommends iptables && rm -rf /var/lib/apt/lists/*
COPY addon.py start.py /opt/stunthog-proxy/
ENTRYPOINT ["python", "/opt/stunthog-proxy/start.py"]
`;

export const proxyAddonSource = String.raw`import base64
import hmac
import json
import os
from urllib.parse import urlsplit, urlunsplit

from mitmproxy import http


def endpoint(value):
    parsed = urlsplit(value)
    return parsed.scheme, (parsed.hostname or "").lower().rstrip("."), parsed.port or (443 if parsed.scheme == "https" else 80)


class Interception:
    def __init__(self):
        self.rules = {endpoint(rule["sourceOrigin"]): rule for rule in json.loads(os.environ["STUNTHOG_PROXY_RULES"])}
        self.log = os.fdopen(int(os.environ["STUNTHOG_PROXY_LOG_FD"]), "a", buffering=1, closefd=False)
        self.source_addresses = {(host, port) for _, host, port in self.rules}
        self.authorization = "Basic " + base64.b64encode(("stunthog:" + os.environ["STUNTHOG_PROXY_TOKEN"]).encode()).decode()
        self.authorized_clients = set()

    def authorize(self, flow):
        supplied = flow.request.headers.pop("Proxy-Authorization", "")
        if flow.client_conn.proxy_mode.type_name != "regular":
            return True
        if flow.client_conn.id in self.authorized_clients:
            return True
        if hmac.compare_digest(supplied.encode(), self.authorization.encode()):
            self.authorized_clients.add(flow.client_conn.id)
            return True
        flow.response = http.Response.make(407, b"Proxy authentication is required.", {"Proxy-Authenticate": 'Basic realm="StuntHog"', "Connection": "close"})
        return False

    def http_connect(self, flow):
        self.authorize(flow)

    def client_disconnected(self, client):
        self.authorized_clients.discard(client.id)

    def emit(self, flow, status=None, error=None):
        route = flow.metadata.get("stunthog_route")
        if route is None:
            return
        event = {"type": "network_interception", "requestId": flow.id, **route, "status": status}
        if error:
            event["error"] = error
        self.log.write(json.dumps(event, ensure_ascii=True) + "\n")

    def requestheaders(self, flow):
        if not self.authorize(flow):
            return
        source = urlsplit(flow.request.pretty_url)
        rule = self.rules.get(endpoint(flow.request.pretty_url))
        if rule is None:
            if flow.request.host == "198.18.0.1" or (flow.request.pretty_host.lower().rstrip("."), flow.request.port) in self.source_addresses:
                flow.response = http.Response.make(502, b"No interception route matches this request.")
            return

        target = urlsplit(rule["targetOrigin"])
        path = source.path or "/"
        flow.metadata["stunthog_route"] = {
            "sourceUrl": rule["sourceOrigin"] + path,
            "targetUrl": rule["targetOrigin"] + path,
        }
        flow.metadata["stunthog_origins"] = (rule["sourceOrigin"], rule["targetOrigin"])
        self.emit(flow)

        # Preserve the virtual host while changing only the upstream connection.
        flow.request.scheme = target.scheme
        flow.request.host = "host.docker.internal" if target.hostname in ("localhost", "127.0.0.1", "::1") else target.hostname
        flow.request.port = target.port or (443 if target.scheme == "https" else 80)
        flow.request.host_header = source.netloc
        flow.request.headers["X-Forwarded-Host"] = source.netloc
        flow.request.headers["X-Forwarded-Proto"] = source.scheme

    def responseheaders(self, flow):
        origins = flow.metadata.get("stunthog_origins")
        if origins is None:
            return
        flow.response.headers.pop("alt-svc", None)
        location = flow.response.headers.get("location")
        if location:
            parsed = urlsplit(location)
            if endpoint(location) == endpoint(origins[1]):
                original = urlsplit(origins[0])
                flow.response.headers["location"] = urlunsplit((original.scheme, original.netloc, parsed.path, parsed.query, parsed.fragment))
        self.emit(flow, flow.response.status_code)

    def error(self, flow):
        self.emit(flow, error="The development server request failed.")

    def server_connect(self, data):
        host, port = data.server.address
        if host == "198.18.0.1" or (host.lower().rstrip("."), port) in self.source_addresses:
            data.server.error = "The request has no development route."


addons = [Interception()]
`;

export const proxyEntrypointSource = String.raw`import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import time
from urllib.parse import urlsplit

from mitmproxy.certs import CertStore

ROOT = Path("/stunthog-proxy")
CA = Path("/tmp/stunthog-proxy-ca")
PROXY_UID = 19001
PORT = 18080
REGULAR_PORT = 18081
stage = "reading interception rules"


def run(*args):
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def demote():
    os.setgroups([])
    os.setgid(PROXY_UID)
    os.setuid(PROXY_UID)


def main():
    global stage
    rules = json.loads((ROOT / "rules.json").read_text())
    if not rules:
        raise ValueError("Configure at least one interception route.")
    ports = sorted({urlsplit(rule["sourceOrigin"]).port or (443 if rule["sourceOrigin"].startswith("https:") else 80) for rule in rules})
    if PORT in ports or REGULAR_PORT in ports:
        raise ValueError("The source port is reserved for the interception proxy.")

    stage = "creating session certificates"
    CA.mkdir(mode=0o700)
    CertStore.from_store(CA, "mitmproxy", 2048)
    public = (CA / "mitmproxy-ca-cert.pem").read_bytes()
    (ROOT / "public-ca.pem").write_bytes(public)
    (ROOT / "ca-bundle.pem").write_bytes(Path("/etc/ssl/certs/ca-certificates.crt").read_bytes() + b"\n" + public)
    for path in [*CA.iterdir(), CA]:
        os.chown(path, PROXY_UID, PROXY_UID)

    # Only the gateway process can bypass the namespace's redirect rules.
    stage = "installing network rules"
    for port in ports:
        run("iptables", "-t", "nat", "-A", "OUTPUT", "-p", "tcp", "-m", "owner", "!", "--uid-owner", str(PROXY_UID), "--dport", str(port), "-j", "REDIRECT", "--to-ports", str(PORT))
        run("iptables", "-A", "OUTPUT", "-p", "udp", "--dport", str(port), "-j", "REJECT")
    run("ip6tables", "-P", "OUTPUT", "DROP")

    stage = "opening the interception log"
    descriptor = os.open(ROOT / "events.jsonl", os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
    stage = "reading proxy credentials"
    token = (ROOT / "proxy-token").read_text().strip()
    if not token:
        raise ValueError("The proxy credential is empty.")
    environment = {**os.environ, "HOME": str(CA), "STUNTHOG_PROXY_RULES": json.dumps(rules), "STUNTHOG_PROXY_LOG_FD": str(descriptor), "STUNTHOG_PROXY_TOKEN": token}
    args = ["mitmdump", "--quiet", "--mode", "transparent@127.0.0.1:" + str(PORT), "--mode", "regular@0.0.0.0:" + str(REGULAR_PORT), "--set", "confdir=" + str(CA), "--set", "connection_strategy=lazy", "--set", "upstream_cert=false", "--set", "flow_detail=0", "--set", "termlog_verbosity=error", "--set", "ssl_insecure=false", "--set", "http3=false", "--set", "stream_large_bodies=1m", "--set", "allow_hosts=^198[.]18[.]0[.]1:", "-s", "/opt/stunthog-proxy/addon.py"]
    for rule in rules:
        source = urlsplit(rule["sourceOrigin"])
        port = source.port or (443 if source.scheme == "https" else 80)
        args.extend(["--set", "allow_hosts=^" + re.escape(source.hostname.rstrip(".")) + "[.]?:" + str(port) + "$"])
    stage = "starting interception listeners"
    child = subprocess.Popen(args, env=environment, preexec_fn=demote, pass_fds=(descriptor,), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    os.close(descriptor)
    signal.signal(signal.SIGTERM, lambda *_: child.terminate())
    signal.signal(signal.SIGINT, lambda *_: child.terminate())
    ready = ROOT / "ready"
    try:
        for _ in range(200):
            if child.poll() is not None:
                raise RuntimeError("The interception proxy did not start.")
            try:
                with socket.create_connection(("127.0.0.1", PORT), timeout=0.1), socket.create_connection(("127.0.0.1", REGULAR_PORT), timeout=0.1):
                    ready.write_text("ready\n")
                    break
            except OSError:
                time.sleep(0.05)
        else:
            child.terminate()
            raise RuntimeError("The interception proxy did not become ready.")
        stage = "running interception listeners"
        code = child.wait()
        if code:
            raise RuntimeError("The interception proxy stopped.")
        return code
    finally:
        ready.unlink(missing_ok=True)
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=5)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        message = "The interception proxy failed while " + stage + " (" + type(error).__name__ + ")."
        try:
            (ROOT / "failure").write_text(message + "\n")
        except OSError:
            pass
        sys.exit(message)
`;
