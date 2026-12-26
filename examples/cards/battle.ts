// The battle itself. The scene and the HUD read it, and the HUD plays cards in it: both import this module.
export interface Card { name: string; text: string; cost: number; damage: number; heals?: number; tint: string }

const DECK: Card[] = [
  { name: "Ember", text: "Hits for 4", cost: 1, damage: 4, tint: "#ff8a4c" },
  { name: "Gale", text: "Hits for 6", cost: 2, damage: 6, tint: "#7fd6ff" },
  { name: "Bloom", text: "Heals 5", cost: 2, damage: 0, heals: 5, tint: "#8fe08a" },
  { name: "Titan", text: "Hits for 12", cost: 3, damage: 12, tint: "#ffd05c" },
  { name: "Frost", text: "Hits for 8", cost: 2, damage: 8, tint: "#a9b8ff" },
];

export const battle = {
  boss: { name: "Stone Golem", hp: 64, max: 64 },
  you: { hp: 30, max: 30, energy: 3 },
  hand: DECK.slice(0, 5),
  /** Counts the hits, so that who draws one can tell a new one. */
  hits: 0,
  get over(): "won" | "lost" | undefined { return this.boss.hp <= 0 ? "won" : this.you.hp <= 0 ? "lost" : undefined; },
  can(card: Card) { return !this.over && card.cost <= this.you.energy; },
  play(card: Card) {
    if (!this.can(card)) return;
    this.you.energy -= card.cost;
    this.you.hp = Math.min(this.you.max, this.you.hp + (card.heals ?? 0));
    this.hand = this.hand.filter(c => c !== card);
    if (card.damage) { this.boss.hp = Math.max(0, this.boss.hp - card.damage); this.hits++; }
  },
  endTurn() {
    if (this.over) return this.again();
    this.you.hp = Math.max(0, this.you.hp - 5);
    this.you.energy = 3;
    this.hand = DECK.slice();
  },
  again() {
    this.boss.hp = this.boss.max;
    this.you = { hp: 30, max: 30, energy: 3 };
    this.hand = DECK.slice();
  },
};
