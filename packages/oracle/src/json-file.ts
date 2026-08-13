import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * A JSON file that a reader never catches half-written and two writers never catch each other.
 *
 * The write goes to a temporary file and is renamed into place, so a crash mid-write leaves the
 * previous file intact instead of a truncated one. That half was always here. The missing half was
 * the queue: the temporary name is derived from the destination, so two writes that overlapped
 * used the same one, and whichever renamed second found its own file already moved away and failed
 * with `ENOENT`. It is not a rare case — the oracle writes this file while issuing a permit, and
 * two players joining the same pool in the same second is the normal shape of a pool filling up.
 * The second of them got HTTP 500 instead of a permit.
 *
 * Serialising fixes the quieter half too. The snapshot is taken when the write runs rather than
 * when it was asked for, so the file ends up holding the newest state instead of whichever writer
 * happened to rename last — with a shared temporary name the loser of that race silently rolled
 * the file back to a state that had one fewer record in it.
 */
export class JsonFile<T> {
    /** The tail of the queue: one write at a time, in the order they were asked for. */
    private writing: Promise<void> = Promise.resolve();

    constructor(private readonly path: string) {}

    write(snapshot: () => T | Promise<T>): Promise<void> {
        // Both arms are the same call: a write that failed must not stop the next one, because
        // the state it was persisting is still in memory and still unsaved.
        const queued = this.writing.then(
            () => this.replace(snapshot),
            () => this.replace(snapshot),
        );
        this.writing = queued.catch(() => {});
        return queued;
    }

    private async replace(snapshot: () => T | Promise<T>): Promise<void> {
        const contents = await snapshot();
        await mkdir(dirname(this.path), { recursive: true });
        const temporary = `${this.path}.tmp`;
        await writeFile(temporary, `${JSON.stringify(contents, null, 2)}\n`, 'utf8');
        await rename(temporary, this.path);
    }
}
