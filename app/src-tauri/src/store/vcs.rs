//! Delta-chain version control for map snapshots.
//!
//! Each commit records a single Arrow delta file on disk
//! (`arrow/commits/<map_id>/<commit_id>.arrow`) holding the locations created and
//! removed relative to its parent; SQL's `commits` table only tracks the commit
//! graph. A commit's full state is materialized by replaying its ancestor deltas
//! from genesis forward (see [`crate::store::vcs::delta`]).

use crate::store::maps::MapMeta;
use crate::types::{AppError, AppResult, Location};
use rusqlite::{params, Connection};
use tauri::State;

pub(crate) mod delta;

use crate::selections::Selector;
use crate::store::engine::{Intent, StoreManager, StoreState};
use crate::store::{arrow, engine, storage};
use crate::util::{now_iso, sha256_hex};
use mma_algebra::{by_key, Change, Counts, Id, Layer, Op};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::time::Instant;
use tokio::task;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/// Metadata for a single commit.
#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CommitInfo {
    pub id: Id<CommitInfo, String>,
    pub map_id: Id<MapMeta, String>,
    pub parent_id: Option<Id<CommitInfo, String>>,
    pub message: Option<String>,
    #[serde(flatten)]
    pub diff: Counts,
    pub location_count: u32,
    pub created_at: String,
}

/// The new commit's ID and the resulting state update.
#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub id: Id<CommitInfo, String>,
    pub status: engine::Mutation,
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Commit the map's uncommitted changes. Returns the new commit ID. Clears undo/redo.
#[tauri::command]
#[specta::specta]
pub async fn store_commit(
    state: State<'_, StoreState>,
    map_id: Id<MapMeta, String>,
    message: Option<String>,
) -> AppResult<CommitResult> {
    commit(&state, &map_id, message).await
}

// The only commit path: builds the canonical batch ONCE (the bake) and derives the commit
// delta three ways -- dirty overlay: the pre-bake changeset, O(changeset); genesis (no
// parent): a snapshot of the base just written; clean overlay with a parent
// (checkout/revert): diff baked state against the materialized parent.
// async so the heavy bake/VCS work runs on a runtime worker -- a sync command here freezes
// the webview and stalls the queued render behind it.
pub(crate) async fn commit(
    state: &StoreState,
    map_id: &Id<MapMeta, String>,
    message: Option<String>,
) -> AppResult<CommitResult> {
    let _t = Instant::now();
    let files = {
        let mut mgr = state.lock()?;
        mgr.store_for_map(map_id)?;
        mgr.files(map_id)
    };
    let _writing = files.lock().await;
    let conn = storage::open_db()?;

    let parent_id = list_commits(&conn, map_id)?
        .into_iter()
        .next()
        .map(|head| head.id);
    let genesis = parent_id.is_none();

    let (pre_bake, current_fallback, location_count, status) = {
        let mut mgr = state.lock()?;
        let store = mgr.store_for_map(map_id)?;
        let location_count = store.view().len() as u32;

        // Read the changeset before the bake folds it in; a saved overlay still holds it.
        let pre_bake = if !genesis && !store.overlay().is_empty() {
            Some((
                store.overlay().to_delta(store.batch.as_ref()),
                store.overlay().counts(),
            ))
        } else {
            None
        };

        store.bake()?;

        let edits = &mut store.steps[engine::Timeline::Edits];
        edits.edit().clear();
        engine::save_edit_history(&conn, map_id, edits)?;
        edits.mark_saved();

        // Clean overlay + existing parent (checkout/revert commit): capture the current
        // baked state to diff against the parent below.
        let current_fallback = if pre_bake.is_none() && !genesis {
            by_key(
                store
                    .at(&engine::Target::Map { id: None })
                    .rows(&Selector::Everything),
            )
        } else {
            BTreeMap::new()
        };

        let status = store.finish(engine::Finished::Base, &HashMap::new());
        (pre_bake, current_fallback, location_count, status)
    };
    let t_bake = _t.elapsed();

    let now = now_iso();
    let id = CommitInfo::mint(parent_id.as_ref(), &now);

    let path = storage::commit_delta_path(map_id, &id)?;
    let counts = match pre_bake {
        Some((delta, counts)) => {
            arrow::Ipc::Compressed.write(&path, &delta)?;
            counts
        }
        None if genesis => Counts {
            added: snapshot_base(map_id, &id)?,
            ..Counts::default()
        },
        None => {
            // Clean overlay with a parent (revert/no-op commit): diff current vs parent.
            let parent_state =
                delta::materialize_commit(&conn, map_id, parent_id.as_ref().unwrap())?;
            let change = Change::between(&parent_state, &current_fallback);
            let (created, removed) = change.sides();
            arrow::Ipc::Compressed.write(&path, &arrow::delta_to_batch(&created, &removed))?;
            change.counts()
        }
    };

    let t_delta = _t.elapsed();

    let commit = CommitInfo {
        id,
        map_id: map_id.clone(),
        parent_id,
        message,
        diff: counts,
        location_count,
        created_at: now,
    };
    commit.insert(&conn)?;
    storage::set_map_counts(&conn, map_id, location_count as usize, Counts::default())?;

    log::info!(
        "[vcs] commit {} locs={} +{} -{} ~{} in {}ms (bake+base-write={:.0}ms delta-write={:.0}ms sqlite={:.0}ms genesis={})",
        &commit.id.raw()[..7], location_count, counts.added, counts.removed, counts.updated, _t.elapsed().as_millis(),
        t_bake.as_millis(), (t_delta - t_bake).as_millis(), (_t.elapsed() - t_delta).as_millis(), genesis
    );
    Ok(CommitResult {
        id: commit.id,
        status,
    })
}

impl CommitInfo {
    /// An id for a commit made at `at` on top of `parent`, unique to that commit.
    fn mint(parent: Option<&Id<CommitInfo, String>>, at: &str) -> Id<CommitInfo, String> {
        let parent = parent.map_or("", |id| id.raw());
        let nonce = uuid::Uuid::new_v4();
        Id::new(sha256_hex(format!("{parent}\n{at}\n{nonce}").as_bytes()))
    }

    fn insert(&self, conn: &Connection) -> AppResult<()> {
        conn.execute(
            "INSERT INTO commits (id, map_id, parent_id, message, location_count, created_at, added, removed, modified) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![self.id.raw(), self.map_id.raw(), self.parent_id.as_ref().map(Id::raw), self.message, self.location_count, self.created_at, self.diff.added, self.diff.removed, self.diff.updated],
        )?;
        Ok(())
    }
}

/// Write the map's base as `commit`'s whole state, answering how many locations it holds. A
/// delta read takes a snapshot as all-created.
fn snapshot_base(map_id: &Id<MapMeta, String>, commit: &Id<CommitInfo, String>) -> AppResult<u32> {
    let (base, _mapped) = arrow::read_arrow_ipc_mmap(&storage::arrow_path(map_id)?)?;
    arrow::Ipc::Compressed.write(&storage::commit_delta_path(map_id, commit)?, &base)?;
    Ok(base.num_rows() as u32)
}

/// The map's commits, newest first.
fn list_commits(conn: &Connection, map_id: &Id<MapMeta, String>) -> AppResult<Vec<CommitInfo>> {
    Ok(conn
        .prepare(
            "SELECT id, map_id, parent_id, message, added, removed, modified, location_count, created_at FROM commits WHERE map_id = ?1 ORDER BY created_at DESC, rowid DESC",
        )?
        .query_map(params![map_id.raw()], |row| {
            Ok(CommitInfo {
                id: Id::new(row.get(0)?),
                map_id: Id::new(row.get(1)?),
                parent_id: row.get::<_, Option<String>>(2)?.map(Id::new),
                message: row.get(3)?,
                diff: Counts {
                    added: row.get(4)?,
                    removed: row.get(5)?,
                    updated: row.get(6)?,
                },
                location_count: row.get(7)?,
                created_at: row.get(8)?,
            })
        })?
        .collect::<Result<_, _>>()?)
}

/// List all commits for a map, newest first.
#[tauri::command]
#[specta::specta]
pub async fn store_list_commits(map_id: Id<MapMeta, String>) -> AppResult<Vec<CommitInfo>> {
    storage::with_db(move |conn| list_commits(conn, &map_id)).await
}

/// Keep only the map's latest version and drop every older one. Uncommitted changes and undo
/// history stay. Returns the bytes freed.
#[tauri::command]
#[specta::specta]
pub async fn store_collapse_history(
    state: State<'_, StoreState>,
    map_id: Id<MapMeta, String>,
) -> AppResult<i64> {
    collapse(&state, &map_id).await
}

/// Make the map's base its one commit, with the newest commit's message and time, then delete
/// every commit file no commit names.
pub(crate) async fn collapse(state: &StoreState, map_id: &Id<MapMeta, String>) -> AppResult<i64> {
    let files = state.lock()?.files(map_id);
    let _writing = files.lock().await;
    let map_id = map_id.clone();
    storage::with_db(move |conn| {
        let dir = storage::commit_dir(&map_id)?;
        let before = storage::dir_bytes(&dir);
        let mut commits = list_commits(conn, &map_id)?;
        if let [head, _, ..] = commits.as_slice() {
            let id = CommitInfo::mint(None, &now_iso());
            let location_count = snapshot_base(&map_id, &id)?;
            let only = CommitInfo {
                id,
                map_id: map_id.clone(),
                parent_id: None,
                message: head.message.clone(),
                diff: Counts {
                    added: location_count,
                    ..Counts::default()
                },
                location_count,
                created_at: head.created_at.clone(),
            };
            let tx = conn.transaction()?;
            tx.execute(
                "DELETE FROM commits WHERE map_id = ?1",
                params![map_id.raw()],
            )?;
            only.insert(&tx)?;
            tx.commit()?;
            commits = vec![only];
        }
        let named = commits
            .iter()
            .map(|commit| storage::commit_delta_path(&map_id, &commit.id))
            .collect::<AppResult<HashSet<_>>>()?;
        for file in fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = file.path();
            if !named.contains(&path) {
                if let Err(e) = fs::remove_file(&path) {
                    log::warn!("[vcs] {path:?} outlived its commit: {e}");
                }
            }
        }
        let freed = before - storage::dir_bytes(&dir);
        log::info!("[vcs] collapsed {map_id} to one commit, freeing {freed} bytes");
        Ok(freed)
    })
    .await
}

/// About how many bytes [`collapse`] frees: the commit files, less the one it keeps. Past a
/// single commit that is a new snapshot, sized at the root snapshot's bytes per location and
/// never more than the base it re-encodes.
pub(crate) fn collapse_frees(conn: &Connection, map_id: &Id<MapMeta, String>) -> AppResult<i64> {
    let bytes = |commit: &CommitInfo| {
        storage::commit_delta_path(map_id, &commit.id).map(|path| storage::file_bytes(&path))
    };
    let kept = match list_commits(conn, map_id)?.as_slice() {
        [] => 0,
        [only] => bytes(only)?,
        [head, .., root] => (bytes(root)? * i64::from(head.location_count)
            / i64::from(root.location_count.max(1)))
        .min(storage::file_bytes(&storage::arrow_path(map_id)?)),
    };
    Ok((storage::dir_bytes(&storage::commit_dir(map_id)?) - kept).max(0))
}

/// Restore a map to a previous commit. An open map changes through its normal write path;
/// a closed one is rewritten on disk and returns null.
#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
#[specta::specta]
pub async fn store_checkout_commit(
    label: engine::WindowLabel,
    state: State<'_, StoreState>,
    map_id: Id<MapMeta, String>,
    commit_id: Id<CommitInfo, String>,
) -> AppResult<Option<engine::Mutation>> {
    task::block_in_place(|| {
        let conn = storage::open_db()?;
        let target = delta::materialize_commit(&conn, &map_id, &commit_id)?;
        let count = target.len();
        let restored = checkout(&mut *state.lock()?, &label, &map_id, target)?;
        log::info!(
            "[vcs] checkout {} on map {} ({count} locs)",
            &commit_id.raw()[..7.min(commit_id.raw().len())],
            map_id
        );
        Ok(restored)
    })
}

/// Restore `map_id` to the rows of `target`. An open map takes the change between its rows
/// and `target` through its write path, dropping its pending layers and selections; a closed
/// one has its base rewritten and its uncommitted delta dropped. Refused while another window has the map open, or while an open of it is
/// still in flight.
fn checkout(
    mgr: &mut StoreManager,
    label: &engine::WindowLabel,
    map_id: &Id<MapMeta, String>,
    target: BTreeMap<Id<Location>, Location>,
) -> AppResult<Option<engine::Mutation>> {
    let loaded = mgr.stores.contains_key(map_id);
    if mgr.holders.iter().any(|(holder, map)| {
        matches!(holder, engine::Holder::Window(window) if map == map_id && (window != label || !loaded))
    })
    {
        return Err(AppError(
            "close this map in every other window before restoring a version".into(),
        ));
    }
    let Some(store) = mgr.stores.get_mut(map_id) else {
        let locs: Vec<Location> = target.into_values().collect();
        arrow::Ipc::Mapped.write(
            &storage::arrow_path(map_id)?,
            &arrow::locations_to_batch(&locs),
        )?;
        let _ = fs::remove_file(storage::arrow_delta_path(map_id)?);
        return Ok(None);
    };
    let store = store.owned()?;
    let current = by_key(
        store
            .at(&engine::Target::Map { id: None })
            .rows(&Selector::Everything),
    );
    let Change {
        added,
        removed,
        updated,
    } = Change::between(&current, &target);
    let selections = Change::between(&store.selections.table(), &HashMap::new());
    store.pending.clear();
    let mut layer = Layer::default();
    layer.write(
        removed.into_iter().map(|row| Op::Remove(row.id)).chain(
            added
                .into_iter()
                .chain(updated.into_iter().map(|(_, row)| row))
                .map(Op::Set),
        ),
    );
    let entry = engine::Entry {
        selections,
        ..Default::default()
    };
    let entry = store.entry(&layer, entry);
    let restored = store
        .at(&engine::Target::Map { id: None })
        .write(Intent::Entry(Box::new(entry)))
        .settled()?;
    Ok(Some(restored.mutation))
}

pub(crate) fn read_commit_delta(
    map_id: &Id<MapMeta, String>,
    commit_id: &Id<CommitInfo, String>,
) -> AppResult<(Vec<Location>, Vec<Location>)> {
    let path = storage::commit_delta_path(map_id, commit_id)?;
    let batch = arrow::read_arrow_ipc(&path)?;
    Ok(arrow::batch_to_delta(&batch))
}

/// Read a single commit's change: the locations it added, removed and updated.
#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
#[specta::specta]
pub async fn store_get_commit_delta(
    map_id: Id<MapMeta, String>,
    commit_id: Id<CommitInfo, String>,
) -> AppResult<Change<Location>> {
    task::block_in_place(|| {
        let (created, removed) = read_commit_delta(&map_id, &commit_id)?;
        Ok(Change::from_sides(created, removed))
    })
}

#[cfg(test)]
#[path = "vcs.test.rs"]
mod tests;
