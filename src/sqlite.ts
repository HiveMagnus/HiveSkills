import { DatabaseSync as NativeDatabase } from '@photostructure/sqlite';
import { assertPatchedSqliteVersion } from '@hivemagnus/hive-common/sqlite';

/** Run `work` in one write transaction (`BEGIN IMMEDIATE`); a throw rolls everything back. */
export { immediateTransaction } from '@hivemagnus/hive-common/sqlite';

/** Execute the bundled engine check; image and npm feeds omit embedded SQLite. */
export class DatabaseSync extends NativeDatabase {
  constructor(...args: ConstructorParameters<typeof NativeDatabase>) {
    super(...args);
    try {
      const row: unknown = this.prepare('SELECT sqlite_version() AS version').get();
      assertPatchedSqliteVersion(row !== null && typeof row === 'object' && 'version' in row ? row.version : undefined);
    } catch (error) { this.close(); throw error; }
  }
}
