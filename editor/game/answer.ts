// The player's half of an edit that takes several rounds: what the model has asked for, and what a click on the game says
// to that. The question stays open while the player looks around, plays on or pauses again.
import * as THREE from "three/webgpu";
import type { Ask, Reply } from "../asset/asks.ts";
import { linearToHex, type Vec3 } from "../asset/model.ts";
import { OBJECT, type Place } from "../asset/plan.ts";
import { titleOf } from "./made.ts";
import type { Clicked } from "./messages.ts";
import type { Picked, Picker, Through, Under } from "./pick.ts";
import { clearance, ladder, wayTo, waysBeside, type Rung } from "./place.ts";
import type { View } from "./stage.ts";
import { inScene, partId, type Tracker } from "./track.ts";

type Sight = NonNullable<Place["sight"]>;
/** A question that waits for the player. `about`: the object of its note, and how the player saw it then. */
export interface Open { note: number; ask: Ask; about: Picked; sight: Sight }

const cm = (v: number) => Math.round(v * 100) / 100, sizeOf = ({ box }: Rung["extent"]) => box.getSize(new THREE.Vector3()).toArray().map(cm) as Vec3;
const round = (v: Vec3) => v.map(x => Math.round(x * 1e4) / 1e4) as Vec3;

/** The player's right and away, both level. */
export function sightOf(camera: THREE.Camera): Sight {
  const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).setY(0);
  if (right.length() < 1e-3) right.set(1, 0, 0);
  right.normalize();
  return { right: round([right.x, 0, right.z]), away: round([right.z, 0, -right.x]) };
}

const rungsOf = (tracker: Tracker, { mesh, nth }: Picked) => ladder(mesh, partId(tracker.tag(mesh)!), nth);

/** What of the clicked thing can move as one, for a plan and in words. */
export function movable(tracker: Tracker, picked: Picked): { things: Place["things"]; told: Clicked["things"] } {
  const rungs = rungsOf(tracker, picked);
  return { things: Object.fromEntries(rungs.map(r => [r.name, r.thing])), told: rungs.length > 1 ? rungs.map(({ name, label, stands, extent }) => ({ name, label, meshes: stands.length, size: sizeOf(extent) })) : undefined };
}

export class Answers {
  readonly open: Open[] = [];
  private readonly tracker: Tracker;
  private readonly picker: Picker;
  /** How a mesh looks, in the words of the description. */
  private readonly look: (mesh: THREE.Mesh) => Partial<NonNullable<Reply["object"]>>;
  constructor(tracker: Tracker, picker: Picker, look: Answers["look"]) { this.tracker = tracker; this.picker = picker; this.look = look; }

  /** What a click says to a question that it can answer, or why it says nothing. `at`: the place, for the mark. */
  point(open: Open, views: View[], x: number, y: number): { reply: Reply; at: THREE.Vector3 } | string {
    const { about, ask } = open, { scene } = about;
    if (ask.for === "part") return this.part(open, views, x, y);
    if (!inScene(about.copy, scene)) return "The object that this is about is not in the game any more.";
    const rungs = rungsOf(this.tracker, about), main = rungs.find(r => r.name === OBJECT)!, itself: Through = (o, n) => main.stands.some(s => s.mesh === o && (s.n === undefined || s.n === n));
    const under = this.picker.under(views, x, y, ask.for === "place" ? itself : undefined);
    if (!under || under.sky) return "There is nothing here. Click a surface.";
    if (under.view.scene !== scene) return "That is in another picture than the object. Click a surface in the game's world.";
    if (ask.for === "place") return { reply: { spot: this.spot(open, rungs, under, itself) }, at: under.point };
    return itself(under.mesh, under.nth) ? "That is the object itself. Click another one." : { reply: { object: this.other(open, rungs, main, under) }, at: under.point };
  }

  private part({ about }: Open, views: View[], x: number, y: number) {
    const under = this.picker.under(views, x, y), found = under && this.tracker.tag(under.mesh)?.asset === about.asset ? this.picker.pick(views, x, y) : undefined;
    if (!found || typeof found === "string") return found ?? "That is not the object that this is about. Click a part of it.";
    const { place, clicked, point } = found;
    return { reply: { part: { name: clicked.part ?? "", at: place.at!, facing: place.facing!, side: clicked.facing, height: clicked.height } }, at: point };
  }

  private way({ sight: { right, away } }: Open, d: Vec3) { return { right: cm(d[0] * right[0] + d[2] * right[2]), away: cm(d[0] * away[0] + d[2] * away[2]), up: cm(d[1]) }; }

  private spot(open: Open, rungs: Rung[], { point, facing, mesh, view }: Under, itself: Through): Reply["spot"] {
    const moves: Record<string, Vec3> = {};
    let keeps = 0;
    for (const { name, extent } of rungs) {
      const { box, foot } = extent, own = clearance(extent, this.picker.below(view, foot.clone().setY(box.min.y + 0.7 * (box.max.y - box.min.y)), itself));
      if (name === OBJECT && facing.y > 0.5) keeps = cm(own);
      moves[name] = round(wayTo(extent, point, facing, own));
    }
    return { on: this.nameOf(mesh), facing: facing.y > 0.5 ? "up" : facing.y < -0.5 ? "down" : "side", from: this.way(open, moves[OBJECT]), ...(keeps ? { keeps } : {}), moves };
  }

  private other(open: Open, rungs: Rung[], main: Rung, { mesh, nth }: Under): Reply["object"] {
    const its = ladder(mesh, "", nth).find(r => r.name === OBJECT)!, { right, away } = open.sight, beside: Record<string, Record<string, Vec3>> = {};
    for (const { name, extent } of rungs) for (const [side, way] of Object.entries(waysBeside(extent, its.extent.box, new THREE.Vector3(...right), new THREE.Vector3(...away)))) (beside[side] ??= {})[name] = round(way);
    const off = its.extent.box.getCenter(new THREE.Vector3()).sub(main.extent.box.getCenter(new THREE.Vector3())).toArray() as Vec3;
    return { name: this.nameOf(mesh), size: sizeOf(its.extent), from: this.way(open, off), ...this.look(mesh), beside };
  }

  private nameOf(mesh: THREE.Mesh) { return this.tracker.tag(mesh)?.asset.name ?? titleOf(mesh); }
}

/** How a mesh looks by its material alone. */
export function plainLook(m: THREE.MeshStandardMaterial): Partial<NonNullable<Reply["object"]>> {
  const hex = (c: THREE.Color) => linearToHex([c.r, c.g, c.b]);
  return { ...(m.color ? { color: hex(m.color) } : {}), ...(m.roughness === undefined ? {} : { shine: cm(1 - m.roughness), metal: cm(m.metalness) }),
    ...(m.emissive && m.emissiveIntensity > 0 && m.emissive.r + m.emissive.g + m.emissive.b > 0 ? { glow: hex(m.emissive) } : {}), ...(m.map ? { textured: true } : {}) };
}
