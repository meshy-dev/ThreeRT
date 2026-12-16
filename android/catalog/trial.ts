import { click, Controller, visible } from "./controls.ts";

export type TrialStatus = {
  phase: "waiting" | "active" | "unavailable" | "ended";
  reason: string;
  startedAt: number;
  rounds: number;
  activity?: { clockMs: number; speed: number };
};

// Only drive the controls an offline player has. Confirm a change in the title's UI
// before starting the measurement clock. Never score a splash screen as gameplay.
export class Trial {
  readonly status: TrialStatus = { phase: "waiting", reason: "Not started", startedAt: 0, rounds: 0 };
  readonly pad: Controller;
  private raf = 0;
  private requestTime = 0;
  private stepTime = 0;
  private step = 0;
  private wake = 0;
  private before = "";
  private rideState = "riding";
  private pulse = 0;
  private lastRide = 0;
  private checkAt = 0;

  constructor(pad: Controller) { this.pad = pad; }

  get running() { return this.raf !== 0; }

  start() {
    if (this.raf || this.status.phase === "active") return this.status;
    if (this.pad.game.roomRequired || this.pad.game.trial === "room") {
      this.stop("Two players and a room are required", "unavailable");
      return this.status;
    }
    this.pad.reset();
    delete this.status.activity;
    Object.assign(this.status, { phase: "waiting", reason: "Loading game", startedAt: 0, rounds: 0 });
    this.step = this.wake = this.checkAt = 0;
    this.requestTime = this.stepTime = performance.now();
    this.raf = requestAnimationFrame(this.frame);
    return this.status;
  }

  stop(reason: string, phase: TrialStatus["phase"] = "ended") {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.pad.reset();
    this.status.reason = reason;
    this.status.phase = phase;
  }

  private advance(reason: string, t: number, delay = 150) {
    this.status.reason = reason;
    this.stepTime = t;
    this.step++;
    this.wake = t + delay;
  }

  private active(reason: string, t: number) {
    Object.assign(this.status, { phase: "active", reason, startedAt: t, rounds: 1 });
    this.wake = 0;
    this.stepTime = t;
  }

  private frame = () => {
    const t = performance.now();
    try {
      if (this.status.phase === "waiting" && t - this.requestTime > 180000) {
        this.stop("Timed out: " + this.status.reason, "unavailable");
        return;
      }
      if (t >= this.wake) {
        if (this.status.phase === "waiting") this.launch(t);
        else this.replay(t - this.status.startedAt);
      }
    } catch (error) {
      this.stop(String(error), "unavailable");
      return;
    }
    if (this.status.phase === "active" || this.status.phase === "waiting") {
      this.raf = requestAnimationFrame(this.frame);
    }
  };

  private bind(code: string, down: boolean) {
    this.pad.hold("trial:" + code, code, down);
  }

  private launch(t: number) {
    this.wake = t + 100;
    if (!document.querySelector("canvas") || visible("#loading")) return;
    const elapsed = t - this.stepTime;
    switch (this.pad.game.trial) {
      case "derby":
        if (!this.step && click("#play")) this.advance("Garage", t);
        else if (this.step === 1 && click("#start")) this.advance("Derby countdown", t);
        else if (this.step === 2 && /^1:\d\d$/.test(visible("#clock")?.textContent?.trim() ?? "")) {
          if ((globalThis as any).__boot?.input?.scheme !== "gamepad" && !visible("#touch .gas-b")) {
            this.stop("Derby touch controls unavailable", "unavailable");
            return;
          }
          this.before = document.getElementById("boost-fill")?.style.width ?? "";
          this.bind("KeyW", true);
          this.bind("Space", true);
          this.advance("Checking acceleration and boost", t, 60);
        } else if (this.step === 3) {
          const fill = document.getElementById("boost-fill")?.style.width ?? "";
          if (parseFloat(fill) < parseFloat(this.before)) this.active("Derby boost consumed", t);
          else if (elapsed > 4500) this.stop("Derby boost did not respond", "unavailable");
        }
        break;
      case "snowball":
        if (!this.step && click("#sb-go")) this.advance("Solo match countdown", t);
        else if (this.step === 1 && /^2:\d\d$/.test(visible("#sb-timer")?.textContent?.trim() ?? "")) {
          if (!visible("#sb-touch.on:not(.idle) .throw") || !visible("#sb-touch.on .zone.r")) {
            this.stop("Snowball touch controls unavailable", "unavailable");
            return;
          }
          this.bind("KeyW", true);
          this.bind("KeyJ", true);
          this.pad.move(.51, .45);
          this.advance("Checking snowball charge", t, 100);
        } else if (this.step === 2 || this.step === 3) {
          const charge = document.getElementById("sb-charge");
          const width = parseFloat((charge?.firstElementChild as HTMLElement | null)?.style.width ?? "");
          if (this.step === 2 && width > 0 && elapsed >= 400) {
            this.bind("KeyJ", false);
            this.advance("Checking snowball release", t, 100);
          } else if (this.step === 3 && width === 0 && charge?.style.opacity === "0") {
            this.active("Solo throw released", t);
          } else if (elapsed > 4500) this.stop("Snowball charge or release did not respond", "unavailable");
        }
        break;
      case "anatomy": {
        // The timeline can start while geometry is being prepared. An active
        // clock on the loading card is not a valid view of the model.
        if (/Preparing the procedure|Loading anatomy/i.test(document.body?.textContent ?? "")) {
          this.status.reason = "Waiting for anatomy model";
          this.wake = t + 300;
          return;
        }
        const play = visible(".ent .tl .top button:nth-child(2)");
        if (this.step === 0 && play) {
          play.click();
          this.advance("Starting timeline", t, 500);
        } else if (this.step > 0) {
          const time = visible(".ent .tl .row2")?.textContent ?? "";
          if (/0:0[1-9]|0:[1-5]\d|1:[012]\d/.test(time.split("/")[0])) this.active("Timeline running", t);
          else if (play?.textContent?.includes("▶") && elapsed > 2500) {
            play.click();
            this.advance("Waiting for model", t, 500);
          }
        }
        break;
      }
      case "bull":
        if (!this.step && visible(".hud .lb-btn")) {
          this.bind("Space", true);
          this.advance("Opening gate", t, 400);
        } else if (this.step) {
          this.bind("Space", false);
          if (this.ridePhase() === "riding") {
            this.rideState = "riding";
            this.lastRide = this.pulse = this.checkAt = t;
            this.active("Gate opened", t);
          }
          else if (elapsed > 4200 && visible(".hud .lb-btn")) this.step = 0;
        }
        break;
      case "coast": {
        const clock = document.querySelector(".nc .race .total");
        if (!clock) break;
        if (!this.step) {
          this.bind("Enter", true);
          this.advance("Starting time attack", t, 250);
        } else {
          this.bind("Enter", false);
          this.bind("KeyW", true);
          const time = clock.textContent?.trim() ?? "";
          const speed = Number(visible(".nc .speed b")?.textContent);
          if (/^\d+:\d{2}\.\d{2}$/.test(time) && /[1-9]/.test(time) && speed > 0) {
            this.active("Race clock running and car moving", t);
          }
        }
        break;
      }
      case "drift":
        if (!this.step && click("#nd-hud .nd-overlay button.hit")) this.advance("Race countdown", t);
        else if (this.step === 1) {
          const timer = visible("#nd-hud .nd-timing .nd-value")?.textContent;
          if (timer && /^\d\d:\d\d\.\d+/.test(timer) && timer !== "00:00.000") this.active("Race clock running", t);
        }
        break;
      default: this.stop("No isolated input profile", "unavailable");
    }
  }

  // The visible countdown consists of absolutely positioned children. Its
  // container has a zero layout box in Chromium even while the player rides.
  // The rankings button hides on a successful start in both DOM hosts.
  private ridePhase() {
    const menu = document.querySelector<HTMLElement>(".hud .lb-btn");
    const card = document.querySelector<HTMLElement>(".hud .result");
    if (!menu || !card) return "loading";
    if (!card.hidden) return "result";
    return menu.hidden ? "riding" : "gate";
  }

  private ride(now: number) {
    if (now - this.pulse >= 300) this.bind("Space", false);
    if (now < this.checkAt) return;
    this.checkAt = now + 120;
    const phase = this.ridePhase();
    if (phase === "riding") {
      this.lastRide = now;
      if (this.rideState !== "riding") this.status.rounds++;
    } else if (now - this.lastRide > 12000) {
      this.stop("Ride did not restart", "unavailable");
      return;
    }
    if (phase !== this.rideState) {
      this.rideState = phase;
      this.stepTime = now;
    }
    // A button press dismisses the result. A new press opens the next gate.
    // Retry only while the corresponding UI remains, and count confirmed starts.
    const ready = phase === "result" ? now - this.stepTime > 850 : phase === "gate" && now - this.stepTime > 250;
    if (ready && now - this.pulse > 1000) {
      this.bind("Space", true);
      this.pulse = now;
    }
  }

  // Wall-clock input paths make slow and fast runs exercise the same controls per second.
  // They do not change a game's PRNG, score, clock or simulation rules.
  private replay(ms: number) {
    const t = ms * .001;
    switch (this.pad.game.trial) {
      case "derby": case "drift":
        this.bind("KeyW", t % 9 < 8);
        this.bind("KeyA", t % 8 > 1 && t % 8 < 2.6);
        this.bind("KeyD", t % 8 > 4.8 && t % 8 < 6.1);
        this.bind("Space", t % 5 < .8);
        break;
      case "coast":
        this.bind("KeyW", true);
        this.bind("KeyD", t > 5.82 && t < 6.64);
        // Record the visible race state independently of the frame counts.
        // Keep every collision, stall and result screen in the raw trial.
        if (ms >= this.checkAt) {
          this.checkAt = ms + 450;
          const time = document.querySelector(".nc .race .total")?.textContent?.trim();
          const clock = time?.match(/^(\d+):(\d\d)\.(\d\d)$/);
          const speed = Number(visible(".nc .speed b")?.textContent);
          this.status.activity = {
            clockMs: clock ? Number(clock[1]) * 60000 + Number(clock[2]) * 1000 + Number(clock[3]) * 10 : -1,
            speed: Number.isFinite(speed) ? speed : -1,
          };
        }
        break;
      case "snowball":
        this.bind("KeyW", t % 5 < 3);
        this.bind("KeyA", t % 6 < 1.6);
        this.bind("KeyD", t % 6 > 3 && t % 6 < 4.6);
        this.bind("KeyJ", t % 1.65 < 1.18);
        this.bind("Space", t % .41 < .19);
        this.pad.move(.5 + .2 * Math.sin(t * 1.2), .45 + .04 * Math.cos(t));
        break;
      case "anatomy":
        // Play through automatic pauses at the end of each step. Orbiting
        // is still ordinary pointer input, including between steps.
        if (ms >= this.checkAt) {
          this.checkAt = ms + 350;
          const play = visible(".ent .tl .top button:nth-child(2)");
          if (play && /▶|^Play/i.test(play.textContent?.trim() ?? "")) {
            play.click();
            this.status.rounds++;
          }
        }
        this.pad.move(.59 + .075 * Math.sin(t * 1.4), .38 + .032 * Math.sin(t * .7));
        this.bind("Mouse0", t % 6 < 4);
        break;
      case "bull": {
        // A ride lasts at most eight seconds. Continue through retries, including the
        // game's own result animation and gate, rather than timing an idle scorecard.
        this.ride(this.status.startedAt + ms);
        if (!this.running) return;
        this.bind("KeyD", t % 3 < .75);
        this.bind("KeyW", t % 3 >= .75 && t % 3 < 1.5);
        this.bind("KeyA", t % 3 >= 1.5 && t % 3 < 2.25);
        this.bind("KeyS", t % 3 >= 2.25);
        break;
      }
    }
  }
}
