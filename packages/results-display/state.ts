/** Owns page membership and hatch timing. Pages follow global number order
 * between hatches. An active hatch reserves the first cell of the freshest page.
 * Reordering keeps the selected page index. Expiry keeps the selected snapshot
 * until the viewer leaves it. Supplied times are monotonic. */
export type ResultPhase = 'egg' | 'shake' | 'bloom' | 'reveal' | 'result';
export const hatchTiming = { shake: 1400, bloom: 2450, reveal: 2850, done: 4850 } as const;
const pageSize = 9;
type Result = { id: string; number: number };

export class ResultsQueue {
  // Pages and their contents run from oldest to freshest. The egg is appended
  // temporarily so it renders first until the completed result is sorted.
  pages: string[][] = [[]];
  private pending: { id: string; ordinary: boolean }[] = [];
  seen = new Set<string>();
  hatched = new Set<string>();
  page = 0;
  pageVersion = 0;
  enteringUntil: number | null = null;
  reduced = false;
  private valid = new Set<string>();
  private eligible = new Set<string>();
  private retained = new Set<string>();
  private numbers = new Map<string, number>();
  private hatch: { id: string; started: number; phase: ResultPhase } | null = null;

  private get latest() { return this.pages.length - 1; }
  private members(page: number) {
    return this.pages[page].filter(id => this.valid.has(id) || (page === this.page && this.retained.has(id)));
  }
  private get visiblePages() {
    return this.pages.flatMap((ids, page) =>
      page === this.page || page === this.latest || ids.some(id => this.valid.has(id)) ? [page] : []);
  }
  get pageCount() { return this.visiblePages.length; }
  get pagePosition() { return this.visiblePages.indexOf(this.page); }
  get isLatest() { return this.page === this.latest; }
  get hasPrevious() { return this.pagePosition > 0; }
  get phase(): ResultPhase { return this.isLatest ? this.hatch?.phase ?? 'result' : 'result'; }
  get hatchId() { return this.isLatest ? this.hatch?.id ?? null : null; }
  get cells(): (string | null)[] {
    const ids = this.members(this.page).reverse();
    return Array.from({ length: pageSize }, (_, index) => ids[index] ?? null);
  }

  /** Opening-snapshot cards are shown without a hatch, including late decodes. */
  bootstrap(results: Result[], saved: string[][], page?: number, snapshot = results) {
    for (const { id, number } of snapshot) this.numbers.set(id, number);
    this.pages = saved.length ? saved.map(ids => ids.filter(id => this.numbers.has(id))) : [[]];
    this.valid = new Set(results.map(({ id }) => id));
    this.eligible = new Set(this.numbers.keys());
    const assigned = new Set(this.pages.flat());
    for (const { id } of [...results].sort((a, b) => a.number - b.number)) {
      if (!assigned.has(id)) this.append(id);
      this.seen.add(id);
      this.hatched.add(id);
    }
    this.orderPages();
    this.page = page !== undefined && this.pages[page]?.length ? page : this.latest;
  }

  sync(results: Result[], now: number, animate: boolean, initialIds: ReadonlySet<string>, eligible: Set<string>) {
    this.eligible = eligible;
    for (const { id, number } of results) this.numbers.set(id, number);
    const current = this.members(this.page);
    this.valid = new Set(results.map(({ id }) => id));
    for (const id of current) if (!this.valid.has(id)) this.retained.add(id);
    this.pending = this.pending.filter(({ id }) => this.valid.has(id));
    for (const { id } of results) {
      if (this.seen.has(id)) continue;
      this.seen.add(id);
      if (initialIds.has(id) && this.pages.some(page => page.includes(id))) this.hatched.add(id);
      else this.pending.push({ id, ordinary: initialIds.has(id) });
    }
    if (animate) this.advance(now);
  }

  hide(id: string) {
    this.valid.delete(id);
    this.eligible.delete(id);
    this.retained.delete(id);
    this.pending = this.pending.filter(value => value.id !== id);
    this.pages = this.pages.map(page => page.filter(value => value !== id));
    if (this.hatch?.id === id) this.hatch = null;
  }

  turn(direction: -1 | 1, now: number) {
    if (this.enteringUntil !== null) return;
    const pages = this.visiblePages;
    const target = pages[pages.indexOf(this.page) + direction];
    if (target === undefined) return;
    this.showPage(target);
    this.enteringUntil = now + (this.reduced ? 200 : 700);
  }

  private showPage(page: number) {
    this.page = page;
    this.pageVersion++;
    this.retained.clear();
    this.enteringUntil = null;
  }

  private compare(a: string, b: string) {
    return this.numbers.get(a)! - this.numbers.get(b)! || b.localeCompare(a);
  }

  private orderPages() {
    const ordered = this.pages.flat().sort((a, b) => this.compare(a, b));
    let offset = 0;
    // Keep each page's size and index, including spaces left by hides.
    this.pages = this.pages.map(ids => {
      const start = offset;
      offset += ids.length;
      return ordered.slice(start, offset);
    });
  }

  private append(id: string) {
    const latest = this.pages[this.latest].filter(id =>
      this.eligible.has(id) || (this.isLatest && this.retained.has(id)));
    this.pages[this.latest] = latest;
    if (latest.length === pageSize) this.pages.push([id]);
    else latest.push(id);
  }

  advance(now: number) {
    if (this.enteringUntil !== null && now >= this.enteringUntil) this.enteringUntil = null;
    if (this.hatch) {
      const elapsed = now - this.hatch.started;
      if (elapsed < (this.reduced ? 1850 : hatchTiming.done)) {
        this.hatch.phase = this.reduced ? (elapsed >= 1400 ? 'reveal' : 'egg')
          : elapsed >= hatchTiming.reveal ? 'reveal' : elapsed >= hatchTiming.bloom ? 'bloom' : elapsed >= hatchTiming.shake ? 'shake' : 'egg';
        return;
      }
      this.hatched.add(this.hatch.id);
      this.hatch = null;
      this.orderPages();
    }
    while (this.pending.length) {
      const { id, ordinary } = this.pending.shift()!;
      const wasLatest = this.isLatest;
      this.append(id);
      if (ordinary) {
        this.hatched.add(id);
        this.orderPages();
      } else {
        if (wasLatest && !this.isLatest) this.showPage(this.latest);
        this.hatch = { id, started: now, phase: 'egg' };
        return;
      }
    }
  }

  nextWake(now: number): number | null {
    const deadlines = this.enteringUntil === null ? [] : [this.enteringUntil];
    if (this.hatch) {
      const times = this.reduced ? [1400, 1850] : Object.values(hatchTiming);
      deadlines.push(...times.map(value => this.hatch!.started + value));
    }
    const next = deadlines.filter(value => value > now);
    return next.length ? Math.min(...next) : null;
  }

  /** Server-owned expiration continues while the choreography is paused. */
  shiftTime(by: number) {
    if (this.hatch) this.hatch.started += by;
    if (this.enteringUntil !== null) this.enteringUntil += by;
  }
}
