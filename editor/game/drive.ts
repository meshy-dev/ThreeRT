// Plays the tool without a person, for the automated checks: input at exact game frames, commands from outside, and a
// record of the game's state after every step.
import * as THREE from "three/webgpu";
import type { LiveEdit } from "./main.ts";
import type { TestRun } from "./messages.ts";
import { fingerprint } from "./track.ts";

interface Act { act: string; [more: string]: any }
const sys = () => (globalThis as any).__native.sys;

export class Driver {
  private readonly live: LiveEdit;
  private readonly test: TestRun;
  private readonly trace: unknown[] = [];
  private last = -1;
  /** When the last game frames began: the game's time and the real one. */
  private readonly times: [number, number][] = [];
  /** What the renderer said about itself at the frames a test asked for. */
  private readonly kept: unknown[] = [];
  private heard: Record<string, number> = {};
  private held?: { left: number; acts: Act[] };

  constructor(live: LiveEdit, test: TestRun = {}) { this.live = live; this.test = test; }

  /** Runs at the start of every frame, paused or not. */
  frame() {
    const { live, test } = this, { clock } = live;
    if (clock.paused) {
      if (!this.held) return;
      const next = this.held.acts.shift();
      if (next) this.act(next);
      if (--this.held.left <= 0) { this.held = undefined; void live.resume(); }
      return;
    }
    if (this.last === clock.frames) return;
    this.last = clock.frames;
    this.times.push([clock.snapshot().now, performance.now()]);
    if (this.times.length > 240) this.times.shift();
    if (test.trace && clock.frames && clock.frames <= test.trace) {
      this.trace.push({ frame: clock.frames, clock: clock.snapshot(), game: (globalThis as any).game?.state?.() });
      if (clock.frames === test.trace) for (let i = 0; i < this.trace.length; i += 50) live.link.send({ t: "trace", frames: this.trace.slice(i, i + 50) });
    }
    for (const a of test.script ?? []) if (a.frame === clock.frames) this.act(a);
  }

  do(m: Act & { id: number }) {
    try {
      const result = this.act(m);
      if (result instanceof Promise) result.then(r => this.live.link.send({ t: "did", id: m.id, result: r }), e => this.live.link.send({ t: "did", id: m.id, error: String(e) }));
      else this.live.link.send({ t: "did", id: m.id, result });
    } catch (e) { this.live.link.send({ t: "did", id: m.id, error: String((e as Error).stack ?? e) }); }
  }

  private act(a: Act): unknown {
    const { live } = this;
    switch (a.act) {
      case "pause": live.pause(); if (a.hold) this.held = { left: a.hold, acts: [...a.during ?? []] }; return;
      case "resume": return live.resume();
      case "key": sys().key(a.code, a.key ?? a.code, a.down ? 1 : 0, 0, 0); return;
      case "pointer": sys().pointer(a.type, a.x, a.y, a.button ?? 0, a.buttons ?? 0, a.dx ?? 0, a.dy ?? 0, 0); return;
      case "pick": {
        const at = a.object ? this.screen(a.object, a.lift) : a.at ? this.project(new THREE.Vector3(...a.at as [number, number, number])) : { x: a.x * innerWidth, y: a.y * innerHeight };
        const p = live.pickAt(at.x, at.y);
        return typeof p === "string" ? { error: p, at } : { key: p.asset.key, copy: p.copy.id, place: p.place, clicked: p.clicked, at };
      }
      case "probe": {
        // A click on a given side of an object, whether or not the camera can see it now.
        const view = live.stage.view!, o = view.scene.getObjectByName(a.object)!, box = new THREE.Box3().setFromObject(o, true), middle = box.getCenter(new THREE.Vector3()).add(new THREE.Vector3(...a.shift as [number, number, number]).multiply(box.getSize(new THREE.Vector3())));
        const from = new THREE.Vector3(...a.from as [number, number, number]).normalize(), reach = box.getSize(new THREE.Vector3()).length() * 0.75;
        const ray = new THREE.Raycaster(middle.clone().addScaledVector(from, reach), from.clone().negate());
        const found = live.tracker.silently(() => live.picker.along(ray, view)), p = a.select ? live.choose(found, innerWidth / 2, innerHeight / 2) : found;
        return typeof p === "string" ? { error: p } : { key: p.asset.key, copy: p.copy.id, place: p.place, clicked: p.clicked };
      }
      case "look": {
        // Around an object or a place, by angles to the side and up in degrees, then closer to it.
        const { stage } = live, p = a.object ? new THREE.Box3().setFromObject(this.find(a.object), true).getCenter(new THREE.Vector3()) : new THREE.Vector3(...a.at as [number, number, number]), camera = stage.look()!;
        camera.turn(p, (a.side ?? 0) * Math.PI / 180, (a.rise ?? 0) * Math.PI / 180);
        if (a.near) camera.near(p, a.near);
        live.look.moved();
        return { at: camera.at.toArray(), turned: camera.turned.toArray() };
      }
      case "home": live.home(); return;
      case "camera": { const { camera } = live.stage.view!; return { at: new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld).toArray(), ahead: camera.getWorldDirection(new THREE.Vector3()).toArray(), free: !!live.stage.free }; }
      case "note": return live.submit(a.text, a.all);
      case "asking": { const { note, ask } = live.asking ?? {}; return { note, ask }; }
      case "point": {
        const at = a.object ? this.screen(a.object, a.lift) : a.at ? this.project(new THREE.Vector3(...a.at as [number, number, number])) : { x: a.x * innerWidth, y: a.y * innerHeight }, said = live.point(at.x, at.y);
        return typeof said === "string" ? { error: said, at } : { ...said, at };
      }
      case "answer": live.answer(a.reply); return;
      // What a person does with the panel: text and Enter, or one of its buttons.
      case "type": live.panel.type(a.text); return;
      case "press": live.panel.press(a.button); return;
      case "where": return a.object ? this.screen(a.object, a.lift) : this.project(new THREE.Vector3(...a.at as [number, number, number]));
      case "slide": live.setSlider(a.step, a.param, a.value, !!a.done); return;
      case "undo": case "redo": live.back(a.act); return;
      case "scene": return this.scene();
      case "materials": {
        // What the drawn objects are made of, for a look at a game nobody has seen before.
        const out: unknown[] = [];
        for (const { scene } of live.stage.views()) scene.traverseVisible(o => {
          const m = o as THREE.InstancedMesh, list = m.isMesh ? [m.material].flat() as (THREE.MeshStandardMaterial & Record<string, any>)[] : [];
          for (const x of list) out.push({ name: m.name, asset: live.tracker.tag(m)?.asset.key, type: x.type, color: x.color?.getHexString(), map: !!x.map, vertexColors: x.vertexColors, colored: !!m.geometry.attributes.color, instances: m.isInstancedMesh ? m.count : undefined, tinted: !!m.instanceColor, own: Object.hasOwn(x, "onBeforeCompile"), vertices: m.geometry.attributes.position?.count });
        });
        return out;
      }
      case "game": return (globalThis as any).game?.state?.();
      case "call": return (globalThis as any).game[a.name](...a.args ?? []);
      case "clock": return { ...live.clock.snapshot(), paused: live.clock.paused, real: performance.now() };
      case "frames": return new Promise(done => { const from = performance.now(); let n = 0; const count = () => { if (++n < 30) live.nextFrame(count); else done((n - 1) / (performance.now() - from) * 1000); }; live.nextFrame(count); });
      case "listen": {
        // Counts what reaches the game: these listeners come after the tool's.
        this.heard = {};
        // Without a window nothing can hold the pointer, so this says yes in its place.
        sys().setCursorGrab ??= (on: boolean) => { if (on) queueMicrotask(() => sys().pointerLockChanged(true)); };
        for (const type of ["keydown", "keyup", "pointerdown", "pointermove", "pointerup", "mousedown", "mouseup", "click", "wheel"]) window.addEventListener(type, () => { this.heard[type] = (this.heard[type] ?? 0) + 1; }, true);
        return;
      }
      case "heard": return { ...this.heard, locked: !!document.pointerLockElement };
      case "lock": return (live.stage.view!.renderer.domElement as HTMLElement).requestPointerLock();
      case "rows": return live.rows;
      case "panel": return { html: live.panel.root.outerHTML.length, text: live.panel.root.textContent };
      case "times": return this.times;
      case "boxes": return Object.fromEntries([...live.panel.root.querySelectorAll("[data-act]")].map(e => { const b = e.getBoundingClientRect(); return [[e.getAttribute("data-act"), e.getAttribute("data-param")].filter(Boolean).join(":"), [b.x, b.y, b.width, b.height].map(Math.round)]; }));
      case "page": {
        // Asks the script that window.ts has added to the overlay's page to type, click or drag there.
        let e = document.getElementById("live-edit-test");
        if (!e) { e = document.createElement("i"); e.id = "live-edit-test"; e.setAttribute("style", "display:none"); document.body.appendChild(e); }
        e.setAttribute("data-do", JSON.stringify(a.do));
        return;
      }
      case "slides": return live.slides;
      case "slideStages": return live.slideStages;
      case "stands": {
        const o = this.find(a.object), box = new THREE.Box3().setFromObject(o, true);
        return { own: [...o.position.toArray(), ...o.quaternion.toArray()], world: o.matrixWorld.toArray(), low: box.min.toArray(), high: box.max.toArray() };
      }
      case "below": {
        // The height of an object's surface straight under a point, as drawn.
        const { scene } = live.stage.view!, o = scene.getObjectByName(a.object)!;
        o.updateWorldMatrix(true, true);
        return new THREE.Raycaster(new THREE.Vector3(a.x, 50, a.z), new THREE.Vector3(0, -1, 0)).intersectObject(o, true)[0]?.point.y;
      }
      case "stats": return (live.stage.view?.renderer as any)?.getHybridStats?.();
      case "keep": this.kept.push({ ...this.act({ act: "stats" }) as object, frames: live.clock.frames, paused: live.clock.paused, prize: (this.act({ act: "game" }) as any)?.prize }); return;
      case "kept": return this.kept;
      case "shot": sys().shot(a.path); return;
      case "exit": setTimeout(() => sys().exit(a.code ?? 0), 0); return;
    }
    throw new Error("Unknown act " + a.act);
  }

  /** Where the middle of an object is on screen. `lift` moves up by a share of its height. */
  private screen(name: string, lift = 0) {
    const o = this.find(name);
    const box = new THREE.Box3().setFromObject(o, true), p = box.getCenter(new THREE.Vector3());
    p.y += (box.max.y - box.min.y) * lift;
    return this.project(p);
  }

  private find(name: string): THREE.Object3D {
    const o = this.live.stage.view!.scene.getObjectByName(name) ?? this.copyRoot(name);
    if (!o) throw new Error("No object " + name);
    return o;
  }

  private project(p: THREE.Vector3) {
    p.project(this.live.stage.view!.camera);
    return { x: (p.x + 1) / 2 * innerWidth, y: (1 - p.y) / 2 * innerHeight };
  }

  private copyRoot(id: string) {
    for (const a of this.live.tracker.assets.values()) for (const c of a.copies) if (c.id === id) return c.root.deref();
  }

  /** Every copy of every asset, with a fingerprint of the surface it shows. */
  private scene() {
    const print = (a?: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null) => a ? fingerprint(new Uint8Array((a as THREE.BufferAttribute).array.buffer as ArrayBuffer, (a as THREE.BufferAttribute).array.byteOffset, (a as THREE.BufferAttribute).array.byteLength)) : "";
    return [...this.live.tracker.assets.values()].map(asset => ({
      key: asset.key, name: asset.name, copies: asset.copies.map(c => ({
        id: c.id, meshes: [...c.meshes].map(([part, ref]) => {
          const m = ref.deref(), material = m && this.live.swapper.materialOf(m) as unknown as THREE.MeshStandardMaterial, g = m?.geometry;
          return m && { part, vertices: g!.attributes.position.count, position: print(g!.attributes.position as THREE.BufferAttribute), normal: print(g!.attributes.normal as THREE.BufferAttribute), color: print(g!.attributes.color as THREE.BufferAttribute),
            index: print(g!.index), attributes: Object.keys(g!.attributes), uuid: g!.uuid, geometry: g!.id, material: material?.uuid, base: material?.color?.getHexString(), roughness: material?.roughness, metalness: material?.metalness,
            glow: [material?.emissive?.getHexString(), material?.emissiveIntensity], tangent: print(g!.attributes.tangent as THREE.BufferAttribute), bones: (m as unknown as THREE.SkinnedMesh).skeleton?.bones[0].matrix.elements.map(v => Math.round(v * 1e5)) };
        }),
      })),
    }));
  }
}
