import { Controller, type Game, type PadEvent } from "./controls.ts";
import { Trial, type TrialStatus } from "./trial.ts";

type Host = typeof globalThis & {
  __boot?: { game?: Game };
  __pad?: (event: PadEvent) => void;
  __trial?: TrialStatus;
  __guestTrial?: {
    start: (status: TrialStatus, pad: Controller) => TrialStatus | void;
    stop?: (reason: string, status: TrialStatus, pad: Controller) => void;
  };
  __startTrial?: () => TrialStatus;
  __stopTrial?: () => void;
  __disposePad?: () => void;
};

export function installPad(host: Host, game: Game) {
  host.__disposePad?.();
  const pad = new Controller(game);
  const trial = new Trial(pad);
  const navigator = host.navigator;
  const oldPad = navigator && Object.getOwnPropertyDescriptor(navigator, "getGamepads");
  if (pad.standard && navigator) {
    Object.defineProperty(navigator, "getGamepads", { configurable: true, value: pad.standard.poll });
  }
  let guestActive = false;
  const stop = (reason = "Stopped") => {
    if (guestActive) {
      guestActive = false;
      host.__guestTrial?.stop?.(reason, trial.status, pad);
    }
    trial.stop(reason);
  };
  const onBlur = () => { stop(); pad.reset(); };
  const dispose = () => {
    onBlur();
    if (pad.standard && navigator && navigator.getGamepads === pad.standard.poll) {
      if (oldPad) Object.defineProperty(navigator, "getGamepads", oldPad);
      else Reflect.deleteProperty(navigator, "getGamepads");
    }
    host.removeEventListener("blur", onBlur);
    host.removeEventListener("pagehide", dispose);
    delete host.__disposePad;
    delete host.__startTrial;
    delete host.__stopTrial;
    delete host.__pad;
  };
  host.__pad = e => {
    if (trial.running || guestActive) {
      if (e.type === "cancel") { pad.input(e); return; }
      if ((e.type === "button" || e.type === "deck") && !e.down) return;
      if (e.type === "axis" && Math.max(Math.abs(e.lx), Math.abs(e.ly), Math.abs(e.rx), Math.abs(e.ry), e.lt ?? 0, e.rt ?? 0) < .2) return;
      stop("Manual input");
    }
    pad.input(e);
  };
  host.__trial = trial.status;
  host.__startTrial = () => {
    if (host.__guestTrial) {
      guestActive = true;
      Object.assign(trial.status, { phase: "waiting", reason: "Loading game", startedAt: 0, rounds: 0 });
      host.__guestTrial.start(trial.status, pad);
      return trial.status;
    }
    return trial.start();
  };
  host.__stopTrial = () => stop();
  host.__disposePad = dispose;
  host.addEventListener("blur", onBlur);
  host.addEventListener("pagehide", dispose);
}

const host = globalThis as Host;
if (host.__boot?.game && (host.__boot.game.companion?.deck?.length || host.__boot.game.controlSpec || host.__boot.game.controls || host.__boot.game.trialSpec || host.__boot.game.guestTrial)) {
  installPad(host, host.__boot.game);
}
