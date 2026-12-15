import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { canonicalPage } from './index-store.ts';

const page = z.string().max(512).refine(value =>
  canonicalPage(value) === value && value !== '/' && !/^\/(account|404|search|_static)\//.test(value));
const article = { page, title: z.string().trim().min(1).max(300) };

export const libraryAction = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('read'), ...article,
    progress: z.number().int().min(0).max(100),
    position: z.number().min(0).max(1),
    offset: z.number().int().min(-840).max(720),
  }),
  z.strictObject({ action: z.literal('save'), ...article }),
  z.strictObject({ action: z.literal('unsave'), page }),
  z.strictObject({ action: z.literal('remove'), page }),
  z.strictObject({ action: z.literal('clear') }),
]);

export class ReadingLibrary {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    const dir = join(dataDir, 'library');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, 'reading.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS articles (
        owner INTEGER NOT NULL, page TEXT NOT NULL, title TEXT NOT NULL,
        readAt TEXT, progress INTEGER NOT NULL DEFAULT 0, position REAL NOT NULL DEFAULT 0,
        days TEXT NOT NULL DEFAULT '[]', savedAt TEXT,
        PRIMARY KEY (owner, page)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS prune_article AFTER UPDATE ON articles
      WHEN NEW.readAt IS NULL AND NEW.savedAt IS NULL
      BEGIN
        DELETE FROM articles WHERE owner = NEW.owner AND page = NEW.page;
      END;
    `);
  }

  list(owner: number) {
    const rows = this.db.prepare(`SELECT page, title, readAt, progress, position, days, savedAt
      FROM articles WHERE owner = ? ORDER BY coalesce(readAt, savedAt) DESC, page`).all(owner);
    return rows.map(row => ({
      page: row.page as string, title: row.title as string,
      readAt: row.readAt as string | null, progress: row.progress as number,
      position: row.position as number, days: JSON.parse(row.days as string) as string[],
      savedAt: row.savedAt as string | null,
    }));
  }

  saved(owner: number) {
    return this.db.prepare('SELECT page FROM articles WHERE owner = ? AND savedAt IS NOT NULL')
      .all(owner).map(row => row.page as string);
  }

  apply(owner: number, input: z.infer<typeof libraryAction>) {
    const now = new Date();
    switch (input.action) {
      case 'read': {
        const day = new Date(now.getTime() - input.offset * 60_000).toISOString().slice(0, 10);
        this.db.prepare(`INSERT INTO articles (owner, page, title, readAt, progress, position, days)
          VALUES (?, ?, ?, ?, ?, ?, json_array(?))
          ON CONFLICT(owner, page) DO UPDATE SET
            title = excluded.title, readAt = excluded.readAt, position = excluded.position,
            progress = max(articles.progress, excluded.progress),
            days = CASE WHEN json_extract(articles.days, '$[#-1]') = ? THEN articles.days
              ELSE (SELECT json_group_array(value ORDER BY value) FROM (
                SELECT value FROM json_each(articles.days)
                UNION SELECT ? AS value ORDER BY value DESC LIMIT 730
              )) END`).run(owner, input.page, input.title, now.toISOString(), input.progress, input.position, day, day, day);
        break;
      }
      case 'save':
        this.db.prepare(`INSERT INTO articles (owner, page, title, savedAt) VALUES (?, ?, ?, ?)
          ON CONFLICT(owner, page) DO UPDATE SET
            title = excluded.title, savedAt = coalesce(articles.savedAt, excluded.savedAt)`)
          .run(owner, input.page, input.title, now.toISOString());
        break;
      case 'unsave':
        this.db.prepare('UPDATE articles SET savedAt = NULL WHERE owner = ? AND page = ?').run(owner, input.page);
        break;
      case 'remove':
      case 'clear':
        this.db.prepare(`UPDATE articles SET readAt = NULL, progress = 0, position = 0, days = '[]'
          WHERE owner = ? AND (? IS NULL OR page = ?)`)
          .run(owner, input.action === 'clear' ? null : input.page, input.action === 'clear' ? null : input.page);
        break;
    }
  }

  close() {
    this.db.close();
  }
}
