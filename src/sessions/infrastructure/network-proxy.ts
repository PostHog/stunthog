import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NetworkInterceptionRule } from "../../catalog/domain/network-interception.js";
import {
  type NetworkInterceptionEvent,
  networkInterceptionEventSchema,
} from "../domain/network-interception.js";
import { dockerCommand } from "./docker-command.js";
import { reserveDockerContainer } from "./docker-resources.js";
import {
  proxyAddonSource,
  proxyDockerfile,
  proxyEntrypointSource,
} from "./network-proxy/source.js";

// The gateway owns the private CA and network rules. The agent receives only public certificates.
export class NetworkProxy {
  private offset = 0;
  private remaining = "";
  private pending = Promise.resolve();
  private failure: unknown;
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;

  private constructor(
    private readonly directory: string,
    readonly container: string,
    readonly rules: NetworkInterceptionRule[],
    private readonly release: () => void,
    private readonly onEvent: (
      event: NetworkInterceptionEvent,
    ) => Promise<void>,
    private readonly endpoint: string,
    private readonly certificateBundle: string,
    private readonly network: string,
    private readonly proxyAuthorization: string,
  ) {}

  static async start(
    rules: NetworkInterceptionRule[],
    signal: AbortSignal,
    sessionId: string | undefined,
    onEvent: (event: NetworkInterceptionEvent) => Promise<void>,
  ) {
    const directory = await mkdtemp(join(tmpdir(), "stunthog-network-"));
    const reservation = reserveDockerContainer("network", sessionId);
    const token = randomUUID() + randomUUID();
    let container = "";
    let network = "";
    try {
      const build = join(directory, "build");
      await mkdir(build);
      await Promise.all([
        writeFile(join(build, "Dockerfile"), proxyDockerfile),
        writeFile(join(build, "addon.py"), proxyAddonSource),
        writeFile(join(build, "start.py"), proxyEntrypointSource),
        writeFile(join(directory, "rules.json"), JSON.stringify(rules), {
          mode: 0o600,
        }),
        writeFile(join(directory, "proxy-token"), token, { mode: 0o600 }),
      ]);
      const image = (
        await dockerCommand(["build", "--quiet", build], signal)
      ).trim();
      if (!image) throw new Error("Docker did not build the network proxy.");
      network = (
        await dockerCommand(
          [
            "network",
            "create",
            ...reservation.labels.flatMap((label) => ["--label", label]),
            `stunthog-network-${randomUUID()}`,
          ],
          signal,
        )
      ).trim();
      if (!network)
        throw new Error("Docker did not create the session network.");
      container = (
        await dockerCommand(
          [
            "run",
            "--detach",
            "--rm",
            "--user",
            "0",
            "--network",
            network,
            "--cap-drop=ALL",
            "--cap-add=NET_ADMIN",
            "--cap-add=SETUID",
            "--cap-add=SETGID",
            "--cap-add=CHOWN",
            "--cap-add=DAC_OVERRIDE",
            "--security-opt",
            "no-new-privileges",
            "--publish",
            "127.0.0.1::18081",
            ...(process.platform === "linux"
              ? ["--add-host", "host.docker.internal:host-gateway"]
              : []),
            ...[
              ...new Set(
                rules.map((rule) => new URL(rule.sourceOrigin).hostname),
              ),
            ].flatMap((host) => [
              "--add-host",
              `${host}:198.18.0.1`,
              "--add-host",
              `${host}.:198.18.0.1`,
            ]),
            ...reservation.labels.flatMap((label) => ["--label", label]),
            "--mount",
            `type=bind,source=${directory},target=/stunthog-proxy`,
            image,
          ],
          signal,
        )
      ).trim();
      if (!container)
        throw new Error("Docker did not start the network proxy.");
      const ready = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
      while (true) {
        ready.throwIfAborted();
        if (await readFile(join(directory, "ready"), "utf8").catch(() => ""))
          break;
        const running = await dockerCommand(
          ["inspect", "--format", "{{.State.Running}}", container],
          ready,
        ).catch(() => "false");
        if (running.trim() !== "true") {
          const failure = await readFile(
            join(directory, "failure"),
            "utf8",
          ).catch(() => "Check Docker network capabilities.");
          throw new Error(
            `The network proxy could not start. ${failure.trim()}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await mkdir(join(directory, "public"));
      await Promise.all(
        ["public-ca.pem", "ca-bundle.pem"].map((name) =>
          copyFile(join(directory, name), join(directory, "public", name)),
        ),
      );
      const address = (
        await dockerCommand(["port", container, "18081/tcp"], signal)
      ).trim();
      if (!/^127\.0\.0\.1:\d+$/.test(address))
        throw new Error(
          "Docker did not expose the session proxy on localhost.",
        );
      const certificateBundle = await readFile(
        join(directory, "public", "ca-bundle.pem"),
        "utf8",
      );
      const proxy = new NetworkProxy(
        directory,
        container,
        rules,
        reservation.release,
        onEvent,
        `http://${address}`,
        certificateBundle,
        network,
        `Basic ${Buffer.from(`stunthog:${token}`).toString("base64")}`,
      );
      proxy.timer = setInterval(() => void proxy.flush().catch(() => {}), 250);
      proxy.timer.unref();
      return proxy;
    } catch (error) {
      if (container)
        await dockerCommand(
          ["rm", "--force", container],
          AbortSignal.timeout(10000),
        ).catch(() => {});
      reservation.release();
      if (network)
        await dockerCommand(
          ["network", "rm", network],
          AbortSignal.timeout(10000),
        ).catch(() => {});
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  get containerArguments() {
    return [
      "--network",
      `container:${this.container}`,
      "--cap-drop=NET_ADMIN",
      "--cap-drop=NET_RAW",
      "--cap-drop=SETUID",
      "--cap-drop=SETGID",
      "--security-opt",
      "no-new-privileges",
      "--mount",
      `type=bind,source=${join(this.directory, "public")},target=/stunthog-network,readonly`,
    ];
  }

  get environment(): NodeJS.ProcessEnv {
    return {
      NODE_EXTRA_CA_CERTS: "/stunthog-network/public-ca.pem",
      SSL_CERT_FILE: "/stunthog-network/ca-bundle.pem",
      CURL_CA_BUNDLE: "/stunthog-network/ca-bundle.pem",
      REQUESTS_CA_BUNDLE: "/stunthog-network/ca-bundle.pem",
    };
  }

  async configureAgent(container: string, signal: AbortSignal) {
    const uid = (
      await dockerCommand(["exec", container, "id", "-u"], signal)
    ).trim();
    if (uid === "19001")
      throw new Error(
        "The Docker image uses the reserved network proxy user ID 19001.",
      );
    const hosts = [
      ...new Set(this.rules.map((rule) => new URL(rule.sourceOrigin).hostname)),
    ];
    await dockerCommand(
      [
        "exec",
        "--user",
        "0",
        container,
        "sh",
        "-c",
        'set -eu; printf "%s\\n" "$@" >> /etc/hosts; mkdir -p /etc/ssl/certs; cp /stunthog-network/ca-bundle.pem /etc/ssl/certs/ca-certificates.crt; cp /stunthog-network/ca-bundle.pem /etc/ssl/cert.pem',
        "stunthog-network",
        ...hosts.map((host) => `198.18.0.1 ${host} ${host}.`),
      ],
      signal,
    );
  }

  async fetch(input: string | URL, init?: RequestInit): Promise<Response> {
    await this.flush();
    return fetch(input, {
      ...init,
      proxy: {
        url: this.endpoint,
        respectNoProxy: false,
        headers: { "Proxy-Authorization": this.proxyAuthorization },
      },
      tls: { ca: this.certificateBundle },
    });
  }

  async flush() {
    if (this.failure) throw this.failure;
    this.pending = this.pending
      .then(async () => {
        const file = await open(join(this.directory, "events.jsonl"), "r");
        try {
          const buffer = Buffer.alloc(65536);
          while (true) {
            const { bytesRead } = await file.read(
              buffer,
              0,
              buffer.length,
              this.offset,
            );
            if (!bytesRead) break;
            this.offset += bytesRead;
            this.remaining += buffer.toString("utf8", 0, bytesRead);
            while (this.remaining.includes("\n")) {
              const newline = this.remaining.indexOf("\n");
              const line = this.remaining.slice(0, newline);
              this.remaining = this.remaining.slice(newline + 1);
              if (!line.trim()) continue;
              await this.onEvent(
                networkInterceptionEventSchema.parse(JSON.parse(line)),
              );
            }
          }
        } finally {
          await file.close();
        }
      })
      .catch(async (error: unknown) => {
        this.failure = error;
        // Stop routing if evidence cannot be saved. The agent namespace keeps its redirect rules.
        await dockerCommand(
          ["stop", "--time", "1", this.container],
          AbortSignal.timeout(5000),
        ).catch(() => {});
        throw error;
      });
    return this.pending;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    try {
      await dockerCommand(
        ["stop", "--time", "2", this.container],
        AbortSignal.timeout(10000),
      ).catch(() => {});
      await this.flush();
    } finally {
      await dockerCommand(
        ["rm", "--force", this.container],
        AbortSignal.timeout(10000),
      ).catch(() => {});
      this.release();
      await dockerCommand(
        ["network", "rm", this.network],
        AbortSignal.timeout(10000),
      ).catch(() => {});
      await rm(this.directory, { recursive: true, force: true });
    }
  }
}
