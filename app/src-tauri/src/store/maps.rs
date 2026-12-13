//! Map metadata CRUD and extra-field registration.
//!
//! Each map's metadata (name, settings, extra field definitions) lives in
//! SQLite. This module provides the IPC commands for listing, creating, updating,
//! and deleting maps, plus the auto-registration logic that discovers new
//! `Location.extra` fields and persists their type definitions.

use crate::selections;
use crate::selections::{Address, Builtin, BuiltinFieldKind};
use crate::store::engine::{Reached, StoreManager, StoreState, Target};
use crate::store::storage::Stamped;
use crate::store::{arrow, engine, map_defaults, storage, vcs};
use crate::sv::schema::PanoType;
use crate::types;
use crate::types::shape::MapShape;
use crate::types::{wire_str_enum, AppError, AppResult, LocationFlags, RawExtra};
use crate::util::now_iso;
use arrow_array::RecordBatch;
use mma_algebra::{Counts, Id, Json, Patch};
use rusqlite::{params, Connection};
use serde::{de::Error as _, ser::Error as _};
use specta::datatype::DataType;
use std::cmp::Reverse;
use std::collections::HashMap;
use std::fs;
use std::mem;
use std::path::Path;
use tauri_specta::Reply;
use tokio::task;

// ---------------------------------------------------------------------------
// Typed sub-structs for MapMeta
// ---------------------------------------------------------------------------

/// Action performed by a per-map key binding on the open location.
/// New action kinds (e.g. copy-to-map) are added as variants here.
#[derive(Clone, mma_fields::Json, specta::Type, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum MapKeyAction {
    #[serde(rename_all = "camelCase")]
    ApplyTag { tag_id: u32 },
    #[serde(rename_all = "camelCase")]
    CopyToMap { map_id: Id<MapMeta, String> },
}

/// One user-defined per-map key binding. `key` is a combo string in the same
/// canonical format as global hotkey bindings (e.g. "m", "Mod+Shift+x").
#[derive(Clone, serde::Serialize, serde::Deserialize, specta::Type, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MapKeyBinding {
    pub key: String,
    pub action: MapKeyAction,
}

/// Per-map config for a virtual tag-tree node - a folder node with no underlying
/// tag (e.g. "a" when only "a/b" and "a/c" exist). Keyed by the node's full slash
/// path in `MapSettings::virtual_tags`. Tree-view only; never creates a real tag.
#[derive(Clone, Default, serde::Serialize, serde::Deserialize, specta::Type, Debug, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct VirtualTag {
    pub color: Option<String>,
    /// Where the folder sorts while it holds no tags, on the same scale as tag order.
    pub order: Option<f64>,
}

/// A real tag shown at a second tree location, keyed by that location's full slash path in
/// `MapSettings::aliases`. Tree-view only; clicking it toggles the real tag.
#[derive(Clone, Copy, serde::Serialize, serde::Deserialize, specta::Type, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Alias {
    pub tag: u32,
    /// Where it sorts among its siblings, on the same scale as tag order; its tag's place until set.
    #[serde(default)]
    pub order: Option<f64>,
}

/// Street View lookup, export, and enrichment preferences that can start any map.
#[derive(Clone, serde::Serialize, serde::Deserialize, specta::Type, Debug, mma_fields::Patch)]
#[serde(default, rename_all = "camelCase")]
pub struct MapPreferences {
    pub point_along_road: bool,
    pub prefer_direction: Option<String>,
    pub prefer_official: bool,
    pub prefer_higher_quality: bool,
    pub only_official: bool,
    pub camera_types: Option<Vec<String>>,
    pub default_pano_id: bool,
    pub export_zoom: bool,
    pub export_unpanned: bool,
    /// How much of the map a JSON export keeps.
    pub export_shape: MapShape,
    pub search_radius: Option<u32>,
    pub enrich_metadata: bool,
    pub enrich_fields: Option<Vec<String>>,
    /// Which member of a duplicate group survives a merge: a field expression scoring the
    /// location, highest wins. `null` (or blank) keeps the built-in ranking.
    pub duplicate_score: Option<String>,
    /// The order a review pass walks its worklist: a score walked highest first, or
    /// `asc(score)` for lowest first. `null` (or blank) keeps the order the selection
    /// resolved in.
    pub review_order: Option<String>,
    /// Whether a bulk pin resolves pano ids before pinning.
    pub pin_resolve: bool,
    /// Which capture a bulk pin's resolve settles on; `null` keeps the pano as found.
    pub pin_capture: Option<CapturePick>,
}

/// A map's settings: its preferences plus what refers to its own tags and data.
#[derive(Clone, Default, mma_fields::Json, specta::Type, Debug, mma_fields::Patch)]
#[serde(default, rename_all = "camelCase")]
pub struct MapSettings {
    #[serde(flatten)]
    #[patch(merge)]
    pub preferences: MapPreferences,
    pub key_bindings: Vec<MapKeyBinding>,
    /// Virtual tag-tree nodes keyed by full slash path. Tree-view only.
    pub virtual_tags: HashMap<String, VirtualTag>,
    /// Tag aliases keyed by full slash path.
    pub aliases: HashMap<String, Alias>,
    /// What each plugin keeps with this map, by plugin id and then key.
    #[patch(merge)]
    #[specta(type = HashMap<String, HashMap<String, specta_typescript::Unknown>>)]
    pub plugin_data: HashMap<String, HashMap<String, Json>>,
}

impl MapSettings {
    /// Point the settings' references to `field`'s values (tag hotkeys and tag aliases) at
    /// what `resolve` maps each value to. True when any reference moved.
    pub(crate) fn remap_values(
        &mut self,
        field: &str,
        resolve: impl Fn(Id<engine::ValueRecord>) -> Id<engine::ValueRecord>,
    ) -> bool {
        if field != "tags" {
            return false;
        }
        let mut moved = false;
        let mut remap = |id: &mut u32| {
            let to = resolve(Id::new(*id)).get();
            moved |= to != *id;
            *id = to;
        };
        for binding in &mut self.key_bindings {
            if let MapKeyAction::ApplyTag { tag_id } = &mut binding.action {
                remap(tag_id);
            }
        }
        for alias in self.aliases.values_mut() {
            remap(&mut alias.tag);
        }
        moved
    }

    /// Parse from the `maps.settings` JSON column. Default on invalid JSON.
    pub fn from_json(s: &str) -> Self {
        let mut raw: serde_json::Value = serde_json::from_str(s).unwrap_or_default();
        modernize_aliases(&mut raw);
        serde_json::from_value(raw).unwrap_or_default()
    }
}

/// Stored settings may spell an alias as a bare tag id: read as an alias with no place of its
/// own. Folded at each boundary stored settings enter through, so the stored row is never
/// touched and the wire has a single shape.
pub(crate) fn modernize_aliases(settings: &mut serde_json::Value) {
    let Some(aliases) = settings
        .get_mut("aliases")
        .and_then(serde_json::Value::as_object_mut)
    else {
        return;
    };
    for alias in aliases.values_mut() {
        if alias.is_number() {
            *alias = serde_json::json!({ "tag": alias.take() });
        }
    }
}

wire_str_enum! {
    /// A capture of a pano's timeline to settle on.
    derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)
    pub enum CapturePick {
        /// The newest official capture.
        Newest = "newest",
        /// The oldest official capture.
        Oldest = "oldest",
    }
}

impl Default for MapPreferences {
    fn default() -> Self {
        Self {
            point_along_road: true,
            prefer_direction: None,
            prefer_official: true,
            prefer_higher_quality: false,
            only_official: false,
            camera_types: None,
            default_pano_id: false,
            export_zoom: false,
            export_unpanned: true,
            export_shape: MapShape::Local,
            search_radius: None,
            enrich_metadata: false,
            enrich_fields: None,
            duplicate_score: None,
            review_order: None,
            pin_resolve: true,
            pin_capture: None,
        }
    }
}

/// Serialized default settings JSON for a new map row.
pub fn default_settings_json() -> String {
    serde_json::to_string(&MapSettings::default()).expect("MapSettings serializes")
}

wire_str_enum! {
    /// Type discriminant for `Location.extra` field definitions.
    /// Determines how the field is displayed and filtered in the UI.
    derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize, specta::Type)
    pub enum FieldType {
        /// Text.
        String = "string",
        /// A number.
        Number = "number",
        /// True or false.
        Boolean = "boolean",
        /// A point in time.
        Date = "date",
        /// A year and month.
        Month = "month",
        /// One of a fixed set of values.
        Enum = "enum",
        /// A list of values.
        Array = "array",
    }
}

/// How a field's values decompose into index keys, if at all. The single place that
/// decides both *whether* a field can be indexed and *how* its postings are built.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum IndexShape {
    /// One key per row: the value itself.
    Scalar,
    /// One key per member of the row's list.
    Multi,
    /// Not indexable.
    None,
}

impl FieldType {
    /// An inverted index is well-defined only over an enumerable value space: one bitmap
    /// per distinct value, sized by cardinality rather than by row count. The unbounded
    /// types are excluded because that bitmap is either degenerate (cardinality ~ N) or
    /// useless for the operators they are actually queried with (`gt`/`lt`/`between`).
    pub const fn index_shape(&self) -> IndexShape {
        match self {
            Self::Enum | Self::Boolean => IndexShape::Scalar,
            Self::Array => IndexShape::Multi,
            Self::String | Self::Number | Self::Date | Self::Month => IndexShape::None,
        }
    }
}

/// What a field is: its type, display name and declared values. A map's own fields are
/// stored in its `extra.fields` JSON; the built-ins come from the location itself. For
/// enumerable types, `values` declares the value space in display order, each member
/// carrying its own display name.
#[derive(Clone, serde::Serialize, serde::Deserialize, specta::Type, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FieldDef {
    #[serde(rename = "type")]
    pub field_type: FieldType,
    pub label: Option<String>,
    /// The declared value space, in display order.
    pub values: Option<Vec<FieldChoice>>,
    /// How this field is compared during disambiguation. `null` infers it from the field type.
    pub comparison: Option<ComparisonType>,
    /// The field's values are ids the map allocates, each wearing its own display record.
    #[serde(default)]
    #[specta(optional)]
    pub interned: bool,
    #[serde(skip)]
    #[specta(skip)]
    pub builtin: Option<Builtin>,
}

impl FieldType {
    /// `value` as a field of this type holds it, or `None` when it is no such value: a
    /// number field takes a number or a truth, a boolean field a truth or 0 or 1, a text
    /// field text or a number's text.
    pub fn coerce(&self, value: serde_json::Value) -> Option<serde_json::Value> {
        use serde_json::Value;
        match (self, value) {
            (FieldType::Boolean, Value::Bool(truth)) => Some(Value::Bool(truth)),
            (FieldType::Boolean, value) => match selections::as_f64(&value)? {
                0.0 => Some(Value::Bool(false)),
                1.0 => Some(Value::Bool(true)),
                _ => None,
            },
            (FieldType::Number | FieldType::Date, Value::Bool(truth)) => {
                Some(Value::from(u8::from(truth)))
            }
            (FieldType::Number | FieldType::Date, value) => {
                selections::as_f64(&value).map(mma_algebra::number_value)
            }
            (FieldType::String | FieldType::Enum | FieldType::Month, value) => {
                selections::value_key(&value)
                    .filter(|_| !value.is_boolean())
                    .map(Value::String)
            }
            (FieldType::Array, value @ Value::Array(_)) => Some(value),
            (FieldType::Array, _) => None,
        }
    }
}

impl FieldDef {
    pub const fn index_shape(&self) -> IndexShape {
        self.field_type.index_shape()
    }

    /// Where a write to this field lands: a built-in's own storage, else `extra`.
    pub fn address(&self) -> Option<Address> {
        self.builtin.map_or(Some(Address::Extra), |b| b.address)
    }

    /// The `Location.flags` bit this field reads and writes as a boolean.
    pub fn flag(&self) -> Option<LocationFlags> {
        match self.builtin?.address? {
            Address::Flag(bit) => Some(bit),
            _ => None,
        }
    }

    /// Whether a field op may assign it: a built-in only when declared writable.
    pub fn assignable(&self) -> bool {
        self.builtin
            .is_none_or(|b| matches!(b.kind, Some(BuiltinFieldKind::Writable)))
    }

    /// Whether a field op may remove it: a built-in only when a null in its patch empties it.
    pub fn clearable(&self) -> bool {
        self.builtin.is_none_or(|b| b.clearable)
    }

    /// Whether a row can lack it.
    pub fn optional(&self) -> bool {
        self.builtin.is_none_or(|b| b.optional)
    }
}

/// One member of an enumerable field's value space: the stored value plus its display
/// name. The value is the identity, so a rename is a label change and membership is
/// untouched.
#[derive(Clone, serde::Serialize, serde::Deserialize, specta::Type, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FieldChoice {
    pub value: String,
    pub label: Option<String>,
}

impl FieldChoice {
    pub fn new(value: impl Into<String>) -> Self {
        FieldChoice {
            value: value.into(),
            label: None,
        }
    }

    pub fn labelled(value: impl Into<String>, label: impl Into<String>) -> Self {
        FieldChoice {
            label: Some(label.into()),
            ..FieldChoice::new(value)
        }
    }
}

/// How a field's values are compared when measuring how strongly it separates
/// groups (selection disambiguation). The only un-inferrable property a field can
/// declare is circularity (heading/azimuth=360, hour-of-day=24, month=12);
/// everything else is inferred from `FieldType`.
#[derive(Clone, mma_fields::Json, specta::Type, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ComparisonType {
    Linear,
    Circular { period: f64 },
    Categorical,
}

/// Top-level `extra` JSON blob on a map row. Currently only holds field definitions,
/// but structured as an object to allow future extensions.
#[derive(Clone, Default, serde::Serialize, serde::Deserialize, specta::Type, Debug, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct MapExtra {
    pub fields: HashMap<String, FieldDef>,
}

/// Rows written before the per-value collapse spell a field's value space as a bare string
/// list beside a separate `labels` map. Folded here, at the one boundary persisted defs
/// enter through, so the stored row is never touched and the wire has a single shape.
fn modernize_field_defs(raw: &mut serde_json::Value) {
    let Some(fields) = raw
        .get_mut("fields")
        .and_then(serde_json::Value::as_object_mut)
    else {
        return;
    };
    for def in fields.values_mut() {
        let Some(obj) = def.as_object_mut() else {
            continue;
        };
        let labels = obj.remove("labels").unwrap_or(serde_json::Value::Null);
        let Some(values) = obj
            .get_mut("values")
            .and_then(serde_json::Value::as_array_mut)
        else {
            continue;
        };
        for v in values.iter_mut() {
            let Some(name) = v.as_str().map(str::to_owned) else {
                continue;
            };
            let label = labels.get(&name).and_then(serde_json::Value::as_str);
            *v = serde_json::json!({ "value": name, "label": label });
        }
    }
}

/// Keys a map file's top-level `extra` uses for itself. An interned field's records travel
/// under `extra.<field>`, so no interned field may take one of these.
const FILE_EXTRA_KEYS: [&str; 3] = ["fields", "settings", "infoCoordinates"];

/// Refuse any of `interned` that a map file's top-level `extra` keeps for itself.
pub(crate) fn check_interned_keys<'a>(
    interned: impl IntoIterator<Item = &'a str>,
) -> AppResult<()> {
    match interned
        .into_iter()
        .find(|key| FILE_EXTRA_KEYS.contains(key))
    {
        Some(key) => Err(AppError(format!(
            "an interned field cannot be named '{key}'"
        ))),
        None => Ok(()),
    }
}

impl MapExtra {
    /// The fields whose values the map interns.
    fn interned(&self) -> impl Iterator<Item = &str> {
        self.fields
            .iter()
            .filter(|(_, def)| def.interned)
            .map(|(key, _)| key.as_str())
    }

    /// Parse from the `maps.extra` JSON column. Field defs registered before ingest
    /// canonicalized keys can carry escapes and match no location, so decode them
    /// here; the next def write persists the repair. Default on invalid JSON.
    pub fn from_json(s: &str) -> Self {
        let mut raw: serde_json::Value = serde_json::from_str(s).unwrap_or_default();
        modernize_field_defs(&mut raw);
        let extra: MapExtra = serde_json::from_value(raw).unwrap_or_default();
        MapExtra {
            fields: extra
                .fields
                .into_iter()
                .map(|(k, v)| (types::decode_json_key(&k).into_owned(), v))
                .collect(),
        }
    }
}

/// Score bounding box: either `"auto"` (computed from locations) or an
/// explicit `[south, west, north, east]` rectangle.
#[derive(Clone, mma_fields::Json, specta::Type, Debug, PartialEq)]
#[serde(untagged)]
pub enum ScoreBounds {
    Auto(String),
    Bounds([f64; 4]),
}

impl Default for ScoreBounds {
    fn default() -> Self {
        ScoreBounds::Auto("auto".into())
    }
}

// ---------------------------------------------------------------------------
// Known field defs + auto-registration
// ---------------------------------------------------------------------------

/// One entry of the SV metadata field catalog. Exported to TS as the `KNOWN_FIELDS`
/// constant, which is the only field list the frontend has.
#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct KnownField {
    pub key: &'static str,
    #[serde(rename = "type")]
    pub field_type: FieldType,
    pub label: &'static str,
    pub values: &'static [&'static str],
    pub labels: &'static [(&'static str, &'static str)],
    pub circular_period: Option<f64>,
    /// Excluded from the default enrich set; the user must opt in.
    pub default_off: bool,
}

impl KnownField {
    const fn simple(key: &'static str, field_type: FieldType, label: &'static str) -> Self {
        Self {
            key,
            field_type,
            label,
            values: &[],
            labels: &[],
            circular_period: None,
            default_off: false,
        }
    }

    const fn off(mut self) -> Self {
        self.default_off = true;
        self
    }
}

wire_str_enum! {
    derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)
    pub enum CameraType {
        /// First-generation Street View camera.
        Gen1 = "gen1" => "Gen 1",
        /// Second- or third-generation camera.
        Gen2 = "gen2" => "Gen 2/3",
        /// Fourth-generation camera.
        Gen4 = "gen4" => "Gen 4",
        /// A capture from a known bad camera.
        Badcam = "badcam" => "Bad cam",
        /// An indoor capture from a tripod.
        Tripod = "tripod" => "Tripod",
        /// A special collect carried on foot or on another vehicle, such as a trekker.
        Trekker = "trekker" => "Trekker",
    }
}

pub static KNOWN_FIELDS: &[KnownField] = &[
    KnownField::simple("altitude", FieldType::Number, "Altitude"),
    KnownField::simple("countryCode", FieldType::String, "Country code"),
    KnownField {
        key: "cameraType",
        field_type: FieldType::Enum,
        label: "Camera type",
        values: CameraType::VALUES,
        labels: CameraType::LABELS,
        circular_period: None,
        default_off: false,
    },
    KnownField {
        key: "panoType",
        field_type: FieldType::Enum,
        label: "Pano type",
        values: PanoType::VALUES,
        labels: PanoType::LABELS,
        circular_period: None,
        default_off: false,
    },
    KnownField::simple("imageDate", FieldType::Month, "Image date"),
    KnownField::simple("datetime", FieldType::Date, "Exact date").off(),
    KnownField::simple("timezone", FieldType::Enum, "Timezone").off(),
    KnownField {
        key: "drivingDirection",
        field_type: FieldType::Number,
        label: "Driving direction",
        values: &[],
        labels: &[],
        circular_period: Some(360.0),
        default_off: true,
    },
    KnownField::simple("uploaderName", FieldType::String, "Uploader").off(),
    KnownField::simple("coverageDates", FieldType::Array, "Coverage dates").off(),
    KnownField::simple("subdivision", FieldType::String, "Subdivision").off(),
];

/// Returns a curated field definition for well-known SV metadata keys
/// (altitude, countryCode, cameraType, etc.). Falls back to `None` for
/// user-defined fields, which get type-inferred instead.
pub fn known_field_def(key: &str) -> Option<FieldDef> {
    KNOWN_FIELDS
        .iter()
        .find(|f| f.key == key)
        .map(|f| FieldDef {
            field_type: f.field_type.clone(),
            label: Some(f.label.into()),
            values: (!f.values.is_empty()).then(|| {
                f.values
                    .iter()
                    .map(|v| match f.labels.iter().find(|(k, _)| k == v) {
                        Some((_, label)) => FieldChoice::labelled(*v, *label),
                        None => FieldChoice::new(*v),
                    })
                    .collect()
            }),
            comparison: f
                .circular_period
                .map(|p| ComparisonType::Circular { period: p }),
            interned: false,
            builtin: None,
        })
}

/// Infer an `FieldType` from a sample JSON value. Numbers become `Number`,
/// strings matching `YYYY-MM` become `Month`, everything else becomes `String`.
pub fn infer_field_type(value: &serde_json::Value) -> FieldType {
    if value.is_array() {
        return FieldType::Array;
    }
    if value.is_number() {
        return FieldType::Number;
    }
    if let Some(s) = value.as_str() {
        let b = s.as_bytes();
        if b.len() == 7
            && b[4] == b'-'
            && b[..4].iter().all(u8::is_ascii_digit)
            && b[5..].iter().all(u8::is_ascii_digit)
        {
            let month = (b[5] - b'0') * 10 + (b[6] - b'0');
            if (1..=12).contains(&month) {
                return FieldType::Month;
            }
        }
    }
    FieldType::String
}

/// Scan extra maps for keys not yet in `known_keys` and produce field definitions.
/// Known SV metadata keys get curated definitions; unknown keys get type-inferred ones.
/// Returns `None` if no new fields are discovered.
pub fn infer_field_defs(
    is_known: impl Fn(&str) -> bool,
    extras: &[&RawExtra],
) -> Option<HashMap<String, FieldDef>> {
    let mut new_defs: HashMap<String, FieldDef> = HashMap::new();
    for extra in extras {
        // Byte key-scan (no per-loc map alloc). A value is only deep-parsed for genuinely
        // new keys - the common case short-circuits on known_keys.
        extra.for_each_field(|key, raw_value| {
            if is_known(key) || new_defs.contains_key(key) {
                return;
            }
            let def = known_field_def(key).unwrap_or_else(|| {
                let value: serde_json::Value =
                    serde_json::from_str(raw_value).unwrap_or(serde_json::Value::Null);
                FieldDef {
                    field_type: infer_field_type(&value),
                    label: None,
                    values: None,
                    comparison: None,
                    interned: false,
                    builtin: None,
                }
            });
            new_defs.insert(key.to_owned(), def);
        });
    }
    if new_defs.is_empty() {
        None
    } else {
        Some(new_defs)
    }
}

// ---------------------------------------------------------------------------
// MapMeta
// ---------------------------------------------------------------------------

/// Full metadata for a map.
#[derive(
    Clone, Debug, Default, serde::Serialize, serde::Deserialize, specta::Type, mma_fields::Patch,
)]
#[serde(rename_all = "camelCase")]
#[row(table = "maps")]
pub struct MapMeta {
    #[patch(key)]
    #[field(codec = "storage::id_col")]
    pub id: Id<MapMeta, String>,
    pub name: String,
    pub description: String,
    pub folder: Option<String>,
    #[field(json, decode = "MapSettings::from_json")]
    #[patch(merge)]
    pub settings: MapSettings,
    #[field(json)]
    pub score_bounds: ScoreBounds,
    #[field(json, decode = "MapExtra::from_json")]
    pub extra: MapExtra,
    #[field(json)]
    pub labels: Vec<String>,
    /// What each plugin keeps with this map on this device alone, by plugin id and then key.
    #[field(json)]
    #[patch(merge)]
    #[specta(type = HashMap<String, HashMap<String, specta_typescript::Unknown>>)]
    pub local_plugin_data: HashMap<String, HashMap<String, Json>>,
    #[patch(skip)]
    pub location_count: i64,
    /// Location changes since the last commit.
    #[patch(skip)]
    #[field(flatten(
        added = "pending_added",
        removed = "pending_removed",
        updated = "pending_modified"
    ))]
    pub pending: Counts,
    #[patch(skip)]
    pub created_at: String,
    #[patch(skip)]
    pub updated_at: String,
    #[patch(skip)]
    pub last_opened_at: Option<String>,
}

/// The list of maps changed, so it should be read again.
#[derive(serde::Serialize, Clone, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "map-list-changed")]
pub struct MapListChanged;

/// A map was deleted, so anything holding it open lets it go.
#[derive(serde::Serialize, Clone, specta::Type, tauri_specta::Event)]
#[tauri_specta(event_name = "map-deleted")]
pub struct MapDeleted(pub Id<MapMeta, String>);

impl MapMetaPatch {
    /// Take out of this patch the details that stay on this device: where the map is filed and
    /// what plugins keep here alone. When it was last opened never enters a patch.
    pub(crate) fn take_local(&mut self) -> Patch<MapMeta> {
        Patch::<MapMeta> {
            folder: mem::take(&mut self.folder),
            local_plugin_data: mem::take(&mut self.local_plugin_data),
            ..Patch::<MapMeta>::of(self.id.clone())
        }
    }
}

impl Stamped for MapMeta {
    fn updated_at(&self) -> &str {
        &self.updated_at
    }
    fn stamp(&mut self, at: String) {
        self.updated_at = at;
    }
}

/// The map's own details: its row less the field definitions and counts, which change on
/// their own.
#[derive(Clone, Debug, PartialEq)]
pub struct MapDetails(pub MapMeta);

const RESTATED: [&str; 3] = ["extra", "locationCount", "pending"];

impl serde::Serialize for MapDetails {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut row = serde_json::to_value(&self.0).map_err(S::Error::custom)?;
        if let Some(row) = row.as_object_mut() {
            for key in RESTATED {
                row.remove(key);
            }
        }
        row.serialize(s)
    }
}

impl<'de> serde::Deserialize<'de> for MapDetails {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let mut row = serde_json::Map::deserialize(d)?;
        let blank = serde_json::to_value(MapMeta::default()).map_err(D::Error::custom)?;
        for key in RESTATED {
            row.entry(key).or_insert_with(|| blank[key].clone());
        }
        serde_json::from_value(serde_json::Value::Object(row))
            .map(MapDetails)
            .map_err(D::Error::custom)
    }
}

impl specta::Type for MapDetails {
    fn definition(types: &mut specta::Types) -> DataType {
        MapMeta::definition(types);
        let omitted = RESTATED.map(|key| format!("\"{key}\"")).join(" | ");
        DataType::Reference(specta_typescript::define(format!(
            "Omit<MapMeta, {omitted}>"
        )))
    }
}

/// The map `id`'s metadata.
pub(crate) fn read_map_meta(
    conn: &Connection,
    id: &Id<MapMeta, String>,
) -> rusqlite::Result<MapMeta> {
    conn.query_row(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1",
            MapMeta::SELECT,
            MapMeta::TABLE
        ),
        params![id.raw()],
        MapMeta::read,
    )
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Return metadata for every map in the database.
#[tauri::command]
#[specta::specta]
pub async fn store_list_maps(state: tauri::State<'_, StoreState>) -> AppResult<Vec<MapMeta>> {
    let rows = storage::with_db(move |conn| Ok(list_map_rows(conn)?)).await?;
    let mgr = state.lock()?;
    Ok(rows.into_iter().map(|row| mgr.current(row)).collect())
}

/// The one ephemeral map. A reserved id rather than a flag column: the row is an
/// ordinary map that four call sites agree to treat as disposable -- this module's
/// create and list queries, and the startup purge.
pub const SCRATCH_MAP_ID: &str = "scratch";

/// Every map except the scratch one.
pub(crate) fn list_map_rows(conn: &Connection) -> rusqlite::Result<Vec<MapMeta>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {} FROM {} WHERE id != ?1",
        MapMeta::SELECT,
        MapMeta::TABLE
    ))?;
    let rows = stmt.query_map(params![SCRATCH_MAP_ID], MapMeta::read)?;
    rows.collect()
}

/// The scratch map's row, inserted on first use. A later call adopts the existing
/// row, so re-entering the map during a session keeps whatever is in it. It is created
/// nameless: a reserved map is not the user's to name, and every surface that renders a
/// map name already degrades when there isn't one.
pub(crate) fn scratch_map_row(conn: &Connection) -> AppResult<MapMeta> {
    let now = now_iso();
    let settings = serde_json::to_string(&map_defaults::new_map_settings(conn)?)?;
    conn.execute(
        "INSERT OR IGNORE INTO maps (id, name, folder, settings, created_at, updated_at)
         VALUES (?1, '', NULL, ?2, ?3, ?3)",
        params![SCRATCH_MAP_ID, settings, now],
    )?;
    Ok(read_map_meta(conn, &Id::new(SCRATCH_MAP_ID.into()))?)
}

/// Drop last session's scratch map. Startup-only: nothing is open yet, so there is no
/// live store to evict first. Returns whether a map was actually there.
pub fn purge_scratch_map() -> AppResult<bool> {
    let conn = storage::open_db()?;
    delete_map_data(&conn, &Id::new(SCRATCH_MAP_ID.into()))
}

/// Create a new empty map with the preferences new maps start from. Returns the full metadata.
#[tauri::command]
#[specta::specta]
pub async fn store_create_map(name: String, folder: Option<String>) -> AppResult<MapMeta> {
    storage::with_db(move |conn| {
        let settings = map_defaults::new_map_settings(conn)?;
        insert_map(conn, &name, folder.as_deref(), &settings)
    })
    .await
}

/// Add an empty map named `name` in `folder` with `settings`. Returns its full metadata.
pub(crate) fn insert_map(
    conn: &Connection,
    name: &str,
    folder: Option<&str>,
    settings: &MapSettings,
) -> AppResult<MapMeta> {
    let id = Id::new(uuid::Uuid::new_v4().to_string());
    let now = now_iso();
    conn.execute(
        "INSERT INTO maps (id, name, folder, settings, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id.raw(), name, folder, serde_json::to_string(settings)?, now, now],
    )?;
    Ok(read_map_meta(conn, &id)?)
}

/// Add `copy_id` as a copy of `source`'s row holding `batch`. The row lands only once the
/// locations are on disk.
fn duplicate_map_row(
    conn: &Connection,
    source: &Id<MapMeta, String>,
    live: Option<(
        MapMeta,
        HashMap<String, HashMap<Id<engine::ValueRecord>, engine::ValueRecord>>,
    )>,
    copy_id: &Id<MapMeta, String>,
    name: &str,
    batch: &RecordBatch,
    arrow_path: &Path,
) -> AppResult<MapMeta> {
    let tx = conn.unchecked_transaction()?;
    let now = now_iso();
    let copied = tx.execute(
        "INSERT INTO maps (id, name, description, folder, settings, score_bounds, extra, labels, location_count, created_at, updated_at)
         SELECT ?1, ?2, description, folder, settings, score_bounds, extra, labels, ?3, ?4, ?4 FROM maps WHERE id = ?5",
        params![copy_id.raw(), name, batch.num_rows() as i64, now, source.raw()],
    )?;
    if copied == 0 {
        return Err(AppError(format!("no map {source} to copy")));
    }
    tx.execute(
        "INSERT INTO value_records (map_id, field, records)
         SELECT ?1, field, records FROM value_records WHERE map_id = ?2",
        params![copy_id.raw(), source.raw()],
    )?;
    if let Some((mut live, records)) = live {
        live.id = copy_id.clone();
        live.name = name.to_string();
        live.local_plugin_data.clear();
        live.stamp(now);
        storage::update_row::<MapMeta>(&tx, "maps", copy_id.raw(), &live)?;
        for (field, records) in &records {
            engine::save_value_records(&tx, copy_id, field, records)?;
        }
    }
    arrow::Ipc::Mapped.write(arrow_path, batch)?;
    if let Err(e) = tx.commit() {
        let _ = fs::remove_file(arrow_path);
        return Err(e.into());
    }
    Ok(read_map_meta(conn, copy_id)?)
}

/// Copy a map, uncommitted edits included, into a new map named `name`. Version history,
/// edit history, sync links, and review sessions stay with the original.
#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
#[specta::specta]
pub async fn store_duplicate_map(
    state: tauri::State<'_, StoreState>,
    id: Id<MapMeta, String>,
    name: String,
) -> AppResult<MapMeta> {
    task::block_in_place(|| {
        // Held throughout, so the source can neither change nor open while it is read.
        let mgr = state.lock()?;
        let (batch, live) = match mgr.stores.get(&id) {
            Some(store) => (
                store
                    .current_batch()
                    .unwrap_or_else(|| RecordBatch::new_empty(arrow::schema())),
                Some((store.map(), store.held_value_records())),
            ),
            None => {
                let mut locations = engine::read_full_state_from_disk(&id)?;
                locations.sort_unstable_by_key(|l| l.id);
                (arrow::locations_to_batch(&locations), None)
            }
        };
        let copy_id = Id::new(uuid::Uuid::new_v4().to_string());
        let conn = storage::open_db()?;
        let copy = duplicate_map_row(
            &conn,
            &id,
            live,
            &copy_id,
            &name,
            &batch,
            &storage::arrow_path(&copy_id)?,
        );
        drop(mgr);
        copy
    })
}

/// Drop a map's rows and its files on disk. Returns whether the map was there at all.
/// Callers evict any live in-memory store first -- this only touches persistence.
fn delete_map_data(conn: &Connection, id: &Id<MapMeta, String>) -> AppResult<bool> {
    let removed = conn.execute("DELETE FROM maps WHERE id = ?1", params![id.raw()])?;
    conn.execute(
        "DELETE FROM edit_entries WHERE map_id = ?1",
        params![id.raw()],
    )?;
    conn.execute("DELETE FROM commits WHERE map_id = ?1", params![id.raw()])?;

    if let Ok(path) = storage::arrow_path(id) {
        let _ = fs::remove_file(path);
    }
    if let Ok(path) = storage::arrow_delta_path(id) {
        let _ = fs::remove_file(path);
    }
    if let Ok(dir) = storage::commit_dir(id) {
        let _ = fs::remove_dir_all(dir);
    }
    if removed > 0 {
        crate::emit_event(MapDeleted(id.clone()));
    }
    Ok(removed > 0)
}

/// Delete a map and all its data permanently.
// Evicts live in-memory state so an open window or racing autosave can't flush the overlay
// back after the files are gone. The manager lock is held across the whole delete so a
// concurrent store_open_map can't reload the map mid-deletion and resurrect it.
#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
#[specta::specta]
pub async fn store_delete_map(
    state: tauri::State<'_, StoreState>,
    id: Id<MapMeta, String>,
) -> AppResult<()> {
    task::block_in_place(|| {
        let mut mgr = state.lock()?;
        mgr.stores.remove(&id);
        mgr.holders.retain(|_, held| held != &id);

        let conn = storage::open_db()?;
        delete_map_data(&conn, &id)?;
        Ok(())
    })
}

/// Patch map metadata, leaving omitted fields unchanged.
/// Open maps save through their store; value records are edited separately.
/// A closed map writes straight to disk and returns null.
#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
#[specta::specta]
pub fn store_update_map_meta(
    writes: tauri::State<'_, engine::Writes>,
    patch: Patch<MapMeta>,
    reply: Reply<Option<engine::Mutation>>,
) {
    reply
        .when(writes.write(move |state| {
            update_map_meta(&mut *state.lock()?, &*storage::open_db()?, patch)
        }));
}

fn update_map_meta(
    mgr: &mut StoreManager,
    conn: &Connection,
    patch: Patch<MapMeta>,
) -> AppResult<Reached<Option<engine::Mutation>>> {
    if let Some(extra) = &patch.extra {
        check_interned_keys(extra.interned())?;
    }
    let Ok(store) = mgr.store_for_map(&patch.id) else {
        storage::patch_row(
            conn,
            "maps",
            patch.id.raw(),
            &read_map_meta(conn, &patch.id)?,
            &patch,
        )?;
        return Ok(Reached::ready(Ok(None)));
    };
    Ok(store.at(&Target::Map { id: None }).write(patch).map(Some))
}

/// Rebase a `/`-delimited folder path from `from` (or any subfolder under it) to `to`.
/// Returns `Some(new_folder)` when `folder` sits at or under `from`, else `None`.
fn rebase_folder(folder: &str, from: &str, to: Option<&str>) -> Option<Option<String>> {
    if folder == from {
        return Some(to.map(str::to_owned));
    }
    let rest = folder.strip_prefix(from)?.strip_prefix('/')?;
    Some(to.map(|base| format!("{base}/{rest}")))
}

fn move_folder_in_db(conn: &Connection, from: &str, to: Option<&str>) -> AppResult<()> {
    let sub_start = format!("{from}/");
    let sub_end = format!("{from}0");
    match to {
        Some(to) => {
            let start = from.len() + 1;
            conn.execute(
                "UPDATE maps SET folder = CASE
                    WHEN folder = ?1 THEN ?2
                    ELSE ?2 || substr(folder, ?3)
                 END
                 WHERE folder = ?1 OR (folder >= ?4 AND folder < ?5)",
                params![from, to, start, sub_start, sub_end],
            )?;
        }
        None => {
            conn.execute(
                "UPDATE maps SET folder = NULL
                 WHERE folder = ?1 OR (folder >= ?2 AND folder < ?3)",
                params![from, sub_start, sub_end],
            )?;
        }
    }
    Ok(())
}

/// Move every map in folder `from` (and its subfolders) to `to`, or to the root when `to` is null.
#[tauri::command]
#[specta::specta]
pub async fn store_move_folder(
    state: tauri::State<'_, StoreState>,
    from: String,
    to: Option<String>,
) -> AppResult<()> {
    for store in state.lock()?.stores.values_mut() {
        let Some(next) = store
            .meta
            .folder
            .as_deref()
            .and_then(|f| rebase_folder(f, &from, to.as_deref()))
        else {
            continue;
        };
        let refiled = Patch::<MapMeta> {
            id: store.meta.id.clone(),
            folder: next.into(),
            ..Default::default()
        };
        let _ = store.at(&Target::Map { id: None }).write(refiled);
    }
    storage::with_db(move |conn| move_folder_in_db(conn, &from, to.as_deref())).await
}

// ---------------------------------------------------------------------------
// Debug / diagnostics
// ---------------------------------------------------------------------------

/// Aggregate database statistics for the debug panel.
#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DbStats {
    pub maps: i64,
    /// Locations across every map as of the last time each was saved.
    pub locations: i64,
    /// Value records across every map and field.
    pub values: i64,
    pub commits: i64,
    /// Bytes the metadata database occupies, its write-ahead log included.
    pub db_size_bytes: i64,
    /// Bytes every map's location data occupies, saved commits included.
    pub location_size_bytes: i64,
    pub journal_mode: String,
    pub foreign_keys: bool,
}

/// How much disk a map's locations take and how many versions it keeps.
#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct MapFootprint {
    pub map_id: Id<MapMeta, String>,
    /// Bytes its locations occupy, saved versions included.
    pub bytes: i64,
    pub commits: u32,
    /// About how many bytes collapsing its version history frees.
    pub frees: i64,
}

/// Every map's footprint on disk, largest first.
#[tauri::command]
#[specta::specta]
pub async fn store_map_footprints() -> AppResult<Vec<MapFootprint>> {
    storage::with_db(move |conn| {
        let mut footprints = conn
            .prepare(
                "SELECT maps.id, COUNT(commits.id) FROM maps LEFT JOIN commits ON commits.map_id = maps.id
                 WHERE maps.id != ?1 GROUP BY maps.id",
            )?
            .query_map(params![SCRATCH_MAP_ID], |r| {
                Ok((Id::new(r.get::<_, String>(0)?), r.get(1)?))
            })?
            .map(|row| {
                let (map_id, commits) = row?;
                Ok(MapFootprint {
                    bytes: storage::file_bytes(&storage::arrow_path(&map_id)?)
                        + storage::file_bytes(&storage::arrow_delta_path(&map_id)?)
                        + storage::dir_bytes(&storage::commit_dir(&map_id)?),
                    frees: vcs::collapse_frees(conn, &map_id)?,
                    map_id,
                    commits,
                })
            })
            .collect::<AppResult<Vec<_>>>()?;
        footprints.sort_unstable_by_key(|footprint| Reverse(footprint.bytes));
        Ok(footprints)
    })
    .await
}

/// Bytes a SQLite database occupies: the file plus the sidecars WAL mode keeps beside it,
/// which hold every write that has not been checkpointed back yet.
fn sqlite_bytes(db: &Path) -> i64 {
    let sidecar = |suffix: &str| {
        let mut name = db.as_os_str().to_os_string();
        name.push(suffix);
        storage::file_bytes(Path::new(&name))
    };
    storage::file_bytes(db) + sidecar("-wal") + sidecar("-shm")
}

/// Return aggregate database statistics: counts, file size, and configuration.
#[tauri::command]
#[specta::specta]
pub async fn store_db_stats() -> AppResult<DbStats> {
    storage::with_db(move |conn| {
        let maps: i64 = conn
            .query_row("SELECT COUNT(*) FROM maps", [], |r| r.get(0))
            .unwrap_or(0);
        let locations: i64 = conn
            .query_row(
                "SELECT COALESCE(SUM(location_count), 0) FROM maps",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let values: i64 = {
            let mut stmt = conn.prepare("SELECT records FROM value_records")?;
            let rows: Vec<String> = stmt
                .query_map([], |r| r.get(0))?
                .filter_map(Result::ok)
                .collect();
            rows.iter()
                .map(|t| {
                    serde_json::from_str::<serde_json::Value>(t)
                        .ok()
                        .and_then(|v| v.as_object().map(|o| o.len() as i64))
                        .unwrap_or(0)
                })
                .sum()
        };
        let commits: i64 = conn
            .query_row("SELECT COUNT(*) FROM commits", [], |r| r.get(0))
            .unwrap_or(0);
        let journal_mode: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap_or_default();
        let fk: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
            .unwrap_or(0);
        Ok(DbStats {
            maps,
            locations,
            values,
            commits,
            db_size_bytes: storage::db_path().map_or(0, |p| sqlite_bytes(&p)),
            location_size_bytes: storage::arrow_dir().map_or(0, |d| storage::dir_bytes(&d)),
            journal_mode,
            foreign_keys: fk != 0,
        })
    })
    .await
}

#[cfg(test)]
#[path = "maps.test.rs"]
mod tests;
