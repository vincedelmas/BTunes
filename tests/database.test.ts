import {test} from "node:test";
import {join} from "node:path";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {LibraryRepository} from "../src/main/repositories/library.ts";

void test("library data and playlists survive reopening the database", () => {
    const root = mkdtempSync(join(tmpdir(), "btunes-persistence-"));
    const file = join(root, "library.sqlite");

    try {
        const first = new LibraryRepository(file);
        const id = first.create("Road trip");
        first.folder("/music");
        first.db.close();
        const reopened = new LibraryRepository(file);
        assert.equal(reopened.snapshot().playlists[0].id, id);
        assert.equal(reopened.snapshot().playlists[0].name, "Road trip");
        assert.deepEqual(reopened.snapshot().folders, ["/music"]);
        reopened.db.close();
    }
    finally {
        rmSync(root, { recursive: true, force: true });
    }
});

void test("database configures in-memory temp store and library/playlist indexes", () => {
    const repo = new LibraryRepository(":memory:");

    try {
        const tempStore = repo.db.prepare("PRAGMA temp_store;").get() as { temp_store: number };
        assert.equal(tempStore.temp_store, 2);

        const indexes = (repo.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[])
            .map((row) => row.name);
        assert.ok(indexes.includes("track_library_order"));
        assert.ok(indexes.includes("playlist_track_id"));
        assert.ok(!indexes.includes("track_album"));

        const snapshotPlan = (repo.db
            .prepare("EXPLAIN QUERY PLAN SELECT id, title FROM tracks ORDER BY artist, album, title")
            .all() as { detail: string }[])
            .map((row) => row.detail)
            .join(" ");
        assert.match(snapshotPlan, /track_library_order/);
        assert.doesNotMatch(snapshotPlan, /TEMP B-TREE/);
    }
    finally {
        repo.db.close();
    }
});
