// Memory only. Keys are hashes; no page text, prompts, images or credentials are
// retained here. TTL bounds reuse even when external facts change independently.
export class DecisionCache<T> {
  private completed = new Map<string, { expires: number; value: T }>();
  private pending = new Map<string, Promise<T>>();
  constructor(private ttlMs = 15_000, private limit = 128, private now = () => Date.now()) {}

  async run(key: string, request: () => Promise<T>): Promise<{ value: T; cached: boolean }> {
    const now = this.now();
    for (const [hash, entry] of this.completed) if (entry.expires <= now) this.completed.delete(hash);
    const cached = this.completed.get(key);
    if (cached) return { value: structuredClone(cached.value), cached: true };
    const pending = this.pending.get(key);
    if (pending) return { value: structuredClone(await pending), cached: true };
    const promise = request();
    this.pending.set(key, promise);
    try {
      const value = await promise;
      while (this.completed.size >= this.limit) this.completed.delete(this.completed.keys().next().value!);
      this.completed.set(key, { value: structuredClone(value), expires: this.now() + this.ttlMs });
      return { value, cached: false };
    } finally { this.pending.delete(key); }
  }
}
