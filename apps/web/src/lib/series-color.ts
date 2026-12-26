const SLOTS = 6;

/**
 * Gives each entity a colour from the alphabetical list of all entities, not
 * from its current rank, so filtering or sorting never repaints the others.
 * Past six, the rest share the neutral "other" colour.
 */
export function seriesColors(all: string[]): (name: string) => string {
  const order = [...new Set(all)].sort();
  return (name) => {
    const index = order.indexOf(name);
    return index >= 0 && index < SLOTS ? `var(--s${index + 1})` : "var(--s-other)";
  };
}
