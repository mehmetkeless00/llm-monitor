/** A waiting line in which owners take turns, however many entries each of them has. */
export class FairLine<T> {
  #waiting = new Map<string, T[]>();

  get size(): number {
    return [...this.#waiting.values()].reduce((sum, { length }) => sum + length, 0);
  }
  count = (owner: string): number => this.#waiting.get(owner)?.length ?? 0;

  add(owner: string, entry: T): void {
    const mine = this.#waiting.get(owner);
    if (mine) mine.push(entry);
    else this.#waiting.set(owner, [entry]);
  }
  /** Who is next. */
  peek(): { owner: string; entry: T } | undefined {
    const first = this.#waiting.entries().next().value;
    return first && { owner: first[0], entry: first[1][0]! };
  }
  take(owner = this.peek()?.owner): { owner: string; entry: T } | undefined {
    const mine = owner === undefined ? undefined : this.#waiting.get(owner);
    if (owner === undefined || !mine) return undefined;
    const entry = mine.shift()!;
    if (!mine.length) this.#waiting.delete(owner);
    return { owner, entry };
  }
  /** The next entry of each owner, in the order of their turns. */
  heads = (): { owner: string; entry: T }[] => [...this.#waiting].map(([owner, mine]) => ({ owner, entry: mine[0]! }));
  /** After an owner had a turn, everyone who is waiting now goes first. */
  toEnd(owner: string): void {
    const mine = this.#waiting.get(owner);
    if (!mine) return;
    this.#waiting.delete(owner);
    this.#waiting.set(owner, mine);
  }
}
