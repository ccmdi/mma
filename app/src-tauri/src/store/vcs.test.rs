use super::*;
use crate::selections::tree::{SelectionInput, SelectionOp};
use crate::store::engine::{Holder, Stack, Store, Target, Timeline, WindowLabel};
use crate::test_util::{ipc_compression, loc, Host, Now};
use mma_algebra::{by_key, Edit, Id};
use std::future::Future;
use std::ops::RangeInclusive;
use std::path::PathBuf;
use std::slice;
use tauri::async_runtime;
use tokio::runtime::{Builder, Runtime};

const MAP: Target = Target::Map { id: None };

fn staged(name: &str) -> (Id<MapMeta, String>, PathBuf, PathBuf) {
    let map = storage::tests::map_on_disk(name);
    let base = storage::arrow_path(&map).unwrap();
    let delta = storage::arrow_delta_path(&map).unwrap();
    arrow::Ipc::Mapped
        .write(&base, &arrow::locations_to_batch(&[loc(1, 1.0, 1.0)]))
        .unwrap();
    fs::write(&delta, b"uncommitted").unwrap();
    (map, base, delta)
}

fn open_in(window: &str, map: &Id<MapMeta, String>, store: Store) -> StoreManager {
    let mut mgr = StoreManager::new();
    mgr.stores.insert(map.clone(), store);
    mgr.holders
        .insert(Holder::Window(WindowLabel(window.into())), map.clone());
    mgr
}

fn restore(mgr: &mut StoreManager, locs: Vec<Location>) -> engine::Mutation {
    checkout(
        mgr,
        &WindowLabel("w".into()),
        &Id::new("m".into()),
        by_key(locs),
    )
    .unwrap()
    .expect("an open map restores through its store")
}

#[test]
fn checkout_refuses_a_map_another_window_has_open() {
    let (map, base, delta) = staged("checkout-open-elsewhere");
    let before = fs::read(&base).unwrap();
    let mut mgr = open_in("web-b", &map, Store::new());

    let restored = by_key([loc(1, 1.0, 1.0), loc(2, 2.0, 2.0)]);
    assert!(checkout(&mut mgr, &WindowLabel("w".into()), &map, restored).is_err());
    assert_eq!(fs::read(&base).unwrap(), before);
    assert!(delta.exists());
}

#[test]
fn checkout_refuses_a_map_another_window_is_opening() {
    let (map, base, delta) = staged("checkout-opening-elsewhere");
    let before = fs::read(&base).unwrap();
    let mut mgr = StoreManager::new();
    mgr.holders
        .insert(Holder::Window(WindowLabel("web-b".into())), map.clone());

    let restored = by_key([loc(1, 1.0, 1.0), loc(2, 2.0, 2.0)]);
    assert!(checkout(&mut mgr, &WindowLabel("w".into()), &map, restored).is_err());
    assert_eq!(fs::read(&base).unwrap(), before);
    assert!(delta.exists());
}

#[test]
fn checkout_refuses_a_map_this_window_is_still_opening() {
    let (map, base, delta) = staged("checkout-opening-here");
    let before = fs::read(&base).unwrap();
    let mut mgr = StoreManager::new();
    mgr.holders
        .insert(Holder::Window(WindowLabel("w".into())), map.clone());

    let restored = by_key([loc(1, 1.0, 1.0), loc(2, 2.0, 2.0)]);
    assert!(checkout(&mut mgr, &WindowLabel("w".into()), &map, restored).is_err());
    assert_eq!(fs::read(&base).unwrap(), before);
    assert!(delta.exists());
}

#[test]
fn checkout_refuses_a_replica() {
    let (_host, replica) = Host::pair("m", &[loc(0, 1.0, 1.0)]);
    let map = replica.meta.id.clone();
    let mut mgr = open_in("w", &map, replica);
    let version = mgr.stores[&map].version;

    let restored = by_key([loc(1, 2.0, 2.0), loc(2, 3.0, 3.0)]);
    assert!(checkout(&mut mgr, &WindowLabel("w".into()), &map, restored).is_err());
    let replica = mgr.stores.get_mut(&map).unwrap();
    assert_eq!(replica.version, version);
    let rows = replica
        .at(&engine::Target::Map { id: None })
        .rows(&Selector::Everything);
    assert_eq!(
        rows.iter().map(|row| (row.id, row.lat)).collect::<Vec<_>>(),
        [(Id::new(1), 1.0)]
    );
}

#[test]
fn checkout_of_a_closed_map_rewrites_the_base_and_drops_the_delta() {
    let (map, base, delta) = staged("checkout-closed");
    let mut mgr = open_in("w", &Id::new("other".into()), Store::new());

    let restored = by_key([loc(1, 1.0, 1.0), loc(2, 2.0, 2.0)]);
    assert!(checkout(&mut mgr, &WindowLabel("w".into()), &map, restored)
        .unwrap()
        .is_none());
    let batch = arrow::read_arrow_ipc(&base).unwrap();
    let ids: Vec<u32> = arrow::batch_to_locations(&batch)
        .iter()
        .map(|l| l.id)
        .map(Id::get)
        .collect();
    assert_eq!(ids, [1, 2]);
    assert!(!delta.exists());
}

#[test]
fn restoring_an_open_map_uses_history_and_clears_pending_and_selected_rows() {
    let mut store = Store::new();
    store
        .at(&Target::Map { id: None })
        .write(vec![mma_algebra::Op::Set(loc(1, 1.0, 1.0))])
        .now()
        .mutation;
    store
        .at(&MAP)
        .write(SelectionOp::Add {
            selections: vec![SelectionInput {
                selector: Selector::Everything,
                color: None,
            }],
        })
        .now();
    store
        .at(&engine::Target::Pending {
            name: "viewer".into(),
        })
        .write(vec![mma_algebra::Op::Set(loc(1, 3.0, 3.0))])
        .now();
    let mut mgr = open_in("w", &Id::new("m".into()), store);
    let result = restore(&mut mgr, vec![loc(7, 7.0, 7.0)]);
    let store = mgr.store_for_map(&Id::new("m".into())).unwrap();
    assert_eq!(result.version, store.version);
    assert!(store.get_loc_by_id(Id::new(1)).is_none());
    assert_eq!(store.get_loc_by_id(Id::new(7)).unwrap().lat, 7.0);
    assert!(store.selections.ids.is_empty());
    assert!(store.pending.is_empty());
    assert_eq!(store.next_id.take().unwrap(), Id::new(8));
    store
        .step(engine::Stack::Undo, engine::Timeline::Edits, |_| {
            panic!("in-memory edit")
        })
        .now()
        .unwrap();
    assert!(store.get_loc_by_id(Id::new(7)).is_none());
    assert_eq!(store.get_loc_by_id(Id::new(1)).unwrap().lat, 1.0);
    assert!(store.selections.ids.contains(Id::new(1)));
}

#[test]
fn restoring_after_a_delete_and_an_add_never_hands_out_a_restored_id() {
    let add = |mgr: &mut StoreManager, lat: f64| {
        mgr.store_for_map(&Id::new("m".into()))
            .unwrap()
            .at(&Target::Map { id: None })
            .write(vec![mma_algebra::Op::Add(loc(0, lat, lat))])
            .now()
            .mutation
            .keys[0]
    };
    let mut mgr = open_in("w", &Id::new("m".into()), Store::new());
    let first = add(&mut mgr, 1.0);
    mgr.store_for_map(&Id::new("m".into()))
        .unwrap()
        .at(&Target::Map { id: None })
        .write(vec![mma_algebra::Op::Remove(first)])
        .now()
        .mutation;
    let second = add(&mut mgr, 2.0);
    restore(&mut mgr, vec![loc(first.get(), 1.0, 1.0), loc(9, 9.0, 9.0)]);
    let third = add(&mut mgr, 3.0);
    assert!(first < second && third > Id::new(9));
    let store = mgr.store_for_map(&Id::new("m".into())).unwrap();
    assert_eq!(store.get_loc_by_id(first).unwrap().lat, 1.0);
}

#[test]
fn restoring_a_version_announces_the_pending_counts_it_leaves() {
    let mut store = Store::new();
    store.batch = Some(arrow::locations_to_batch(&[loc(1, 1.0, 1.0)]));
    let feed = engine::tests::FeedCapture::attach(&mut store);
    let mut mgr = open_in("w", &Id::new("m".into()), store);
    restore(&mut mgr, vec![loc(1, 1.0, 1.0), loc(9, 9.0, 9.0)]);
    assert_eq!(
        engine::tests::shipped::<Counts>(&feed.last(), &["pending"]),
        Some(Counts {
            added: 1,
            removed: 0,
            updated: 0,
        })
    );
}

#[test]
fn restoring_and_reading_a_version_are_spawned_off_the_main_thread() {
    fn checkout(
        state: State<'_, StoreState>,
        map_id: Id<MapMeta, String>,
        commit_id: Id<CommitInfo, String>,
    ) -> impl Future<Output = AppResult<Option<engine::Mutation>>> + '_ {
        store_checkout_commit(WindowLabel("w".into()), state, map_id, commit_id)
    }
    let _ = checkout;

    let map = storage::tests::map_on_disk("spawned-delta");
    let commit = Id::<CommitInfo, String>::new("c1".into());
    let rows = [loc(1, 1.0, 1.0), loc(2, 2.0, 2.0)];
    arrow::Ipc::Compressed
        .write(
            &storage::commit_delta_path(&map, &commit).unwrap(),
            &arrow::locations_to_batch(&rows),
        )
        .unwrap();

    let spawned = async_runtime::block_on(async_runtime::spawn(store_get_commit_delta(
        map.clone(),
        commit.clone(),
    )))
    .unwrap()
    .unwrap();
    let (created, removed) = read_commit_delta(&map, &commit).unwrap();
    assert_eq!(created.len(), 2);
    assert_eq!(
        serde_json::to_value(spawned).unwrap(),
        serde_json::to_value(Change::<Location>::from_sides(created, removed)).unwrap()
    );
}

fn open_map(name: &str) -> (Id<MapMeta, String>, &'static StoreState) {
    let map = storage::tests::map_on_disk(name);
    let mut mgr = StoreManager::new();
    mgr.stores
        .insert(map.clone(), engine::load_store(&map).unwrap());
    mgr.holders
        .insert(Holder::Window(WindowLabel("w".into())), map.clone());
    (map, Box::leak(Box::new(StoreState::new(mgr))))
}

fn edit(state: &StoreState, map: &Id<MapMeta, String>, ops: Vec<Edit<Location>>) {
    state
        .lock()
        .unwrap()
        .store_for_map(map)
        .unwrap()
        .at(&MAP)
        .write(ops)
        .now();
}

fn rows(store: &mut Store) -> BTreeMap<Id<Location>, Location> {
    by_key(store.at(&MAP).rows(&Selector::Everything))
}

#[test]
fn collapsing_history_leaves_the_committed_and_working_state_as_they_were() {
    let runtime = Builder::new_current_thread().build().unwrap();
    let (map, state) = open_map("collapse-history");
    edit(
        state,
        &map,
        vec![
            Op::Set(loc(1, 1.0, 1.0)),
            Op::Set(loc(2, 2.0, 2.0)),
            Op::Set(loc(3, 3.0, 3.0)),
        ],
    );
    runtime
        .block_on(commit(state, &map, Some("first".into())))
        .unwrap();
    edit(
        state,
        &map,
        vec![Op::Remove(Id::new(1)), Op::Set(loc(4, 4.0, 4.0))],
    );
    runtime.block_on(commit(state, &map, None)).unwrap();
    edit(state, &map, vec![Op::Set(loc(2, 9.0, 9.0))]);
    runtime
        .block_on(commit(state, &map, Some("latest".into())))
        .unwrap();
    edit(state, &map, vec![Op::Remove(Id::new(3))]);
    edit(
        state,
        &map,
        vec![Op::Set(loc(5, 5.0, 5.0)), Op::Set(loc(4, 8.0, 8.0))],
    );
    runtime.block_on(engine::save(state, &map)).unwrap();
    let orphan = storage::commit_dir(&map).unwrap().join("orphan.arrow");
    fs::write(&orphan, b"left by a commit that never landed").unwrap();

    let conn = storage::open_db().unwrap();
    let before = list_commits(&conn, &map).unwrap();
    assert_eq!(before.len(), 3);
    let committed = delta::materialize_commit(&conn, &map, &before[0].id).unwrap();
    let working = rows(state.lock().unwrap().store_for_map(&map).unwrap());
    let base = fs::read(storage::arrow_path(&map).unwrap()).unwrap();
    let uncommitted = fs::read(storage::arrow_delta_path(&map).unwrap()).unwrap();
    let undo =
        state.lock().unwrap().store_for_map(&map).unwrap().steps[Timeline::Edits].len(Stack::Undo);
    assert_eq!(undo, 2);

    let freed = runtime.block_on(collapse(state, &map)).unwrap();

    let after = list_commits(&conn, &map).unwrap();
    let [only] = after.as_slice() else {
        panic!("{} commits after a collapse", after.len());
    };
    assert_eq!(
        (only.parent_id.as_ref(), only.message.as_deref()),
        (None, Some("latest"))
    );
    assert_eq!(
        (only.created_at.as_str(), only.location_count),
        (before[0].created_at.as_str(), 3)
    );
    assert_eq!(
        delta::materialize_commit(&conn, &map, &only.id).unwrap(),
        committed
    );
    assert_eq!(
        rows(state.lock().unwrap().store_for_map(&map).unwrap()),
        working
    );
    assert_eq!(fs::read(storage::arrow_path(&map).unwrap()).unwrap(), base);
    assert_eq!(
        fs::read(storage::arrow_delta_path(&map).unwrap()).unwrap(),
        uncommitted
    );
    for dropped in &before {
        assert!(!storage::commit_delta_path(&map, &dropped.id)
            .unwrap()
            .exists());
    }
    assert!(!orphan.exists());
    assert_eq!(
        fs::read_dir(storage::commit_dir(&map).unwrap())
            .unwrap()
            .count(),
        1
    );
    assert!(freed > 0);
    assert_eq!(
        state.lock().unwrap().store_for_map(&map).unwrap().steps[Timeline::Edits].len(Stack::Undo),
        undo
    );

    runtime
        .block_on(engine::release(
            state,
            &Holder::Window(WindowLabel("w".into())),
        ))
        .unwrap();
    let mut reopened = engine::load_store(&map).unwrap();
    assert_eq!(rows(&mut reopened), working);
    reopened
        .step(Stack::Undo, Timeline::Edits, |seq| {
            engine::load_edit(&conn, &map, seq)
        })
        .now()
        .unwrap();
    assert_eq!(reopened.get_loc_by_id(Id::new(4)).unwrap().lat, 4.0);
    assert!(reopened.get_loc_by_id(Id::new(5)).is_none());

    assert_eq!(runtime.block_on(collapse(state, &map)).unwrap(), 0);
    assert_eq!(
        list_commits(&conn, &map)
            .unwrap()
            .into_iter()
            .map(|c| c.id)
            .collect::<Vec<_>>(),
        slice::from_ref(&only.id)
    );
}

#[test]
fn collapsing_a_map_with_no_history_changes_nothing() {
    let runtime = Builder::new_current_thread().build().unwrap();
    let (map, state) = open_map("collapse-no-history");
    edit(state, &map, vec![Op::Set(loc(1, 1.0, 1.0))]);

    assert_eq!(runtime.block_on(collapse(state, &map)).unwrap(), 0);
    assert!(list_commits(&storage::open_db().unwrap(), &map)
        .unwrap()
        .is_empty());
    assert!(!storage::commit_dir(&map).unwrap().exists());
}

fn commit_files(map: &Id<MapMeta, String>) -> Vec<PathBuf> {
    fs::read_dir(storage::commit_dir(map).unwrap())
        .unwrap()
        .map(|file| file.unwrap().path())
        .collect()
}

fn undo_entries(conn: &Connection, map: &Id<MapMeta, String>) -> Vec<(i64, Vec<u8>)> {
    conn.prepare("SELECT seq, entry FROM edit_entries WHERE map_id = ?1")
        .unwrap()
        .query_map([map.raw()], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

/// A closed map with two commits, two uncommitted edits saved, and their undo steps, each
/// big enough to be compressed.
fn history(runtime: &Runtime, name: &str) -> Id<MapMeta, String> {
    let (map, state) = open_map(name);
    let set = |lat: f64, ids: RangeInclusive<u32>| {
        ids.map(|id| Op::Set(loc(id, lat, f64::from(id)))).collect()
    };
    edit(state, &map, set(1.0, 1..=2000));
    runtime.block_on(commit(state, &map, None)).unwrap();
    edit(state, &map, set(2.0, 1..=2000));
    runtime.block_on(commit(state, &map, None)).unwrap();
    edit(state, &map, set(3.0, 1..=2000));
    edit(state, &map, set(4.0, 2001..=4000));
    runtime
        .block_on(engine::release(
            state,
            &Holder::Window(WindowLabel("w".into())),
        ))
        .unwrap();
    map
}

#[test]
fn the_base_is_written_plain_and_everything_read_whole_is_compressed() {
    let runtime = Builder::new_current_thread().build().unwrap();
    let map = history(&runtime, "compressed-history");
    let conn = storage::open_db().unwrap();
    let state: &'static StoreState = Box::leak(Box::new(StoreState::new(StoreManager::new())));
    runtime.block_on(collapse(state, &map)).unwrap();

    let base = fs::read(storage::arrow_path(&map).unwrap()).unwrap();
    assert_eq!(ipc_compression(&base), None);
    let compressed = Some(arrow_ipc::CompressionType::ZSTD);
    let delta = fs::read(storage::arrow_delta_path(&map).unwrap()).unwrap();
    assert_eq!(ipc_compression(&delta), compressed);
    let [only] = commit_files(&map).try_into().unwrap();
    assert_eq!(ipc_compression(&fs::read(only).unwrap()), compressed);
    let steps = undo_entries(&conn, &map);
    assert_eq!(steps.len(), 2);
    for (_, entry) in steps {
        assert_eq!(ipc_compression(&entry), compressed);
    }
}

#[test]
fn history_written_plain_before_compression_reads_as_it_did() {
    let runtime = Builder::new_current_thread().build().unwrap();
    let map = history(&runtime, "plain-history");
    let conn = storage::open_db().unwrap();
    let head = list_commits(&conn, &map).unwrap()[0].id.clone();
    let committed = delta::materialize_commit(&conn, &map, &head).unwrap();
    let working = rows(&mut engine::load_store(&map).unwrap());
    let steps: Vec<_> = undo_entries(&conn, &map)
        .into_iter()
        .map(|(seq, _)| (seq, engine::load_edit(&conn, &map, seq as u64).unwrap()))
        .collect();

    let uncommitted = storage::arrow_delta_path(&map).unwrap();
    for file in commit_files(&map).into_iter().chain([uncommitted]) {
        arrow::Ipc::Mapped
            .write(&file, &arrow::read_arrow_ipc(&file).unwrap())
            .unwrap();
        assert_eq!(ipc_compression(&fs::read(&file).unwrap()), None);
    }
    for (seq, entry) in undo_entries(&conn, &map) {
        let plain = arrow::Ipc::Mapped
            .bytes(&arrow::read_arrow_ipc_bytes(&entry).unwrap())
            .unwrap();
        conn.execute(
            "UPDATE edit_entries SET entry = ?1 WHERE map_id = ?2 AND seq = ?3",
            rusqlite::params![plain, map.raw(), seq],
        )
        .unwrap();
    }

    assert_eq!(
        delta::materialize_commit(&conn, &map, &head).unwrap(),
        committed
    );
    assert_eq!(rows(&mut engine::load_store(&map).unwrap()), working);
    for (seq, entry) in steps {
        assert_eq!(engine::load_edit(&conn, &map, seq as u64).unwrap(), entry);
    }
}

/// A location as scattered as real ones: its own coordinates, heading and pano id.
fn scattered(id: u32, round: u32) -> Location {
    let hash = u64::from(id * 7919 + round).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    Location {
        heading: (hash % 360) as f64,
        pano_id: Some(format!("{hash:x}").into()),
        ..loc(
            id,
            (hash % 18_000) as f64 / 100.0 - 90.0,
            ((hash >> 20) % 36_000) as f64 / 100.0 - 180.0,
        )
    }
}

/// A closed map whose history grows it from 2000 locations to 4000 and then edits half.
fn grown_history(runtime: &Runtime, name: &str) -> Id<MapMeta, String> {
    let (map, state) = open_map(name);
    let set = |round: u32, ids: RangeInclusive<u32>| {
        ids.map(|id| Op::Set(scattered(id, round))).collect()
    };
    edit(state, &map, set(1, 1..=2000));
    runtime.block_on(commit(state, &map, None)).unwrap();
    edit(state, &map, set(2, 2001..=4000));
    runtime.block_on(commit(state, &map, None)).unwrap();
    edit(state, &map, set(3, 1001..=3000));
    runtime.block_on(commit(state, &map, None)).unwrap();
    runtime
        .block_on(engine::release(
            state,
            &Holder::Window(WindowLabel("w".into())),
        ))
        .unwrap();
    map
}

fn expected_then_freed(runtime: &Runtime, map: &Id<MapMeta, String>) -> (i64, i64) {
    let expected = collapse_frees(&storage::open_db().unwrap(), map).unwrap();
    let state: &'static StoreState = Box::leak(Box::new(StoreState::new(StoreManager::new())));
    (expected, runtime.block_on(collapse(state, map)).unwrap())
}

#[test]
fn a_collapse_frees_about_what_was_expected() {
    let runtime = Builder::new_current_thread().build().unwrap();
    let map = grown_history(&runtime, "collapse-expected");
    let (expected, freed) = expected_then_freed(&runtime, &map);
    assert!(
        (freed * 4 / 5..=freed * 6 / 5).contains(&expected),
        "expected {expected}, freed {freed}"
    );
    assert_eq!(expected_then_freed(&runtime, &map), (0, 0));
}

#[test]
fn history_written_plain_before_compression_is_expected_to_free_no_more_than_it_does() {
    let runtime = Builder::new_current_thread().build().unwrap();
    let map = grown_history(&runtime, "collapse-expected-plain");
    for file in commit_files(&map) {
        arrow::Ipc::Mapped
            .write(&file, &arrow::read_arrow_ipc(&file).unwrap())
            .unwrap();
    }
    let (expected, freed) = expected_then_freed(&runtime, &map);
    assert!(
        (1..=freed).contains(&expected),
        "expected {expected}, freed {freed}"
    );
}
