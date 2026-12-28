import { TestDatabase, SyntheticFault, expectD1Failure } from "./store-fixture.ts";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SettingsStore } from "../../src/stores/settings-store.ts";

const NOW = "2026-10-18T12:00:00.000Z";

const LATER = "2026-10-18T12:05:00.000Z";

const TestSettingsStoreLayer = Layer.unwrap(
  Effect.map(TestDatabase, ({ counted }) => SettingsStore.layer(counted)),
).pipe(Layer.provideMerge(TestDatabase.layer));

layer(TestSettingsStoreLayer, { buildPerTest: true })("SettingsStore", suite => {
  suite.effect("preserves updated_by semantics, prefix listing, and claim predicates", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* SettingsStore;

      assert.strictEqual(yield* store.read("missing"), null);
      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('k1', 'v0', ?, 'admin')").run(NOW);
      yield* store.writeMaintenance("k1", "v1", LATER);
      assert.strictEqual(yield* store.read("k1"), "v1");
      assert.strictEqual(database.prepare("SELECT updated_by FROM settings WHERE key = 'k1'").get()?.["updated_by"], "admin");

      yield* store.upsertMaintenance("k1", "v2", LATER);
      assert.strictEqual(database.prepare("SELECT updated_by FROM settings WHERE key = 'k1'").get()?.["updated_by"], "maintenance");

      yield* store.upsertStandbyStatus("discord_standby_status", "{\"ok\":true}", LATER);
      assert.strictEqual(database.prepare("SELECT updated_by FROM settings WHERE key = 'discord_standby_status'").get()?.["updated_by"], "discord-standby");

      yield* store.writeMaintenance("pref:a", "1", NOW);
      yield* store.writeMaintenance("pref:b", "2", NOW);
      yield* store.writeMaintenance("other:c", "3", NOW);
      const listed = yield* store.listByPrefix("pref:");

      assert.deepStrictEqual(listed, [{ key: "pref:a", value: "1" }, { key: "pref:b", value: "2" }]);

      assert.strictEqual(yield* store.claimRun("run1", JSON.stringify({ run: NOW, until: LATER }), NOW), true);
      assert.strictEqual(yield* store.claimRun("run1", JSON.stringify({ run: NOW, until: LATER }), NOW), false);
      assert.strictEqual(yield* store.claimRun("run1", JSON.stringify({ run: LATER, until: "2026-10-18T12:10:00.000Z" }), LATER), true);

      assert.strictEqual(yield* store.claimTrackedRun("run2", NOW, LATER), "fresh");
      assert.strictEqual(yield* store.claimTrackedRun("run2", NOW, LATER), "busy");
      assert.strictEqual(yield* store.claimTrackedRun("run2", LATER, "2026-10-18T12:10:00.000Z"), "fresh");

      database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('run3', ?, ?, 'maintenance')").run(JSON.stringify({ run: NOW, until: LATER }), NOW);
      assert.strictEqual(yield* store.claimTrackedRun("run3", LATER, "2026-10-18T12:10:00.000Z"), "legacy");

      assert.strictEqual(yield* store.claimWelcomeCreation("wb", JSON.stringify({ message_id: null, creation: { nonce: "n", started_at: NOW } }), NOW), true);
      assert.strictEqual(yield* store.claimWelcomeCreation("wb", JSON.stringify({ message_id: null, creation: { nonce: "n", started_at: LATER } }), LATER), false);
    }));
});

it.effect("maps synchronous prepare failures in SettingsStore to D1Failed", () =>
  Effect.gen(function* () {
    const cause = new SyntheticFault({ stage: "prepare" });
    const failing = { prepare() { throw cause; } };

    const exit = yield* Effect.exit(
      Effect.flatMap(SettingsStore, store => store.read("k1")).pipe(
        Effect.provide(SettingsStore.layer(failing)),
      ),
    );

    assert.strictEqual(expectD1Failure(exit, "settings.read").cause, cause);
  }));