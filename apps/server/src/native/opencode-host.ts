import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createSocket } from "node:net";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { WorkshopError } from "../adapter.ts";
import { stopChild } from "./process.ts";

export class OpenCodeRequestError extends WorkshopError {
  constructor(code?: number) {
    super(502, code ? `OpenCode 接口返回 HTTP ${code}。` : "OpenCode 接口未响应或连接已断开。");
    this.upstreamStatus = code;
  }
  readonly upstreamStatus?: number;
}

async function loopbackPort() {
  const server = createSocket();
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(error => {
        if (error || !address || typeof address === "string") reject(new OpenCodeRequestError());
        else resolve(address.port);
      });
    });
  });
}

export class OpenCodeHost {
  private child?: ChildProcess;
  private ready?: Promise<void>;
  private base?: string;
  private password = "";
  private stream?: AbortController;
  private stopping = false;

  constructor(private binary: string, private cwd: string, private eventPath: string,
    private onEvent: (event: unknown) => boolean, private onLost: (stopped: boolean) => void) {}

  connect() {
    if (!this.ready) this.ready = this.open().catch(async error => {
      await this.close().catch(() => undefined);
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  private async open() {
    // The v1 CLI interprets --port 0 as its preferred port, usually 4096.
    const port = this.eventPath === "/event" ? await loopbackPort() : 0;
    this.password = randomBytes(32).toString("base64url");
    const child = spawn(this.binary, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: this.cwd, env: { ...process.env, OPENCODE_PASSWORD: this.password, OPENCODE_SERVER_PASSWORD: this.password,
        OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_DISABLE_AUTOUPDATE: "true" },
      stdio: ["ignore", "pipe", "ignore"], shell: false, windowsHide: true,
    });
    this.child = child;
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new OpenCodeRequestError()), 8000);
      const disconnected = () => {
        clearTimeout(timeout);
        reject(new OpenCodeRequestError());
        if (this.child !== child) return;
        this.stream?.abort();
        this.child = undefined;
        this.ready = undefined;
        this.base = undefined;
        child.kill();
        this.onLost(this.stopping);
      };
      child.once("error", disconnected);
      child.once("exit", disconnected);
      createInterface({ input: child.stdout }).on("line", line => {
        if (this.child !== child || this.base) return;
        const match = line.match(/http:\/\/127\.0\.0\.1:[0-9]+/);
        if (!match) return;
        this.base = match[0];
        const controller = new AbortController();
        this.stream = controller;
        void this.listen(controller.signal, () => {
          clearTimeout(timeout);
          resolve();
        }).catch(disconnected);
      });
    });
  }

  async close(stopping = false) {
    const child = this.child;
    if (!child) return;
    this.stopping = stopping;
    try { await stopChild(child); }
    finally { this.stopping = false; }
  }

  private async fetch(path: string, body?: object, method = body === undefined ? "GET" : "POST", signal = AbortSignal.timeout(12_000)) {
    let response: Response;
    try {
      response = await fetch(this.base + path, {
        method, redirect: "error", signal,
        headers: {
          Authorization: `Basic ${Buffer.from("opencode:" + this.password).toString("base64")}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json; charset=utf-8" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch { throw new OpenCodeRequestError(); }
    if (!response.ok) {
      await response.body?.cancel();
      throw new OpenCodeRequestError(response.status);
    }
    return response;
  }

  async json(path: string, body?: object, method?: string): Promise<unknown> {
    const response = await this.fetch(path, body, method);
    if (response.status === 204) return;
    return response.json();
  }

  private async listen(signal: AbortSignal, connected: () => void) {
    const response = await this.fetch(this.eventPath, undefined, "GET", signal);
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new OpenCodeRequestError();
    const reader = response.body.pipeThrough(new TextDecoderStream("utf-8", { fatal: true })).getReader();
    let buffer = "";
    let ready = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new OpenCodeRequestError();
        buffer += value;
        if (buffer.length > 2_000_000) throw new OpenCodeRequestError();
        let frame: RegExpExecArray | null;
        while ((frame = /\r?\n\r?\n/.exec(buffer))) {
          const data = buffer.slice(0, frame.index).split(/\r?\n/).filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).replace(/^ /, "")).join("\n");
          buffer = buffer.slice(frame.index + frame[0].length);
          if (!data) continue;
          if (this.onEvent(JSON.parse(data)) && !ready) { ready = true; connected(); }
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}
