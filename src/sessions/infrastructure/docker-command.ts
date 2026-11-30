import { spawn } from "node:child_process";

export function dockerCommand(
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolveCommand, reject) => {
    const child = spawn("docker", args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const abort = () => child.kill();

    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      signal?.removeEventListener("abort", abort);

      if (signal?.aborted) reject(signal.reason);
      else if (code === 0) resolveCommand(Buffer.concat(stdout).toString());
      else
        reject(
          new Error(
            `Docker exited with code ${code}: ${Buffer.concat(stderr).toString().trim()}`,
          ),
        );
    });
  });
}
