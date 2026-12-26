// The player's half of an edit that takes several rounds: what the model has asked for, and what a click on the game says
// to that. The question stays open while the player looks around, plays on or pauses again.
import * as THREE from "three/webgpu";
import type { Ask, Reply } from "../asset/asks.ts";
import { linearToHex, plainToHex, type Vec3 } from "../asset/model.ts";
import { OBJECT, nameOf, turnedTo, wayOf, type Place, type Step, type Thing } from "../asset/plan.ts";
import { titleOf } from "./made.ts";
import type { Clicked } from "./messages.ts";
import type { Picked, Picker, Through, Under } from "./pick.ts";
import { clearance, ladder, wayTo, waysBeside, type Placer, type Rung } from "./place.ts";
import type { View } from "./stage.ts";
import { inScene, partId, type Tracker } from "./track.ts";

type Sight = NonNullable<Place["sight"]>;
/** What a note is about: the clicked object, what of it can move, and how the player saw it then. */
export interface Subject { about: Picked; sight: Sight; things: Place["things"] }
/** A question that waits for the player. `later`: they have set it aside. */
export interface Open extends Subject { note: number; ask: Ask; later?: boolean }

const cm = (v: number) => Math.round(v * 100) / 100, sizeOf = ({ box }: Rung["extent"]) => box.getSize(new THREE.Vector3()).toArray().map(cm) as Vec3;
const round = (v: Vec3) => v.map(x => Math.round(x * 1e4) / 1e4) as Vec3;

/** The player's right and away, both level. */
export function sightOf(camera: THREE.Camera): Sight {
  const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).setY(0);
  if (right.length() < 1e-3) right.set(1, 0, 0);
  right.normalize();
  return { right: round([right.x, 0, right.z]), away: round([right.z, 0, -right.x]) };
}

function rungsOf(tracker: Tracker, { mesh, nth, copy }: Picked): Rung[] {
  const rungs = ladder(mesh, partId(tracker.tag(mesh)!), nth, tracker);
  // What several parts are in has one name in the list, whichever of them was clicked.
  for (const { object, thing } of rungs) if (object !== mesh) for (const [part, ref] of copy.meshes) {
    let up = 0, o: THREE.Object3D | null | undefined = ref.deref();
    for (; o && o !== object; o = o.parent) up++;
    if (o) { Object.assign(thing, { part, up }); break; }
  }
  return rungs;
}

/** What of the clicked thing can move as one, for a plan and in words. */
export function movable(tracker: Tracker, placer: Placer, picked: Picked): { things: NonNullable<Place["things"]>; told: Clicked["things"] } {
  const rungs = rungsOf(tracker, picked), told = rungs.map(({ name, label, stands, extent, object, thing }) => {
    const also = placer.others(object, thing.nth, picked.asset).map(({ by, steps }) => ({ by, way: round(wayBy(steps, thing)), turn: steps.reduce((sum, s) => sum + (s.values.turn as number), 0) }));
    return { name, label, meshes: stands.length, size: sizeOf(extent), ...(also.length ? { also } : {}) };
  });
  return { things: Object.fromEntries(rungs.map(r => [r.name, r.thing])), told: rungs.length > 1 ? told : undefined };
}
const wayBy = (steps: Step[], { frame }: Thing) => steps.map(s => turnedTo(wayOf(s), s.thing?.frame, frame)).reduce((a, b) => a.map((v, i) => v + b[i]) as Vec3, [0, 0, 0] as Vec3);

export class Answers {
  readonly open: Open[] = [];
  private readonly tracker: Tracker;
  private readonly picker: Picker;
  private readonly placer: Placer;
  /** How a mesh looks, in the words of the description. */
  private readonly look: (mesh: THREE.Mesh, plain?: boolean) => Partial<NonNullable<Reply["object"]>>;
  constructor(tracker: Tracker, picker: Picker, placer: Placer, look: Answers["look"]) { this.tracker = tracker; this.picker = picker; this.placer = placer; this.look = look; }

  /** What can move, by the names that it has in the note, as it stands now. `was`: at the note. */
  private rungs({ about, things = {} }: Open): (Rung & { was: Thing })[] {
    const now = rungsOf(this.tracker, about);
    return Object.entries(things).flatMap(([name, was]) => now.filter(r => nameOf(r.thing, { things: { [name]: was } })).map(r => ({ ...r, name, was })));
  }

  /** What a click says to a question that it can answer, or why it says nothing. `at`: the place, for the mark. `about`: what
   *  the note is about from now on. */
  point(open: Open, views: View[], x: number, y: number): { reply: Reply; at: THREE.Vector3; about?: Subject } | string {
    const { about, ask } = open, { scene } = about;
    if (ask.for === "part") return this.part(open, views, x, y);
    const rungs = inScene(about.copy, scene) ? this.rungs(open) : [], main = rungs.find(r => r.name === OBJECT);
    if (!main) return "The object that this is about is not in the game any more.";
    const itself = through(main), under = this.picker.under(views, x, y, ask.for === "place" ? itself : undefined);
    if (!under || under.sky) return ask.for === "place" && this.picker.under(views, x, y)?.sky === false ? "That is a part of what would move. Click a place beside it." : "There is nothing here. Click a surface.";
    if (under.view.scene !== scene) return "That is in another picture than the object. Click a surface in the game's world.";
    if (ask.for === "place") return { reply: { spot: this.spot(open, rungs, under) }, at: under.point };
    return itself(under.mesh, under.nth) ? "That is the object itself. Click another one." : { reply: { object: this.other(open, rungs, main, under) }, at: under.point };
  }

  private part({ about, sight }: Open, views: View[], x: number, y: number) {
    const under = this.picker.under(views, x, y), found = under && this.tracker.tag(under.mesh)?.asset === about.asset ? this.picker.pick(views, x, y) : undefined;
    if (!found || typeof found === "string") return found ?? "That is not the object that this is about. Click a part of it.";
    // On another copy it is the same part of the one that the note is about.
    const { place, clicked, point, mesh } = found, mine = found.copy === about.copy && found.nth === about.nth, now = mine ? found : { ...about, mesh: about.copy.meshes.get(partId(this.tracker.tag(mesh)!))?.deref() ?? about.mesh };
    const { things, told } = movable(this.tracker, this.placer, now);
    return { reply: { part: { name: clicked.part ?? "", at: place.at!, facing: place.facing!, side: clicked.facing, height: clicked.height, things, told } }, at: point, about: { about: now, sight, things } };
  }

  private way({ sight: { right, away } }: Open, d: Vec3) { return { right: cm(d[0] * right[0] + d[2] * right[2]), away: cm(d[0] * away[0] + d[2] * away[2]), up: cm(d[1]) }; }

  private spot(open: Open, rungs: ReturnType<Answers["rungs"]>, { point, facing, mesh, view }: Under): Reply["spot"] {
    const moves: Record<string, Vec3> = {}, main = through(rungs.find(r => r.name === OBJECT)!);
    let keeps = 0, from!: Vec3;
    for (const r of rungs) {
      // The ground is under all that goes along.
      const { name, extent } = r, { box, foot } = extent, mine = through(r), own = clearance(extent, this.picker.below(view, foot.clone().setY(box.min.y + 0.7 * (box.max.y - box.min.y)), (o, n) => main(o, n) || mine(o, n))), way = wayTo(extent, point, facing, own);
      if (name === OBJECT) { from = way; if (facing.y > 0.5) keeps = cm(own); }
      moves[name] = asThen(r, way);
    }
    return { on: this.nameOf(mesh), facing: facing.y > 0.5 ? "up" : facing.y < -0.5 ? "down" : "side", from: this.way(open, from), ...(keeps ? { keeps } : {}), moves };
  }

  private other(open: Open, rungs: ReturnType<Answers["rungs"]>, main: Rung, { mesh, nth, view }: Under): Reply["object"] {
    const its = ladder(mesh, "", nth, this.tracker).find(r => r.name === OBJECT)!, { right, away } = open.sight, beside: Record<string, Record<string, Vec3>> = {};
    for (const r of rungs) for (const [side, way] of Object.entries(waysBeside(r.extent, its.extent.box, new THREE.Vector3(...right), new THREE.Vector3(...away)))) (beside[side] ??= {})[r.name] = asThen(r, way);
    const off = its.extent.box.getCenter(new THREE.Vector3()).sub(main.extent.box.getCenter(new THREE.Vector3())).toArray() as Vec3;
    return { name: this.nameOf(mesh), size: sizeOf(its.extent), from: this.way(open, off), ...this.look(mesh, view.plain), beside };
  }

  private nameOf(mesh: THREE.Mesh) { return this.tracker.tag(mesh)?.asset.name ?? titleOf(mesh); }
}

/** Lets a click pass through all of something. */
const through = ({ stands }: Rung): Through => (o, n) => stands.some(s => s.mesh === o && (s.n === undefined || s.n === n));
/** A way in the world as it was at the note: what the object hangs in may have turned since. */
const asThen = ({ thing, was }: Rung & { was: Thing }, way: Vec3) => round(turnedTo(way, thing.frame, was.frame));

/** How a mesh looks by its material alone. `plain`: the game shows its colours as the numbers they are. */
export function plainLook(m: THREE.MeshStandardMaterial, plain = false): Partial<NonNullable<Reply["object"]>> {
  const hex = (c: THREE.Color) => (plain ? plainToHex : linearToHex)([c.r, c.g, c.b]);
  return { ...(m.color ? { color: hex(m.color) } : {}), ...(m.roughness === undefined ? {} : { shine: cm(1 - m.roughness), metal: cm(m.metalness) }),
    ...(m.emissive && m.emissiveIntensity > 0 && m.emissive.r + m.emissive.g + m.emissive.b > 0 ? { glow: hex(m.emissive) } : {}), ...(m.map ? { textured: true } : {}) };
}
