export class ObservableState<TSnapshot> {
  private readonly listeners = new Set<() => void>();
  protected snapshot: TSnapshot;

  constructor(initialSnapshot: TSnapshot) {
    this.snapshot = initialSnapshot;
  }

  getSnapshot(): TSnapshot {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  protected setSnapshot(next: TSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }
}
