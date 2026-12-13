use super::*;
use crate::test_util;
use crate::test_util::{loc_ids, tag_ids, Host, Now, TempDir};
use crate::types::Location;
use futures::executor::block_on;
use mma_algebra::{Id, Patchable};
use std::collections::HashSet;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use std::{mem, thread};
use tauri::async_runtime;

const MAP: Target = Target::Map { id: None };

#[test]
fn map_settings_never_serializes_absent_keys() {
    // JS reads settings with no fallback, so every key must survive an old
    // settings row: missing on disk means the Rust default, present on the wire.
    let settings: MapSettings = serde_json::from_str(r#"{"pointAlongRoad":true}"#).unwrap();
    assert!(!settings.preferences.enrich_metadata);
    let value: serde_json::Value = serde_json::to_value(&settings).unwrap();
    assert_eq!(value["enrichMetadata"], serde_json::Value::Bool(false));
}

#[test]
fn legacy_flat_settings_round_trip_unchanged() {
    let legacy = serde_json::json!({
        "pointAlongRoad": false,
        "preferDirection": "north",
        "preferOfficial": false,
        "preferHigherQuality": true,
        "onlyOfficial": true,
        "cameraTypes": ["gen4"],
        "defaultPanoId": true,
        "exportZoom": true,
        "exportUnpanned": false,
        "exportShape": "local",
        "searchRadius": 75,
        "enrichMetadata": true,
        "enrichFields": ["altitude"],
        "keyBindings": [{"key": "m", "action": {"type": "applyTag", "tagId": 7}}],
        "virtualTags": {"Europe": {"color": "#123456", "order": null}},
        "aliases": {"Europe/France": {"tag": 7, "order": 1.5}},
        "pluginData": {"heatmap": {"project": {"layers": []}}},
        "duplicateScore": "zoom",
        "reviewOrder": "-year",
        "pinResolve": false,
        "pinCapture": "oldest"
    });
    let settings: MapSettings = serde_json::from_value(legacy.clone()).unwrap();
    assert_eq!(serde_json::to_value(&settings).unwrap(), legacy);
}

#[test]
fn map_preferences_leave_out_what_refers_to_the_map() {
    let settings: MapSettings = serde_json::from_value(serde_json::json!({
        "pointAlongRoad": false,
        "keyBindings": [{"key": "m", "action": {"type": "applyTag", "tagId": 7}}],
        "virtualTags": {"Europe": {"color": "#123456"}},
        "aliases": {"Europe/France": {"tag": 7}},
        "pluginData": {"heatmap": {"project": {"layers": []}}}
    }))
    .unwrap();
    let value = serde_json::to_value(&settings.preferences).unwrap();
    assert_eq!(value["pointAlongRoad"], false);
    for key in ["keyBindings", "virtualTags", "aliases", "pluginData"] {
        assert!(value.get(key).is_none(), "{key} leaked into preferences");
    }
}

#[test]
fn map_settings_key_bindings_default_empty() {
    // Old settings JSON (no keyBindings) must deserialize with an empty list.
    let old_json = r#"{"pointAlongRoad":true}"#;
    let settings: MapSettings = serde_json::from_str(old_json).unwrap();
    assert!(settings.key_bindings.is_empty());
    assert!(MapSettings::default().key_bindings.is_empty());
}

#[test]
fn map_extra_decodes_escaped_field_keys() {
    // Defs registered before ingest canonicalized keys spell the field with its raw
    // JSON escape; reading them back must yield the name the location data uses.
    let bs = '\\';
    let json = format!(r#"{{"fields":{{"caf{bs}{bs}u00e9":{{"type":"string"}}}}}}"#);
    let extra = MapExtra::from_json(&json);
    let fields = extra.fields;
    assert!(fields.contains_key("café"), "got {:?}", fields.keys());
}

#[test]
fn map_settings_virtual_tags_default_empty() {
    // Old settings JSON (no virtualTags) must deserialize with an empty map.
    let old_json = r#"{"pointAlongRoad":true}"#;
    let settings: MapSettings = serde_json::from_str(old_json).unwrap();
    assert!(settings.virtual_tags.is_empty());
    assert!(MapSettings::default().virtual_tags.is_empty());

    // Round-trips a configured virtual node.
    let json = r##"{"virtualTags":{"a":{"color":"#ff0000"}}}"##;
    let settings: MapSettings = serde_json::from_str(json).unwrap();
    assert_eq!(settings.virtual_tags["a"].color.as_deref(), Some("#ff0000"));
}

#[test]
fn map_settings_aliases_default_empty() {
    // Old settings JSON (no aliases) must deserialize with an empty map.
    let old_json = r#"{"pointAlongRoad":true}"#;
    let settings: MapSettings = serde_json::from_str(old_json).unwrap();
    assert!(settings.aliases.is_empty());
    assert!(MapSettings::default().aliases.is_empty());

    // Round-trips an alias path -> alias.
    let json = r#"{"aliases":{"d/e/c":{"tag":42}}}"#;
    let settings: MapSettings = serde_json::from_str(json).unwrap();
    assert_eq!(
        settings.aliases["d/e/c"],
        Alias {
            tag: 42,
            order: None
        }
    );
}

#[test]
fn map_settings_duplicate_score_defaults_unset() {
    // Old settings JSON (no duplicateScore) must deserialize as "built-in ranking".
    let old_json = r#"{"pointAlongRoad":true}"#;
    let settings: MapSettings = serde_json::from_str(old_json).unwrap();
    assert!(settings.preferences.duplicate_score.is_none());
    assert!(MapPreferences::default().duplicate_score.is_none());

    let json = r#"{"duplicateScore":"tagCount + 2 * zoom"}"#;
    let settings: MapSettings = serde_json::from_str(json).unwrap();
    assert_eq!(
        settings.preferences.duplicate_score.as_deref(),
        Some("tagCount + 2 * zoom")
    );
}

#[test]
fn map_settings_review_order_defaults_unset() {
    // Old settings JSON (no reviewOrder) must deserialize as "selection order".
    let old_json = r#"{"pointAlongRoad":true}"#;
    let settings: MapSettings = serde_json::from_str(old_json).unwrap();
    assert!(settings.preferences.review_order.is_none());
    assert!(MapPreferences::default().review_order.is_none());

    let json = r#"{"reviewOrder":"-year"}"#;
    let settings: MapSettings = serde_json::from_str(json).unwrap();
    assert_eq!(settings.preferences.review_order.as_deref(), Some("-year"));
}

#[test]
fn map_key_binding_wire_format_round_trip() {
    // Wire shape is the contract with the TS bindings: tagged union, camelCase.
    let json = r#"{"key":"Mod+Shift+x","action":{"type":"applyTag","tagId":5}}"#;
    let binding: MapKeyBinding = serde_json::from_str(json).unwrap();
    assert_eq!(binding.key, "Mod+Shift+x");
    let MapKeyAction::ApplyTag { tag_id } = &binding.action else {
        panic!("expected applyTag");
    };
    assert_eq!(*tag_id, 5);
    assert_eq!(serde_json::to_string(&binding).unwrap(), json);

    let json = r#"{"key":"m","action":{"type":"copyToMap","mapId":"abc"}}"#;
    let binding: MapKeyBinding = serde_json::from_str(json).unwrap();
    let MapKeyAction::CopyToMap { map_id } = &binding.action else {
        panic!("expected copyToMap");
    };
    assert_eq!(map_id.raw(), "abc");
    assert_eq!(serde_json::to_string(&binding).unwrap(), json);
}

#[test]
fn infer_number() {
    assert!(matches!(
        infer_field_type(&serde_json::json!(42)),
        FieldType::Number
    ));
    assert!(matches!(
        infer_field_type(&serde_json::json!(2.75)),
        FieldType::Number
    ));
}

#[test]
fn infer_month() {
    assert!(matches!(
        infer_field_type(&serde_json::json!("2023-05")),
        FieldType::Month
    ));
    assert!(matches!(
        infer_field_type(&serde_json::json!("1999-12")),
        FieldType::Month
    ));
}

#[test]
fn infer_not_month() {
    assert!(matches!(
        infer_field_type(&serde_json::json!("2023-5")),
        FieldType::String
    ));
    assert!(matches!(
        infer_field_type(&serde_json::json!("hello")),
        FieldType::String
    ));
    assert!(matches!(
        infer_field_type(&serde_json::json!("2023-123")),
        FieldType::String
    ));
    assert!(matches!(
        infer_field_type(&serde_json::json!("9999-99")),
        FieldType::String
    ));
    assert!(matches!(
        infer_field_type(&serde_json::json!("2023-00")),
        FieldType::String
    ));
    assert!(matches!(
        infer_field_type(&serde_json::json!("2023-13")),
        FieldType::String
    ));
}

#[test]
fn infer_string_fallback() {
    assert!(matches!(
        infer_field_type(&serde_json::json!("hello")),
        FieldType::String
    ));
    assert!(matches!(
        infer_field_type(&serde_json::json!(true)),
        FieldType::String
    ));
}

#[test]
fn known_enrichment_keys() {
    assert!(known_field_def("altitude").is_some());
    assert!(known_field_def("countryCode").is_some());
    assert!(known_field_def("cameraType").is_some());
    assert!(known_field_def("panoType").is_some());
    assert!(known_field_def("imageDate").is_some());
    assert!(known_field_def("datetime").is_some());
    assert!(known_field_def("timezone").is_some());
    assert!(known_field_def("drivingDirection").is_some());
    assert!(known_field_def("uploaderName").is_some());
    assert!(known_field_def("plumbus").is_none());
}

#[test]
fn known_field_types() {
    assert!(matches!(
        known_field_def("altitude").unwrap().field_type,
        FieldType::Number
    ));
    assert!(matches!(
        known_field_def("imageDate").unwrap().field_type,
        FieldType::Month
    ));
    assert!(matches!(
        known_field_def("datetime").unwrap().field_type,
        FieldType::Date
    ));
    assert!(matches!(
        known_field_def("cameraType").unwrap().field_type,
        FieldType::Enum
    ));
}

fn raw(json: &str) -> RawExtra {
    RawExtra::from_string(json.to_string()).unwrap()
}

#[test]
fn auto_register_no_new_keys() {
    let known: HashSet<String> = ["altitude", "countryCode"]
        .iter()
        .map(ToString::to_string)
        .collect();
    assert!(infer_field_defs(|k| known.contains(k), &[&raw(r#"{"altitude": 100}"#)]).is_none());
}

#[test]
fn auto_register_known_key() {
    let known: HashSet<String> = HashSet::new();
    let result = infer_field_defs(|k| known.contains(k), &[&raw(r#"{"altitude": 500}"#)]).unwrap();
    assert_eq!(result.len(), 1);
    let def = &result["altitude"];
    assert!(matches!(def.field_type, FieldType::Number));
    assert_eq!(def.label.as_deref(), Some("Altitude"));
}

#[test]
fn auto_register_unknown_number() {
    let known: HashSet<String> = HashSet::new();
    let result = infer_field_defs(|k| known.contains(k), &[&raw(r#"{"plumbus": 1}"#)]).unwrap();
    assert_eq!(result.len(), 1);
    let def = &result["plumbus"];
    assert!(matches!(def.field_type, FieldType::Number));
    assert!(def.label.is_none());
}

#[test]
fn auto_register_unknown_string() {
    let known: HashSet<String> = HashSet::new();
    let result = infer_field_defs(|k| known.contains(k), &[&raw(r#"{"region": "EU"}"#)]).unwrap();
    assert!(matches!(result["region"].field_type, FieldType::String));
}

#[test]
fn auto_register_unknown_month() {
    let known: HashSet<String> = HashSet::new();
    let result =
        infer_field_defs(|k| known.contains(k), &[&raw(r#"{"captured": "2024-03"}"#)]).unwrap();
    assert!(matches!(result["captured"].field_type, FieldType::Month));
}

#[test]
fn auto_register_mixed() {
    let known: HashSet<String> = ["altitude"].iter().map(ToString::to_string).collect();
    let extra = raw(r#"{"altitude": 100, "countryCode": "US", "plumbus": 42}"#);
    let result = infer_field_defs(|k| known.contains(k), &[&extra]).unwrap();
    // altitude is already known → skipped
    assert!(!result.contains_key("altitude"));
    // countryCode is new but in known_field_def → gets label
    assert_eq!(result["countryCode"].label.as_deref(), Some("Country code"));
    // plumbus is unknown → inferred as Number, no label
    assert!(matches!(result["plumbus"].field_type, FieldType::Number));
    assert!(result["plumbus"].label.is_none());
}

#[test]
fn auto_register_deduplicates_across_extras() {
    let known: HashSet<String> = HashSet::new();
    let result = infer_field_defs(
        |k| known.contains(k),
        &[&raw(r#"{"foo": 1}"#), &raw(r#"{"foo": 2, "bar": "x"}"#)],
    )
    .unwrap();
    assert_eq!(result.len(), 2);
    assert!(result.contains_key("foo"));
    assert!(result.contains_key("bar"));
}

#[test]
fn for_each_field_skips_nested_and_handles_specials() {
    // Only depth-1 keys are visited; nested object/array keys are jumped over. Value
    // slices capture strings (incl. braces/commas/escaped quotes) and nested structures whole.
    let e = raw(r#"{"a":1,"b":"x,y}z","c":{"nested":true,"tags":[1]},"d":[1,2],"e":"q\"r"}"#);
    let mut fields: Vec<(String, String)> = Vec::new();
    e.for_each_field(|k, v| fields.push((k.to_owned(), v.trim().to_owned())));
    let keys: Vec<&str> = fields.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(
        keys,
        vec!["a", "b", "c", "d", "e"],
        "nested keys must not be visited"
    );
    assert_eq!(fields[0].1, "1");
    assert_eq!(fields[1].1, r#""x,y}z""#);
    assert_eq!(fields[2].1, r#"{"nested":true,"tags":[1]}"#);
    assert_eq!(fields[3].1, "[1,2]");
    assert_eq!(fields[4].1, r#""q\"r""#);
}

#[test]
fn camera_type_has_enum_values() {
    let def = known_field_def("cameraType").unwrap();
    let values = def.values.unwrap();
    let by_value = |v: &str| values.iter().find(|fv| fv.value == v);
    assert!(by_value("gen1").is_some());
    assert!(by_value("tripod").is_some());
    assert!(by_value("trekker").is_some());
    assert_eq!(by_value("gen1").unwrap().label.as_deref(), Some("Gen 1"));
    // every offered value carries its own label
    assert!(values.iter().all(|v| v.label.is_some()));
}

#[test]
fn a_legacy_def_folds_its_labels_map_into_its_values() {
    let extra = MapExtra::from_json(
        r#"{"fields":{"cam":{"type":"enum","label":"Camera","values":["gen1","gen2"],"labels":{"gen1":"Gen 1"}}}}"#,
    );
    let values = extra.fields["cam"].values.clone().unwrap();
    assert_eq!(values.len(), 2);
    assert_eq!(values[0].value, "gen1");
    assert_eq!(values[1].value, "gen2");
    assert!(values[1].label.is_none(), "an unlabelled value stays bare");
    assert_eq!(values[0].label.as_deref(), Some("Gen 1"));
}

#[test]
fn infer_array() {
    assert!(matches!(
        infer_field_type(&serde_json::json!([1, 2, 3])),
        FieldType::Array
    ));
    assert!(matches!(
        infer_field_type(&serde_json::json!([])),
        FieldType::Array
    ));
}

#[test]
fn infer_object_and_null() {
    assert!(matches!(
        infer_field_type(&serde_json::json!({"a": 1})),
        FieldType::String
    ));
    assert!(matches!(
        infer_field_type(&serde_json::Value::Null),
        FieldType::String
    ));
}

#[test]
fn infer_month_wrong_dash_position_is_string() {
    assert!(matches!(
        infer_field_type(&serde_json::json!("2024/06")),
        FieldType::String
    ));
}

#[test]
fn infer_month_wrong_length_is_string() {
    assert!(matches!(
        infer_field_type(&serde_json::json!("202-06")),
        FieldType::String
    ));
    assert!(matches!(
        infer_field_type(&serde_json::json!("20244-06")),
        FieldType::String
    ));
}

#[test]
fn driving_direction_is_circular_360() {
    let def = known_field_def("drivingDirection").unwrap();
    assert!(matches!(def.field_type, FieldType::Number));
    assert!(matches!(
        def.comparison,
        Some(ComparisonType::Circular { period }) if period == 360.0
    ));
}

#[test]
fn coverage_dates_is_array() {
    assert!(matches!(
        known_field_def("coverageDates").unwrap().field_type,
        FieldType::Array
    ));
}

#[test]
fn uploader_name_is_string() {
    assert!(matches!(
        known_field_def("uploaderName").unwrap().field_type,
        FieldType::String
    ));
}

#[test]
fn timezone_is_enum_without_values() {
    let def = known_field_def("timezone").unwrap();
    assert!(matches!(def.field_type, FieldType::Enum));
    assert!(def.values.is_none());
}

#[test]
fn known_field_def_case_mismatch_is_none() {
    assert!(known_field_def("CountryCode").is_none());
    assert!(known_field_def("").is_none());
}

#[test]
fn auto_register_intra_call_dedup_first_value_wins_for_inference() {
    // Two extras introduce the same new key "foo" with values of different
    // inferred type; the first extra processed determines the def.
    let known: HashSet<String> = HashSet::new();
    let result = infer_field_defs(
        |k| known.contains(k),
        &[&raw(r#"{"foo": 5}"#), &raw(r#"{"foo": "2024-01"}"#)],
    )
    .unwrap();
    assert!(matches!(result["foo"].field_type, FieldType::Number));
}

#[test]
fn auto_register_curated_beats_inference_for_string_value() {
    // altitude's curated def is Number even though the sample value here is a string.
    let known: HashSet<String> = HashSet::new();
    let result = infer_field_defs(
        |k| known.contains(k),
        &[&raw(r#"{"altitude": "not a number"}"#)],
    )
    .unwrap();
    assert!(matches!(result["altitude"].field_type, FieldType::Number));
    assert_eq!(result["altitude"].label.as_deref(), Some("Altitude"));
}

// --- scratch map ---

/// A real schema in memory, plus one ordinary map to prove nothing else is touched.
fn setup_real_db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    storage::run_migrations_on(&conn).unwrap();
    conn.execute(
        "INSERT INTO maps (id, name, settings, created_at, updated_at)
         VALUES ('m1', 'Real', '{}', '2020-01-01', '2020-01-01')",
        [],
    )
    .unwrap();
    conn
}

#[test]
fn an_alias_stored_as_a_bare_tag_id_reads_with_no_place() {
    let conn = setup_real_db();
    conn.execute(
        "UPDATE maps SET settings = ?1 WHERE id = 'm1'",
        [r#"{"aliases":{"Fav/a":7,"Fav/b":{"tag":8,"order":1.5}}}"#],
    )
    .unwrap();
    let settings = read_map_meta(&conn, &Id::new("m1".into()))
        .unwrap()
        .settings;
    assert_eq!(
        settings.aliases["Fav/a"],
        Alias {
            tag: 7,
            order: None
        }
    );
    assert_eq!(
        settings.aliases["Fav/b"],
        Alias {
            tag: 8,
            order: Some(1.5)
        }
    );
    assert_eq!(
        serde_json::to_value(&settings.aliases["Fav/a"]).unwrap(),
        serde_json::json!({"tag": 7, "order": null})
    );
}

#[test]
fn scratch_map_is_adopted_not_recreated() {
    let conn = setup_real_db();
    let first = scratch_map_row(&conn).unwrap();
    assert_eq!(first.name, "", "a reserved map has no name of its own");
    conn.execute(
        "UPDATE maps SET name = 'renamed' WHERE id = ?1",
        params![SCRATCH_MAP_ID],
    )
    .unwrap();
    let second = scratch_map_row(&conn).unwrap();
    assert_eq!(first.id.raw(), SCRATCH_MAP_ID);
    // Re-entering the map during a session must keep whatever is in it.
    assert_eq!(second.name, "renamed");
    assert_eq!(second.created_at, first.created_at);
}

#[test]
fn scratch_map_is_hidden_from_the_map_list() {
    let conn = setup_real_db();
    scratch_map_row(&conn).unwrap();
    let listed = list_map_rows(&conn).unwrap();
    // Hiding it here is what also keeps it out of the counts, the copy-to-map
    // targets, and session restore.
    assert_eq!(
        listed
            .iter()
            .map(|m| m.id.raw().as_str())
            .collect::<Vec<_>>(),
        ["m1"]
    );
}

#[test]
fn deleting_the_scratch_map_leaves_other_maps_alone() {
    let conn = setup_real_db();
    scratch_map_row(&conn).unwrap();
    assert!(delete_map_data(&conn, &Id::new(SCRATCH_MAP_ID.into())).unwrap());
    // Nothing to drop on the next startup.
    assert!(!delete_map_data(&conn, &Id::new(SCRATCH_MAP_ID.into())).unwrap());
    assert_eq!(list_map_rows(&conn).unwrap().len(), 1);
}

#[test]
fn default_settings_json_round_trips_to_default() {
    let json = default_settings_json();
    let parsed: MapSettings = serde_json::from_str(&json).unwrap();
    let default = MapSettings::default();

    assert_eq!(
        parsed.preferences.point_along_road,
        default.preferences.point_along_road
    );
    assert_eq!(
        parsed.preferences.prefer_official,
        default.preferences.prefer_official
    );
    assert_eq!(
        parsed.preferences.prefer_higher_quality,
        default.preferences.prefer_higher_quality
    );
    assert_eq!(
        parsed.preferences.only_official,
        default.preferences.only_official
    );
    assert_eq!(
        parsed.preferences.default_pano_id,
        default.preferences.default_pano_id
    );
    assert_eq!(
        parsed.preferences.export_zoom,
        default.preferences.export_zoom
    );
    assert_eq!(
        parsed.preferences.export_unpanned,
        default.preferences.export_unpanned
    );
    assert_eq!(
        parsed.preferences.export_shape,
        default.preferences.export_shape
    );
    assert_eq!(
        parsed.preferences.enrich_metadata,
        default.preferences.enrich_metadata
    );
    assert!(parsed.preferences.prefer_direction.is_none());
    assert!(parsed.preferences.camera_types.is_none());
    assert!(parsed.preferences.search_radius.is_none());
    assert!(parsed.preferences.enrich_fields.is_none());
    assert!(parsed.key_bindings.is_empty());
    assert!(parsed.virtual_tags.is_empty());
    assert!(parsed.aliases.is_empty());
}

#[test]
fn every_map_is_sized_with_its_versions_and_listed_largest_first() {
    let small = storage::tests::map_on_disk("footprint-small");
    let large = storage::tests::map_on_disk("footprint-large");
    fs::write(storage::arrow_path(&small).unwrap(), vec![0u8; 10]).unwrap();
    fs::write(storage::arrow_path(&large).unwrap(), vec![0u8; 100]).unwrap();
    fs::write(storage::arrow_delta_path(&large).unwrap(), vec![0u8; 20]).unwrap();
    let version = storage::commit_delta_path(&large, &Id::new("footprint-v1".into())).unwrap();
    fs::write(version, vec![0u8; 30]).unwrap();
    storage::open_db()
        .unwrap()
        .execute(
            "INSERT INTO commits (id, map_id, location_count, created_at) VALUES ('footprint-v1', ?1, 0, '')",
            [large.raw()],
        )
        .unwrap();

    let listed: Vec<_> = async_runtime::block_on(store_map_footprints())
        .unwrap()
        .into_iter()
        .filter(|f| f.map_id == small || f.map_id == large)
        .map(|f| (f.map_id, f.bytes, f.commits))
        .collect();
    assert_eq!(listed, [(large, 150, 1), (small, 10, 0)]);
}

#[test]
fn a_database_is_sized_with_the_sidecars_its_writes_sit_in() {
    let dir = TempDir::new("mma_test_dbsize");
    let db = dir.join("mma.db");
    fs::write(&db, vec![0u8; 400]).unwrap();
    assert_eq!(sqlite_bytes(&db), 400);

    fs::write(dir.join("mma.db-wal"), vec![0u8; 90]).unwrap();
    fs::write(dir.join("mma.db-shm"), vec![0u8; 10]).unwrap();
    assert_eq!(sqlite_bytes(&db), 500);

    // A database that does not exist yet is not an error, it is nothing on disk.
    assert_eq!(sqlite_bytes(&dir.join("absent.db")), 0);
}

#[test]
fn the_scratch_map_starts_from_the_saved_defaults_and_existing_maps_keep_theirs() {
    let conn = setup_real_db();
    conn.execute(
        "INSERT INTO map_defaults (id, preferences) VALUES (1, ?1)",
        [r#"{"pointAlongRoad":false}"#],
    )
    .unwrap();

    let scratch = scratch_map_row(&conn).unwrap();
    let existing = conn
        .query_row("SELECT * FROM maps WHERE id = 'm1'", [], MapMeta::read)
        .unwrap();

    assert!(!scratch.settings.preferences.point_along_road);
    assert!(existing.settings.preferences.point_along_road);
}

#[test]
fn a_created_map_starts_from_the_saved_defaults() {
    storage::tests::map_on_disk("created-from-defaults");
    let defaults = serde_json::from_str(r#"{"pointAlongRoad":false}"#).unwrap();
    async_runtime::block_on(map_defaults::store_set_map_defaults(Some(defaults))).unwrap();
    let created = async_runtime::block_on(store_create_map("New".into(), Some("Folder".into())));
    async_runtime::block_on(map_defaults::store_set_map_defaults(None)).unwrap();

    let created = created.unwrap();
    assert_eq!(created.name, "New");
    assert_eq!(created.folder.as_deref(), Some("Folder"));
    assert!(!created.settings.preferences.point_along_road);
}

#[test]
fn a_duplicate_is_an_independent_copy_without_the_originals_history() {
    let conn = setup_real_db();
    let settings = r##"{"pointAlongRoad":false,"aliases":{"A/B":1},"pluginData":{"vali":{"project":{"tag":"T"}}}}"##;
    conn.execute(
        "UPDATE maps SET description = 'about', folder = 'Europe', settings = ?1, extra = ?2,
             labels = '[\"wip\"]', pending_added = 4 WHERE id = 'm1'",
        params![
            settings,
            r#"{"fields":{"altitude":{"type":"number","label":"Altitude","values":null,"comparison":null}}}"#,
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO value_records (map_id, field, records) VALUES ('m1', 'tags', ?1)",
        [r##"{"1":{"name":"A","color":"#ff0000"}}"##],
    )
    .unwrap();
    conn.execute_batch(
        "INSERT INTO commits (id, map_id, location_count, created_at) VALUES ('c1', 'm1', 2, 'now');
         INSERT INTO edit_entries (map_id, seq, stack, max_id, entry) VALUES ('m1', 0, 0, 0, x'90');
         INSERT INTO remote_mapping (provider, map_id, local_id, remote_id, hash) VALUES ('mm', 'm1', 1, 9, 'h');
         INSERT INTO sync_log (map_id, provider, started_at, entry) VALUES ('m1', 'mm', 0, '{}');
         INSERT INTO review_sessions (id, map_id, source_key, ordering, cursor_id, created_at, updated_at)
             VALUES ('r1', 'm1', 'k', '[]', 1, 'now', 'now');
         INSERT INTO seen (pano_id, lat, lng, heading, pitch, zoom, entered_at, map_id)
             VALUES ('p', 0, 0, 0, 0, 0, 0, 'm1');",
    )
    .unwrap();
    let locations: Vec<Location> = (1..=2)
        .map(|id| Location {
            id: Id::new(id),
            lat: f64::from(id),
            tags: tag_ids([1]),
            ..Location::default()
        })
        .collect();
    let dir = TempDir::new("mma_test_duplicate");
    let path = dir.join("copy.arrow");

    let copy = duplicate_map_row(
        &conn,
        &Id::new("m1".into()),
        None,
        &Id::new("copy".into()),
        "Real (copy)",
        &arrow::locations_to_batch(&locations),
        &path,
    )
    .unwrap();

    let source = conn
        .query_row("SELECT * FROM maps WHERE id = 'm1'", [], MapMeta::read)
        .unwrap();
    assert_eq!(copy.name, "Real (copy)");
    assert_eq!(copy.description, "about");
    assert_eq!(copy.folder.as_deref(), Some("Europe"));
    assert_eq!(copy.labels, vec!["wip"]);
    assert_eq!(
        serde_json::to_value(&copy.settings).unwrap(),
        serde_json::to_value(&source.settings).unwrap()
    );
    assert_eq!(
        serde_json::to_value(&copy.extra).unwrap(),
        serde_json::to_value(&source.extra).unwrap()
    );
    assert_eq!(
        engine::load_value_records(&conn, &copy.id).unwrap()["tags"].len(),
        1
    );
    assert_eq!(copy.location_count, 2);
    assert_eq!(
        copy.pending.added, 0,
        "the copy's locations are its baseline"
    );
    let written = arrow::batch_to_locations(&arrow::read_arrow_ipc(&path).unwrap());
    assert_eq!(
        written.iter().map(|l| l.id).collect::<Vec<_>>(),
        loc_ids([1, 2])
    );
    assert_eq!(written[0].tags, tag_ids([1]));

    for table in [
        "commits",
        "edit_entries",
        "remote_mapping",
        "sync_log",
        "review_sessions",
        "seen",
    ] {
        let n: i64 = conn
            .query_row(
                &format!("SELECT COUNT(*) FROM {table} WHERE map_id = 'copy'"),
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 0, "{table} came along");
    }

    let mut copy_row = read_map_meta(&conn, &Id::new("copy".into())).unwrap();
    copy_row.name = "Renamed".into();
    copy_row.settings = MapSettings::default();
    storage::update_row::<MapMeta>(&conn, "maps", "copy", &copy_row).unwrap();
    let source = conn
        .query_row("SELECT * FROM maps WHERE id = 'm1'", [], MapMeta::read)
        .unwrap();
    assert_eq!(source.name, "Real");
    assert!(!source.settings.preferences.point_along_road);
}

#[test]
fn duplicating_a_missing_map_writes_nothing() {
    let conn = setup_real_db();
    let dir = TempDir::new("mma_test_duplicate_missing");
    let path = dir.join("copy.arrow");
    let empty = RecordBatch::new_empty(arrow::schema());
    assert!(duplicate_map_row(
        &conn,
        &Id::new("nope".into()),
        None,
        &Id::new("copy".into()),
        "x",
        &empty,
        &path
    )
    .is_err());
    assert!(!path.exists());
    let maps: i64 = conn
        .query_row("SELECT COUNT(*) FROM maps", [], |r| r.get(0))
        .unwrap();
    assert_eq!(maps, 1);
}

/// A manager with map `m1` open, its store seeded from the row as opening does.
fn open_m1(conn: &Connection) -> StoreManager {
    let mut store = engine::Store::new();
    let mut meta = read_map_meta(conn, &Id::new("m1".into())).unwrap();
    store.records = engine::load_value_records(conn, &meta.id)
        .unwrap()
        .into_iter()
        .map(|(field, records)| (field, engine::Tracked::new(records)))
        .collect();
    store.field_defs = engine::Tracked::new(mem::take(&mut meta.extra.fields));
    store.meta = engine::Tracked::new(meta);
    let mut mgr = StoreManager::new();
    mgr.stores.insert(Id::new("m1".into()), store);
    mgr
}

fn name_on_disk(conn: &Connection) -> String {
    conn.query_row("SELECT name FROM maps WHERE id = 'm1'", [], |r| r.get(0))
        .unwrap()
}

#[test]
fn an_open_maps_meta_lands_on_disk_only_through_the_save_path() {
    let conn = setup_real_db();
    let mut mgr = open_m1(&conn);
    let patch = Patch::<MapMeta> {
        id: Id::new("m1".into()),
        name: Some("Renamed".into()),
        ..Default::default()
    };
    update_map_meta(&mut mgr, &conn, patch).unwrap().now();

    assert_eq!(mgr.stores[&Id::new("m1".into())].map().name, "Renamed");
    assert_eq!(name_on_disk(&conn), "Real");
    let store = mgr.store_for_map(&Id::new("m1".into())).unwrap();
    assert_eq!(store.meta.name, "Renamed");
    let unsaved = store.unsaved().unwrap().expect("the row is owed to disk");

    let dir = TempDir::new("mma_test_meta_save_path");
    unsaved
        .write(&conn, &Id::new("m1".into()), &dir.join("m1_delta.arrow"))
        .unwrap();
    store.saved(&unsaved);
    assert_eq!(name_on_disk(&conn), "Renamed");
    assert!(store.unsaved().unwrap().is_none());
}

#[test]
fn an_open_maps_records_and_field_definitions_save_with_it() {
    let conn = setup_real_db();
    let mut mgr = open_m1(&conn);
    let store = mgr.store_for_map(&Id::new("m1".into())).unwrap();
    let rec = engine::ValueRecord {
        id: Id::new(1),
        name: Some("A".into()),
        ..Default::default()
    };
    store
        .records
        .entry("tags".into())
        .or_default()
        .edit()
        .insert(Id::new(1), rec);
    store
        .field_defs
        .edit()
        .insert("altitude".into(), known_field_def("altitude").unwrap());

    let unsaved = store.unsaved().unwrap().unwrap();
    let dir = TempDir::new("mma_test_meta_tags_save");
    unsaved
        .write(&conn, &Id::new("m1".into()), &dir.join("m1_delta.arrow"))
        .unwrap();
    store.saved(&unsaved);

    let row = read_map_meta(&conn, &Id::new("m1".into())).unwrap();
    assert_eq!(
        engine::load_value_records(&conn, &row.id).unwrap()["tags"].len(),
        1
    );
    assert!(row.extra.fields.contains_key("altitude"));
    assert!(store.unsaved().unwrap().is_none());
}

#[test]
fn a_closed_maps_meta_is_written_directly() {
    let conn = setup_real_db();
    let mut mgr = StoreManager::new();
    let patch = Patch::<MapMeta> {
        id: Id::new("m1".into()),
        name: Some("Renamed".into()),
        ..Default::default()
    };
    update_map_meta(&mut mgr, &conn, patch).unwrap().now();
    assert_eq!(name_on_disk(&conn), "Renamed");
}

#[test]
fn a_settings_patch_changes_only_the_keys_it_names_on_open_and_closed_maps() {
    let conn = setup_real_db();
    let set = |patch: serde_json::Value| Patch::<MapMeta> {
        id: Id::new("m1".into()),
        settings: serde_json::from_value(patch).unwrap(),
        ..Default::default()
    };
    for mut mgr in [StoreManager::new(), open_m1(&conn)] {
        update_map_meta(
            &mut mgr,
            &conn,
            set(serde_json::json!({ "searchRadius": 50 })),
        )
        .unwrap()
        .now();
        update_map_meta(
            &mut mgr,
            &conn,
            set(serde_json::json!({ "exportZoom": true })),
        )
        .unwrap()
        .now();
        let settings = match mgr.store_for_map(&Id::new("m1".into())) {
            Ok(store) => store.meta.settings.clone(),
            Err(_) => {
                read_map_meta(&conn, &Id::new("m1".into()))
                    .unwrap()
                    .settings
            }
        };
        assert_eq!(settings.preferences.search_radius, Some(50));
        assert!(settings.preferences.export_zoom);
    }
}

#[test]
fn an_open_maps_field_definitions_ship_when_patched() {
    let conn = setup_real_db();
    let mut mgr = open_m1(&conn);
    let fields = HashMap::from([("altitude".to_string(), known_field_def("altitude").unwrap())]);
    let patch = Patch::<MapMeta> {
        id: Id::new("m1".into()),
        extra: Some(MapExtra {
            fields: fields.clone(),
        }),
        ..Default::default()
    };
    let before = mgr.store_for_map(&Id::new("m1".into())).unwrap().version;
    update_map_meta(&mut mgr, &conn, patch).unwrap().now();
    let store = mgr.store_for_map(&Id::new("m1".into())).unwrap();
    assert_eq!(*store.field_defs, fields);
    assert!(store.version > before, "the change landed and shipped");
}

#[test]
fn an_open_maps_details_patch_lands_as_one_change() {
    let conn = setup_real_db();
    let mut mgr = open_m1(&conn);
    let id = Id::new("m1".into());
    let before = mgr.store_for_map(&id).unwrap().version;
    let patch = Patch::<MapMeta> {
        id: id.clone(),
        name: Some("Renamed".into()),
        folder: mma_algebra::Field::Set("Filed".into()),
        ..Default::default()
    };
    let mutation = update_map_meta(&mut mgr, &conn, patch)
        .unwrap()
        .now()
        .unwrap();
    let store = mgr.store_for_map(&id).unwrap();
    assert_eq!(store.meta.name, "Renamed");
    assert_eq!(store.meta.folder.as_deref(), Some("Filed"));
    assert_eq!((mutation.version, store.version), (before + 1, before + 1));
}

#[test]
fn a_duplicate_of_an_open_map_carries_its_unsaved_row_and_records() {
    let conn = setup_real_db();
    let mut mgr = open_m1(&conn);
    let patch = Patch::<MapMeta> {
        id: Id::new("m1".into()),
        description: Some("unsaved".into()),
        ..Default::default()
    };
    update_map_meta(&mut mgr, &conn, patch).unwrap().now();
    let store = mgr.store_for_map(&Id::new("m1".into())).unwrap();
    store
        .records
        .entry("tags".into())
        .or_default()
        .edit()
        .insert(
            Id::new(4),
            engine::ValueRecord {
                id: Id::new(4),
                name: Some("held".into()),
                ..Default::default()
            },
        );
    let dir = TempDir::new("mma_test_duplicate_live");
    let live = Some((store.map(), store.held_value_records()));
    let empty = RecordBatch::new_empty(arrow::schema());
    let copy = duplicate_map_row(
        &conn,
        &Id::new("m1".into()),
        live,
        &Id::new("copy".into()),
        "Copy",
        &empty,
        &dir.join("c.arrow"),
    )
    .unwrap();
    assert_eq!(copy.name, "Copy");
    assert_eq!(copy.description, "unsaved");
    assert_eq!(
        engine::load_value_records(&conn, &copy.id).unwrap()["tags"][&Id::new(4)]
            .name
            .as_deref(),
        Some("held")
    );
}

#[test]
fn a_whole_row_as_a_patch_writes_every_column_back() {
    let conn = setup_real_db();
    let mut row = read_map_meta(&conn, &Id::new("m1".into())).unwrap();
    row.name = "Other".into();
    row.folder = Some("F".into());
    row.labels = vec!["x".into()];
    row.settings.plugin_data = HashMap::from([(
        "plugin".into(),
        HashMap::from([
            ("null".into(), Json(serde_json::Value::Null)),
            ("count".into(), Json(serde_json::json!(2))),
        ]),
    )]);
    storage::update_row::<MapMeta>(&conn, "maps", "m1", &row).unwrap();
    let back = read_map_meta(&conn, &Id::new("m1".into())).unwrap();
    assert!(back == row);
}

#[test]
fn a_stored_field_def_without_interned_reads_as_not_interned() {
    let stored = r#"{"type":"enum","label":"Camera","values":null,"comparison":null}"#;
    let def: FieldDef = serde_json::from_str(stored).unwrap();
    assert!(!def.interned);
    assert_eq!(def.builtin, None);
    assert_eq!(
        serde_json::to_string(&def).unwrap(),
        r#"{"type":"enum","label":"Camera","values":null,"comparison":null,"interned":false}"#
    );

    let interned = FieldDef {
        interned: true,
        ..def
    };
    let json = serde_json::to_string(&interned).unwrap();
    assert_eq!(
        json,
        r#"{"type":"enum","label":"Camera","values":null,"comparison":null,"interned":true}"#
    );
    assert_eq!(serde_json::from_str::<FieldDef>(&json).unwrap(), interned);
}

#[test]
fn a_builtins_physical_address_never_serializes_with_its_definition() {
    let tags = crate::selections::FieldRegistry::builtins()
        .get("tags")
        .unwrap();
    assert!(tags.builtin.is_some());
    assert_eq!(
        serde_json::to_value(tags).unwrap(),
        serde_json::json!({
            "type": "array",
            "label": "Tags",
            "values": null,
            "comparison": null,
            "interned": true,
        })
    );
}

#[test]
fn a_map_level_interned_field_stores_reloads_and_undoes_its_records() {
    let conn = setup_real_db();
    let m1 = Id::<MapMeta, String>::new("m1".into());
    let mut mgr = open_m1(&conn);
    let patch = Patch::<MapMeta> {
        id: m1.clone(),
        extra: Some(MapExtra {
            fields: HashMap::from([(
                "plates".to_string(),
                FieldDef {
                    field_type: FieldType::Array,
                    label: None,
                    values: None,
                    comparison: None,
                    interned: true,
                    builtin: None,
                },
            )]),
        }),
        ..Default::default()
    };
    update_map_meta(&mut mgr, &conn, patch).unwrap().now();
    let store = mgr.store_for_map(&m1).unwrap();
    let plate = store
        .at(&MAP)
        .field("plates")
        .unwrap()
        .write(vec![mma_algebra::Op::Add(engine::ValueRecord {
            name: Some("AB-123".into()),
            ..Default::default()
        })])
        .now()
        .keys[0];
    let dir = TempDir::new("mma_test_interned_map_field");
    let save = |store: &mut engine::Store| {
        let unsaved = store.unsaved().unwrap().unwrap();
        unsaved
            .write(&conn, &m1, &dir.join("m1_delta.arrow"))
            .unwrap();
        store.saved(&unsaved);
    };
    save(store);

    let reopened = open_m1(&conn);
    let held = &reopened.stores[&m1];
    assert!(held.field_defs["plates"].interned);
    assert_eq!(
        held.value_record("plates", plate)
            .and_then(|r| r.name.as_deref()),
        Some("AB-123")
    );

    store
        .step(engine::Stack::Undo, engine::Timeline::Edits, |_| {
            Err("the step is resident".into())
        })
        .now()
        .unwrap();
    assert!(store.value_record("plates", plate).is_none());
    save(store);
    assert!(engine::load_value_records(&conn, &m1).unwrap()["plates"].is_empty());
}

#[test]
fn plugin_settings_patch_changes_only_named_keys_and_keeps_null_values() {
    let mut old = MapSettings::default();
    old.plugin_data.insert(
        "first".into(),
        HashMap::from([
            ("keep".into(), Json(serde_json::json!(1))),
            ("remove".into(), Json(serde_json::json!(2))),
        ]),
    );
    old.plugin_data.insert(
        "other".into(),
        HashMap::from([("keep".into(), Json(serde_json::json!(true)))]),
    );

    let mut new = old.clone();
    new.plugin_data
        .get_mut("first")
        .unwrap()
        .insert("nullable".into(), Json(serde_json::Value::Null));
    new.plugin_data.get_mut("first").unwrap().remove("remove");
    new.plugin_data
        .get_mut("other")
        .unwrap()
        .insert("keep".into(), Json(serde_json::json!(false)));

    let wire = serde_json::json!({ "pluginData": {
        "first": { "put": {
            "nullable": { "set": null },
            "remove": { "remove": null }
        } },
        "other": { "put": { "keep": { "set": false } } }
    } });
    let decoded: <MapSettings as Patchable>::Patch = serde_json::from_value(wire).unwrap();
    assert_eq!(old.patched(&decoded), new);
    assert_eq!(old.patched(&MapSettings::between(&old, &new)), new);
}

#[test]
fn an_open_maps_view_uses_its_current_locations_and_owned_records() {
    let conn = setup_real_db();
    let mut mgr = open_m1(&conn);
    let store = mgr.store_for_map(&Id::new("m1".into())).unwrap();
    store
        .at(&Target::Map { id: None })
        .write(vec![mma_algebra::Op::Set(test_util::loc(1, 1.0, 1.0))])
        .now()
        .mutation;
    let current = store.map();
    assert_eq!(current.location_count, 1);
    assert_eq!(current.pending.added, 1);
    assert_eq!(current.updated_at, store.meta.updated_at);
    let before = read_map_meta(&conn, &current.id).unwrap();
    assert_eq!(before.location_count, 0);
    assert_eq!(before.pending.added, 0);
    let dir = TempDir::new("mma_current_map_view");
    store
        .unsaved()
        .unwrap()
        .unwrap()
        .write(&conn, &current.id, &dir.join("delta.arrow"))
        .unwrap();
    let saved = read_map_meta(&conn, &current.id).unwrap();
    assert_eq!(saved.updated_at, current.updated_at);
    assert_eq!(saved.location_count, current.location_count);
    assert_eq!(saved.pending, current.pending);
}

#[test]
fn derived_optional_struct_fields_compose_their_generated_patches() {
    #[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize, mma_fields::Patch)]
    struct OptionalSettings {
        #[patch(merge)]
        settings: Option<MapSettings>,
    }
    let mut settings = MapSettings::default();
    settings.preferences.export_zoom = true;
    let before = OptionalSettings {
        settings: Some(settings),
    };
    let patch: Patch<OptionalSettings> = serde_json::from_value(serde_json::json!({
        "settings": { "searchRadius": 25 }
    }))
    .unwrap();
    let after = before.patched(&patch);
    let result = after.settings.as_ref().unwrap();
    assert!(result.preferences.export_zoom);
    assert_eq!(result.preferences.search_radius, Some(25));
    assert_eq!(
        before.patched(&OptionalSettings::between(&before, &after)),
        after
    );
    assert_eq!(
        after.patched(&OptionalSettings::between(&after, &before)),
        before
    );
    let absent = OptionalSettings::default();
    assert_eq!(
        absent
            .patched(&patch)
            .settings
            .unwrap()
            .preferences
            .search_radius,
        Some(25)
    );
    assert!(before
        .patched(&OptionalSettings::between(&before, &absent))
        .settings
        .is_none());
}

#[test]
fn an_open_map_saves_the_updated_time_it_holds_and_only_a_change_moves_it() {
    let conn = setup_real_db();
    let mut mgr = open_m1(&conn);
    let id = Id::new("m1".into());
    update_map_meta(
        &mut mgr,
        &conn,
        Patch::<MapMeta> {
            id: id.clone(),
            name: Some("Renamed".into()),
            ..Default::default()
        },
    )
    .unwrap()
    .now();
    let store = mgr.store_for_map(&id).unwrap();
    let edited = store.map();
    assert_ne!(edited.updated_at, "2020-01-01");
    store.meta.edit().last_opened_at = Some("2030-01-01".into());
    let current = store.map();
    assert_eq!(current.updated_at, edited.updated_at);
    let dir = TempDir::new("mma_saved_updated_at");
    let unsaved = store.unsaved().unwrap().unwrap();
    thread::sleep(Duration::from_millis(5));
    unsaved.write(&conn, &id, &dir.join("delta.arrow")).unwrap();
    let saved = read_map_meta(&conn, &id).unwrap();
    assert_eq!(saved.name, "Renamed");
    assert_eq!(saved.updated_at, current.updated_at);
}

#[test]
fn patching_a_closed_map_stamps_its_updated_time() {
    let conn = setup_real_db();
    update_map_meta(
        &mut StoreManager::new(),
        &conn,
        Patch::<MapMeta> {
            id: Id::new("m1".into()),
            name: Some("Renamed".into()),
            ..Default::default()
        },
    )
    .unwrap()
    .now();
    let saved = read_map_meta(&conn, &Id::new("m1".into())).unwrap();
    assert_eq!(saved.name, "Renamed");
    assert_ne!(saved.updated_at, "2020-01-01");
}

#[test]
fn duplicating_and_deleting_a_map_are_spawned_off_the_main_thread() {
    fn duplicate(
        state: tauri::State<'_, StoreState>,
        id: Id<MapMeta, String>,
        name: String,
    ) -> impl Future<Output = AppResult<MapMeta>> + '_ {
        store_duplicate_map(state, id, name)
    }
    fn delete(
        state: tauri::State<'_, StoreState>,
        id: Id<MapMeta, String>,
    ) -> impl Future<Output = AppResult<()>> + '_ {
        store_delete_map(state, id)
    }
    let _ = (duplicate, delete);
}

#[test]
fn no_interned_field_may_take_a_key_the_map_file_keeps_for_itself() {
    let conn = setup_real_db();
    for mut mgr in [StoreManager::new(), open_m1(&conn)] {
        let mut fields = HashMap::new();
        fields.insert(
            "settings".to_string(),
            FieldDef {
                field_type: FieldType::Array,
                label: None,
                values: None,
                comparison: None,
                interned: true,
                builtin: None,
            },
        );
        let patch = Patch::<MapMeta> {
            id: Id::new("m1".into()),
            extra: Some(MapExtra { fields }),
            ..Default::default()
        };
        assert!(update_map_meta(&mut mgr, &conn, patch).is_err());
    }
}

fn hosted() -> (Arc<Host>, StoreManager, Id<MapMeta, String>) {
    let (host, replica) = Host::pair("shared", &[]);
    let id = replica.meta.id.clone();
    let mut mgr = StoreManager::new();
    mgr.stores.insert(id.clone(), replica);
    (host, mgr, id)
}

#[test]
fn a_replica_refiles_its_map_itself_and_sends_its_host_only_the_rest() {
    let (host, mut mgr, id) = hosted();
    let patch = Patch::<MapMeta> {
        id: id.clone(),
        name: Some("Renamed".into()),
        folder: mma_algebra::Field::Set("Mine".into()),
        ..Default::default()
    };

    let renamed = update_map_meta(&mut mgr, &Connection::open_in_memory().unwrap(), patch).unwrap();
    let replica = mgr.store_for_map(&id).unwrap();
    assert_eq!(replica.meta.folder.as_deref(), Some("Mine"));
    host.answer(replica);
    let renamed = block_on(renamed).unwrap().unwrap();

    assert_eq!(renamed.version, replica.version);
    let held = host.store.lock().unwrap();
    assert_eq!(
        (held.meta.name.as_str(), held.meta.folder.as_deref()),
        ("Renamed", None)
    );
    assert_eq!(
        (replica.meta.name.as_str(), replica.meta.folder.as_deref()),
        ("Renamed", Some("Mine"))
    );
}

#[test]
fn a_replica_refiling_its_map_sends_its_host_nothing() {
    let (host, mut mgr, id) = hosted();
    let host_version = host.store.lock().unwrap().version;
    let patch = Patch::<MapMeta> {
        id: id.clone(),
        folder: mma_algebra::Field::Set("Mine".into()),
        ..Default::default()
    };

    let refiled = update_map_meta(&mut mgr, &Connection::open_in_memory().unwrap(), patch)
        .unwrap()
        .now()
        .unwrap();

    let replica = mgr.store_for_map(&id).unwrap();
    assert_eq!(refiled.version, replica.version);
    assert_eq!(replica.meta.folder.as_deref(), Some("Mine"));
    assert_eq!(host.store.lock().unwrap().version, host_version);
}

#[test]
fn a_replica_keeps_what_plugins_hold_on_this_device_and_sends_its_host_nothing() {
    let (host, mut mgr, id) = hosted();
    let host_version = host.store.lock().unwrap().version;
    let held = (*mgr.store_for_map(&id).unwrap().meta).clone();
    let mut kept = held.clone();
    kept.local_plugin_data.insert(
        "collab".into(),
        [("origin".into(), Json(serde_json::json!("here")))].into(),
    );

    update_map_meta(
        &mut mgr,
        &Connection::open_in_memory().unwrap(),
        MapMeta::between(&held, &kept),
    )
    .unwrap()
    .now();

    let replica = mgr.store_for_map(&id).unwrap();
    assert_eq!(replica.meta.local_plugin_data, kept.local_plugin_data);
    let host = host.store.lock().unwrap();
    assert_eq!(host.version, host_version);
    assert!(host.meta.local_plugin_data.is_empty());
}

#[test]
fn moving_a_folder_rebases_subfolders_and_spares_prefix_siblings() {
    let conn = setup_real_db();
    for (id, folder) in [
        ("m1", "Europe"),
        ("m2", "Europe/DACH"),
        ("m3", "Europe/DACH/Germany"),
        ("m4", "European"),
    ] {
        conn.execute(
            "INSERT OR REPLACE INTO maps (id, name, folder, settings, created_at, updated_at)
             VALUES (?1, ?1, ?2, '{}', 'now', 'now')",
            params![id, folder],
        )
        .unwrap();
    }

    move_folder_in_db(&conn, "Europe", Some("EU")).unwrap();
    let folders = |conn: &Connection| -> Vec<(String, Option<String>)> {
        let mut stmt = conn
            .prepare("SELECT id, folder FROM maps ORDER BY id")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    };
    assert_eq!(
        folders(&conn),
        vec![
            ("m1".into(), Some("EU".into())),
            ("m2".into(), Some("EU/DACH".into())),
            ("m3".into(), Some("EU/DACH/Germany".into())),
            ("m4".into(), Some("European".into())),
        ]
    );

    move_folder_in_db(&conn, "EU/DACH", None).unwrap();
    assert_eq!(
        folders(&conn),
        vec![
            ("m1".into(), Some("EU".into())),
            ("m2".into(), None),
            ("m3".into(), None),
            ("m4".into(), Some("European".into())),
        ]
    );
}

#[test]
fn a_value_is_shaped_by_the_type_of_the_field_it_lands_in() {
    use serde_json::json;
    let coerce = |kind: FieldType, value: serde_json::Value| kind.coerce(value);
    assert_eq!(coerce(FieldType::Number, json!(true)), Some(json!(1)));
    assert_eq!(coerce(FieldType::Number, json!("12")), Some(json!(12)));
    assert_eq!(coerce(FieldType::Number, json!("high")), None);
    assert_eq!(coerce(FieldType::Boolean, json!(1)), Some(json!(true)));
    assert_eq!(coerce(FieldType::Boolean, json!("0")), Some(json!(false)));
    assert_eq!(coerce(FieldType::Boolean, json!(2)), None);
    assert_eq!(
        coerce(FieldType::String, json!("high")),
        Some(json!("high"))
    );
    assert_eq!(coerce(FieldType::Enum, json!(5)), Some(json!("5")));
    assert_eq!(coerce(FieldType::String, json!(true)), None);
    assert_eq!(coerce(FieldType::Array, json!("a")), None);
}
