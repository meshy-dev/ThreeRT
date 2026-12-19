// Generic declarative trial runner driven entirely by `threert.json` `trial`
// specifications (or `ThreeRT.trial.register` in first-party non-DOM games).
// Contains zero per-game branches or title identifiers.
import { Controller, click, visible } from "./controls.ts";
import type { ControlTarget, TrialBootStep, TrialMatchSpec, TrialRetryRule, TrialSpec } from "./manifest.ts";

export type TrialPhase = "idle" | "waiting" | "active" | "unavailable" | "stopped";
export type TrialStatus = {
  phase: TrialPhase;
  reason: string;
  startedAt: number;
  rounds: number;
  activity?: Record<string, number>;
};

function matchesCondition(cond: TrialMatchSpec): boolean {
  const el = document.querySelector<HTMLElement>(cond.selector);
  if (!el) return false;
  if (cond.hidden !== undefined) return !!el.hidden === cond.hidden;
  if (cond.nonZeroNumber) {
    const v = Number(visible(cond.selector)?.textContent);
    return Number.isFinite(v) && v > 0;
  }
  if (cond.pattern !== undefined) {
    const text = (visible(cond.selector) ?? el).textContent?.trim() ?? "";
    return new RegExp(cond.pattern).test(text);
  }
  return !!visible(cond.selector);
}

function ruleMatches(rule: Pick<TrialRetryRule, "whenVisible" | "whenHidden" | "whenText">): boolean {
  if (rule.whenVisible && !visible(rule.whenVisible)) return false;
  if (rule.whenHidden) {
    const el = document.querySelector<HTMLElement>(rule.whenHidden);
    if (!el || !el.hidden) return false;
  }
  if (rule.whenText) {
    const el = visible(rule.whenText.selector);
    if (!el || !new RegExp(rule.whenText.pattern).test(el.textContent?.trim() ?? "")) return false;
  }
  return true;
}

export class Trial {
  readonly pad: Controller;
  readonly status: TrialStatus = { phase: "idle", reason: "Ready", startedAt: 0, rounds: 0 };
  running = false;
  private raf = 0;
  private step = 0;
  private readonly scheme = (globalThis as any).__boot?.input?.scheme;
  private stepTime = 0;
  private stepExecuted = false;
  private wake = 0;
  private deadline = 0;
  private checkAt = 0;
  private recordedWidth = "";
  private retryEnteredAt = new Map<number, number>();
  private retryFiredAt = new Map<number, number>();
  private releaseTimers = new Map<string, number>();

  constructor(pad: Controller) { this.pad = pad; }

  start(): TrialStatus {
    this.stop("Restarting");
    if (this.pad.game.roomRequired) {
      return this.finish("Two signed-in players and an external room are required", "unavailable");
    }
    if (!this.pad.game.trialSpec) {
      return this.finish("No declarative trial profile in threert.json", "unavailable");
    }
    this.running = true;
    const t = performance.now();
    this.step = 0;
    this.stepTime = t;
    this.stepExecuted = false;
    this.wake = 0;
    this.checkAt = 0;
    this.recordedWidth = "";
    this.retryEnteredAt.clear();
    this.retryFiredAt.clear();
    this.releaseTimers.clear();
    this.deadline = t + Math.min(180000, Math.max(1000, this.pad.game.trialSpec.bootTimeoutMs ?? 45000));
    Object.assign(this.status, { phase: "waiting", reason: "Loading game", startedAt: 0, rounds: 0, activity: undefined });
    this.raf = requestAnimationFrame(this.frame);
    return this.status;
  }

  stop(reason = "Stopped") {
    if (!this.running && this.status.phase !== "waiting" && this.status.phase !== "active") return;
    this.finish(reason, "stopped");
  }

  private finish(reason: string, phase: TrialPhase): TrialStatus {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.releaseTimers.clear();
    this.pad.reset();
    this.status.phase = phase;
    this.status.reason = reason;
    return this.status;
  }

  private active(reason: string, now: number) {
    this.status.phase = "active";
    this.status.reason = reason;
    this.status.startedAt = now;
    this.status.rounds = 1;
    this.checkAt = now;
  }

  private advance(reason: string, now: number, delay = 350) {
    this.step++;
    this.stepExecuted = false;
    this.stepTime = now;
    this.wake = now + delay;
    this.status.reason = reason;
  }

  private bind(source: string, target: ControlTarget, down: boolean) {
    this.pad.hold("trial:" + source, target, down);
  }

  private frame = () => {
    this.raf = 0;
    if (!this.running) return;
    const spec = this.pad.game.trialSpec;
    if (!spec) {
      this.finish("Missing trialSpec", "unavailable");
      return;
    }
    const now = performance.now();
    for (const [key, until] of this.releaseTimers) {
      if (now >= until) {
        this.releaseTimers.delete(key);
        this.bind(key, key, false);
      }
    }
    if (this.status.phase === "waiting") {
      if (now > this.deadline) {
        this.finish(`Timed out while ${this.status.reason.toLowerCase()}`, "unavailable");
        return;
      }
      if (now >= this.wake) this.launch(spec, now);
    } else if (this.status.phase === "active") {
      this.evaluateRetries(spec, now);
      if (!this.running) return;
      this.replay(spec, now - this.status.startedAt);
    }
    if (this.status.phase === "active" || this.status.phase === "waiting") {
      this.raf = requestAnimationFrame(this.frame);
    }
  };

  private stepPreconditionMet(step: TrialBootStep): boolean {
    if (step.whenExists && !document.querySelector(step.whenExists)) return false;
    if (step.whenVisible && !visible(step.whenVisible)) return false;
    if (step.whenHidden && visible(step.whenHidden)) return false;
    if (step.whenText) {
      const text = step.whenText.selector
        ? (visible(step.whenText.selector)?.textContent?.trim() ?? "")
        : (document.body?.textContent ?? "");
      const matched = new RegExp(step.whenText.pattern, "i").test(text);
      if (step.whenText.negate ? matched : !matched) return false;
    }
    return true;
  }

  private executeStepActions(step: TrialBootStep): boolean {
    if (step.requireTouchControls?.length && this.scheme !== "gamepad") {
      if (step.requireTouchControls.some(sel => !visible(sel))) {
        this.finish("Required on-screen touch controls unavailable", "unavailable");
        return false;
      }
    }
    if (step.click && !click(step.click)) return false;
    if (step.recordWidthOf) {
      const el = document.querySelector<HTMLElement>(step.recordWidthOf);
      this.recordedWidth = el?.style.width ?? "";
    }
    if (step.release) {
      const list = Array.isArray(step.release) ? step.release : [step.release];
      for (const k of list) this.bind(k, k, false);
    }
    if (step.press) {
      const list = Array.isArray(step.press) ? step.press : [step.press];
      list.forEach((target, idx) => {
        const id = typeof target === "string" ? target : `press_${this.step}_${idx}`;
        this.bind(id, target, true);
      });
    }
    if (step.move) this.pad.move(step.move[0], step.move[1]);
    return true;
  }

  private launch(spec: TrialSpec, t: number) {
    this.wake = t + 100;
    if (!document.querySelector("canvas")) return;
    if (spec.waitHidden && visible(spec.waitHidden)) return;
    if (spec.waitBodyNotMatching && new RegExp(spec.waitBodyNotMatching, "i").test(document.body?.textContent ?? "")) {
      this.status.reason = "Waiting for scene preparation";
      this.wake = t + 250;
      return;
    }

    const step = spec.boot[this.step];
    if (!step) {
      this.active("Trial ready", t);
      return;
    }

    const elapsed = t - this.stepTime;
    const hasGate = !!(step.activeWhen || step.activeWhenWidthDecreased);

    if (!this.stepExecuted) {
      if (!this.stepPreconditionMet(step)) return;
      if (!this.executeStepActions(step)) return;
      if (!this.running) return;
      this.stepExecuted = true;
      this.stepTime = t;
      if (!hasGate) {
        if (this.step + 1 < spec.boot.length) {
          this.advance(step.label ?? `Boot step ${this.step + 1}`, t, step.waitMs ?? 300);
        } else {
          this.active(step.label ?? "Gameplay active", t);
        }
        return;
      }
      if (step.waitMs) {
        this.wake = t + step.waitMs;
        return;
      }
    }

    if (step.activeWhenWidthDecreased) {
      const el = document.querySelector<HTMLElement>(step.activeWhenWidthDecreased);
      const cur = parseFloat(el?.style.width ?? "");
      const prev = parseFloat(this.recordedWidth);
      if (Number.isFinite(cur) && Number.isFinite(prev) && cur < prev) {
        this.active(step.label ?? "Gameplay active", t);
        return;
      }
    }

    if (step.activeWhen) {
      const list = Array.isArray(step.activeWhen) ? step.activeWhen : [step.activeWhen];
      if (list.every(matchesCondition)) {
        if (this.step + 1 < spec.boot.length) {
          this.advance(step.label ?? `Boot step ${this.step + 1}`, t, step.waitMs ?? 150);
        } else {
          this.active(step.label ?? "Gameplay active", t);
        }
        return;
      }
    }

    if (step.retryAfterMs && elapsed >= step.retryAfterMs) {
      this.step = 0;
      this.stepExecuted = false;
      this.stepTime = t;
      return;
    }
    if (step.timeoutMs && elapsed > step.timeoutMs) {
      this.finish(`${step.label ?? "Trial step"} did not respond`, "unavailable");
    }
  }

  private evaluateRetries(spec: TrialSpec, now: number) {
    if (!spec.retry?.length || now < this.checkAt) return;
    this.checkAt = now + 150;
    spec.retry.forEach((rule, idx) => {
      if (!ruleMatches(rule)) {
        this.retryEnteredAt.delete(idx);
        return;
      }
      const entered = this.retryEnteredAt.get(idx) ?? (this.retryEnteredAt.set(idx, now), now);
      if (now - entered < (rule.delayMs ?? 0)) return;
      const lastFired = this.retryFiredAt.get(idx) ?? 0;
      if (now - lastFired < (rule.cooldownMs ?? 900)) return;
      this.retryFiredAt.set(idx, now);
      if (rule.click) click(rule.click);
      if (rule.tapKey) {
        this.bind(rule.tapKey, rule.tapKey, true);
        this.releaseTimers.set(rule.tapKey, now + 260);
      }
      if (rule.countRound) this.status.rounds++;
    });
  }

  private replay(spec: TrialSpec, ms: number) {
    const t = ms * .001;
    for (let i = 0; i < (spec.loop?.length ?? 0); i++) {
      const track = spec.loop![i];
      if (track.kind === "key") {
        let down = true;
        if (track.periodSec && track.periodSec > 0) {
          const phase = t % track.periodSec;
          const start = track.startSec ?? 0;
          const end = track.endSec ?? track.periodSec;
          down = phase >= start && phase < end;
        }
        this.bind(`loop_${i}`, track.target, down);
      } else if (track.kind === "pointer-orbit") {
        const dx = track.ampX * Math.sin(t * track.freqX);
        const dy = track.ampY * (track.useCosY ? Math.cos(t * track.freqY) : Math.sin(t * track.freqY));
        this.pad.move(track.centerX + dx, track.centerY + dy);
      }
    }
    if (spec.telemetry) {
      const tel = spec.telemetry;
      const activity: Record<string, number> = {};
      if (tel.clockSelector) {
        const time = document.querySelector(tel.clockSelector)?.textContent?.trim();
        const m = time?.match(/^(\d+):(\d\d)\.(\d\d)$/);
        activity.clockMs = m ? Number(m[1]) * 60000 + Number(m[2]) * 1000 + Number(m[3]) * 10 : -1;
      }
      if (tel.speedSelector) {
        const speed = Number(visible(tel.speedSelector)?.textContent);
        activity.speed = Number.isFinite(speed) ? speed : -1;
      }
      this.status.activity = activity;
    }
  }
}
