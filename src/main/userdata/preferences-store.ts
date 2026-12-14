import path from 'node:path';
import { DEFAULT_PREFERENCES, mergePreferences, sanitizePreferences, type Preferences } from '../../shared/preferences';
import { readJson, writeAtomic } from './atomic';

/** The preferences file. Reads are tolerant (a damaged file means the defaults); writes are atomic and serialized. */
export class PreferencesStore {
  private current: Preferences = { ...DEFAULT_PREFERENCES };
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();
  readonly file: string;

  constructor(dir: string) {
    this.file = path.join(dir, 'preferences.json');
  }

  async get(): Promise<Preferences> {
    if (!this.loaded) {
      this.current = sanitizePreferences(await readJson(this.file));
      this.loaded = true;
    }
    return { ...this.current };
  }

  /** Validates and stores a partial change; returns the whole record as stored. */
  async update(patch: unknown): Promise<Preferences> {
    const run = this.chain.then(async () => {
      const now = await this.get();
      this.current = mergePreferences(now, patch);
      await writeAtomic(this.file, JSON.stringify(this.current, null, 2));
      return { ...this.current };
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}
