type Probe = () => Promise<"active" | "inactive" | "settled" | "unknown">;

export class TurnWatchdog {
  private timer?: NodeJS.Timeout;
  private lastActivity = Date.now();
  private readonly started = Date.now();
  private stopped = false;
  private checking = false;

  constructor(private probe: Probe, private stopTurn: () => Promise<void>, private unresolved: (text: string) => void,
    private idleMs = 300_000, private maxMs = 2_700_000) {
    this.schedule();
  }

  touch() {
    this.lastActivity = Date.now();
    this.schedule();
  }

  close() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private schedule() {
    if (this.stopped || this.checking) return;
    clearTimeout(this.timer);
    const next = Math.min(this.lastActivity + this.idleMs, this.started + this.maxMs);
    this.timer = setTimeout(() => { void this.check(); }, Math.max(0, next - Date.now()));
    this.timer.unref();
  }

  private async check() {
    if (this.stopped) return;
    this.checking = true;
    const activity = this.lastActivity;
    try {
      const native = await this.probe().catch(() => "unknown");
      if (this.stopped || native === "settled") { this.close(); return; }
      if (Date.now() >= this.started + this.maxMs) {
        if (native === "active") await this.stopTurn().catch(() => undefined);
        if (!this.stopped) this.fail("任务已达到总时限，未收到可确认的终止状态。");
        return;
      }
      if (this.lastActivity !== activity || native === "active") this.lastActivity = Date.now();
      else this.fail(native === "inactive" ? "Agent 已空闲，但未收到本轮终止结果。可恢复会话后重试当前检查点。"
        : "长时间未收到进展，暂时无法确认 Agent 状态。");
    } finally {
      this.checking = false;
      this.schedule();
    }
  }

  private fail(text: string) {
    this.close();
    this.unresolved(text);
  }
}
