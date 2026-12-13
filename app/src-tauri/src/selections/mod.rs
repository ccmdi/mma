//! Selection resolution engine.
//!
//! Selections are predicates over the location set (tag membership, polygon containment,
//! duplicates, filters on arbitrary fields, etc.). Each resolves to an id set over the
//! unified `LocView` (batch + overlay); composites (Intersection, Union, Invert) combine
//! their children's sets.

pub(crate) mod field_expr;
pub(crate) mod saved;

use crate::store::arrow::{Column, Columns};
use crate::store::engine::{pick_even, pick_spaced, SpacedPickResult, ValueRecord, SPATIAL_CELL_M};
use crate::store::maps::IndexShape;
use crate::types;
use crate::types::{wire_str_enum, Location, LocationFlags, RawExtra};
use crate::util::Rgb;
use arrow_array::RecordBatch;
use mma_algebra::Id;
use mma_fields::Children;

mod duplicates;
mod filter;
mod geometry;
pub(crate) mod neighborhood;
mod partition;
mod projection;
pub(crate) mod tree;
use crate::store::id_set::IdSet;
pub use duplicates::*;
use field_expr::Expr;
pub use filter::*;
pub(crate) use geometry::*;
use mma_geo::SpatialIndex;
pub use partition::*;
pub(crate) use projection::*;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};

wire_str_enum! {
    /// Which locations of a review session a selection holds.
    derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)
    pub enum ReviewMode {
        /// The locations already reviewed.
        Reviewed = "reviewed",
        /// The locations still to review.
        Unreviewed = "unreviewed",
    }
}

/// Which end of a ranking comes first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Order {
    /// Lowest score first.
    Ascending,
    /// Highest score first.
    Descending,
}

impl Order {
    /// The order a ranking's `ascending` flag asks for.
    pub fn ascending(ascending: bool) -> Order {
        if ascending {
            Order::Ascending
        } else {
            Order::Descending
        }
    }
}

/// What a row ranks by. Numbers come before text whichever end of a ranking is first.
#[derive(Clone, Debug, PartialEq)]
pub enum Rating {
    Number(f64),
    Text(String),
}

impl Rating {
    /// How `value` rates: a number, numeric text, a truth and a list's length as numbers,
    /// any other text as itself.
    pub fn of(value: serde_json::Value) -> Option<Rating> {
        match value {
            serde_json::Value::Bool(truth) => Some(Rating::Number(f64::from(u8::from(truth)))),
            serde_json::Value::Array(members) => Some(Rating::Number(members.len() as f64)),
            serde_json::Value::String(text) => Some(match text.parse() {
                Ok(number) => Rating::Number(number),
                Err(_) => Rating::Text(text),
            }),
            other => other.as_f64().map(Rating::Number),
        }
    }

    fn is_text(&self) -> bool {
        matches!(self, Rating::Text(_))
    }
}

impl Eq for Rating {}

impl PartialOrd for Rating {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Rating {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (Rating::Number(a), Rating::Number(b)) => a.total_cmp(b),
            (Rating::Text(a), Rating::Text(b)) => a.cmp(b),
            _ => self.is_text().cmp(&other.is_text()),
        }
    }
}

/// Selection predicates and composites, serialized with a `type` discriminator.
#[derive(Clone, Debug, PartialEq, mma_fields::Json, specta::Type, Children)]
#[serde(tag = "type")]
pub enum Selector<S = Selection> {
    Locations {
        locations: Vec<Id<Location>>,
        name: Option<String>,
    },
    Everything,
    /// The locations currently selected in the editor.
    Selected,
    #[serde(rename_all = "camelCase")]
    Polygon {
        polygon: PolygonGeometry,
    },
    Uncommitted,
    Manual {
        locations: Vec<Id<Location>>,
    },
    Duplicates {
        distance: f64,
    },
    Validation {
        locations: Vec<Id<Location>>,
        category: String,
    },
    #[serde(rename_all = "camelCase")]
    Reviewed {
        locations: Vec<Id<Location>>,
        session_id: String,
        mode: ReviewMode,
    },
    Intersection {
        #[children]
        selections: Vec<S>,
    },
    Union {
        #[children]
        selections: Vec<S>,
    },
    Invert {
        #[children]
        selections: Vec<S>,
    },
    /// One test of one field against literals.
    Filter {
        field: String,
        test: FilterOp,
    },
    /// The locations an expression holds for.
    Where {
        #[specta(type = String)]
        expr: Expr,
    },
    /// Rank by a field expression, optionally keeping only the first `k`.
    /// Unscorable locations rank last; without `k`, all child locations are kept.
    #[serde(rename_all = "camelCase")]
    Ranked {
        /// What to rank; `null` ranks the whole map.
        #[children]
        selection: Option<Box<S>>,
        #[specta(type = String)]
        expr: Expr,
        k: Option<u32>,
        ascending: bool,
    },
    /// `n` locations of a selection drawn uniformly at random, without replacement.
    Sample {
        /// What to draw from; `null` draws from the whole map.
        #[children]
        selection: Option<Box<S>>,
        n: u32,
    },
    /// A selection thinned to a spread-out subset.
    #[serde(rename_all = "camelCase")]
    Spaced {
        /// What to thin; `null` thins the whole map.
        #[children]
        selection: Option<Box<S>>,
        thin: Thinning,
    },
    /// A selection thinned on a honeycomb, never two picks closer than half the spacing.
    #[serde(rename_all = "camelCase")]
    EvenlySpaced {
        /// What to thin; `null` thins the whole map.
        #[children]
        selection: Option<Box<S>>,
        thin: Thinning,
    },
    /// The locations of a selection within `radiusM` metres of a coordinate.
    #[serde(rename_all = "camelCase")]
    Nearby {
        /// Where to look; `null` looks over the whole map.
        #[children]
        selection: Option<Box<S>>,
        lat: f64,
        lng: f64,
        radius_m: f64,
    },
    /// The location of a selection closest to a coordinate.
    Nearest {
        /// Where to look; `null` looks over the whole map.
        #[children]
        selection: Option<Box<S>>,
        lat: f64,
        lng: f64,
    },
}

/// Limit a spaced pick by count or minimum spacing.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(tag = "by", rename_all = "camelCase")]
pub enum Thinning {
    /// At most `n` locations.
    Count { n: u32 },
    /// Locations about `m` metres apart.
    Metres { m: f64 },
}

/// A filter's predicate: the operator with its operands.
/// The range operators can read a date in the location's own timezone (`tzLocal`); the
/// `between_*` shapes bucket a timestamp by month-day or time-of-day before comparing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum FilterOp {
    Has,
    Nothas,
    Eq {
        #[specta(type = specta_typescript::Any)]
        value: serde_json::Value,
    },
    Neq {
        #[specta(type = specta_typescript::Any)]
        value: serde_json::Value,
    },
    Contains {
        #[specta(type = specta_typescript::Any)]
        value: serde_json::Value,
    },
    Notcontains {
        #[specta(type = specta_typescript::Any)]
        value: serde_json::Value,
    },
    Gt {
        #[specta(type = specta_typescript::Any)]
        value: serde_json::Value,
        #[serde(default, rename = "tzLocal")]
        tz_local: bool,
    },
    Lt {
        #[specta(type = specta_typescript::Any)]
        value: serde_json::Value,
        #[serde(default, rename = "tzLocal")]
        tz_local: bool,
    },
    Gte {
        #[specta(type = specta_typescript::Any)]
        value: serde_json::Value,
        #[serde(default, rename = "tzLocal")]
        tz_local: bool,
    },
    Lte {
        #[specta(type = specta_typescript::Any)]
        value: serde_json::Value,
        #[serde(default, rename = "tzLocal")]
        tz_local: bool,
    },
    Between {
        #[specta(type = specta_typescript::Any)]
        lo: serde_json::Value,
        #[specta(type = specta_typescript::Any)]
        hi: serde_json::Value,
        #[serde(default, rename = "tzLocal")]
        tz_local: bool,
    },
    BetweenAnyyear {
        lo: String,
        hi: String,
        #[serde(default, rename = "tzLocal")]
        tz_local: bool,
    },
    BetweenAnytime {
        lo: String,
        hi: String,
        #[serde(default, rename = "tzLocal")]
        tz_local: bool,
    },
}

impl FilterOp {
    /// Whether the row's clock is read in its own timezone. Only a range asks.
    pub fn tz_local(&self) -> bool {
        match self {
            FilterOp::Gt { tz_local, .. }
            | FilterOp::Lt { tz_local, .. }
            | FilterOp::Gte { tz_local, .. }
            | FilterOp::Lte { tz_local, .. }
            | FilterOp::Between { tz_local, .. }
            | FilterOp::BetweenAnyyear { tz_local, .. }
            | FilterOp::BetweenAnytime { tz_local, .. } => *tz_local,
            _ => false,
        }
    }
}

/// GeoJSON-like polygon geometry. `coordinates` is the primary polygon (outer ring and
/// optional holes); `extraPolygons` holds any further polygons of a multipolygon.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PolygonGeometry {
    pub coordinates: Vec<Vec<[f64; 2]>>,
    pub extra_polygons: Option<Vec<Vec<Vec<[f64; 2]>>>>,
    #[serde(default)]
    #[specta(type = Option<specta_typescript::Any>)]
    pub properties: Option<serde_json::Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    pub key: String,
    pub color: Rgb,
    pub selector: Selector,
}

impl<'de> Deserialize<'de> for Selection {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        tree::SelectionInput::deserialize(deserializer).map(tree::SelectionInput::compile)
    }
}

impl Selection {
    /// A new selection over `selector`, in its default colour. The key is derived from the
    /// selector so equal queries share it.
    pub fn of(selector: Selector) -> Self {
        let selector = match selector {
            Selector::Where { expr } => match FilterOp::spelling(&expr) {
                Some((field, test)) => Selector::Filter { field, test },
                None => Selector::Where { expr },
            },
            selector => selector,
        };
        let key = tree::key(&selector);
        Selection {
            color: tree::default_color(&selector, &key),
            key,
            selector,
        }
    }
    pub fn fold<T>(&self, combine: &mut impl FnMut(&Selection, Vec<T>) -> T) -> T {
        let children = self
            .selector
            .children()
            .into_iter()
            .map(|child| child.fold(combine))
            .collect();
        combine(self, children)
    }

    pub fn filter_map(&self, edit: &impl Fn(&Selector) -> Option<Selector>) -> Option<Self> {
        let selector = edit(&self.selector)?;
        let children = selector.children();
        if children.is_empty() {
            return Some(self.rebuilt(selector));
        }
        let children: Vec<_> = children
            .into_iter()
            .filter_map(|child| child.filter_map(edit))
            .collect();
        if children.is_empty() {
            return None;
        }
        tree::regrouped(
            &Selection {
                selector,
                ..self.clone()
            },
            children,
        )
        .into_iter()
        .next()
    }

    /// This node over `selector`, rekeyed. Every tree rewrite goes through here, by one rule:
    /// a rewritten leaf keeps its colour, and a group keeps its colour while its key holds.
    /// A group whose members changed is a new group, in its default colour.
    pub fn rebuilt(&self, selector: Selector) -> Self {
        if selector == self.selector {
            return self.clone();
        }
        let next = Selection::of(selector);
        if next.key == self.key || next.selector.children().is_empty() {
            return Selection {
                color: self.color,
                ..next
            };
        }
        next
    }

    /// This selection with every value it tests for by name tested for by its id, where
    /// `names` knows the name.
    pub fn named(&self, names: &Names) -> Self {
        self.fold(&mut |node, children| {
            let test = match &node.selector {
                Selector::Filter { field, test } => Some(test.expr(field)),
                Selector::Where { expr } => Some(expr.clone()),
                _ => None,
            };
            let named = test.map(|expr| (expr.named(names), expr));
            match named {
                Some((named, expr)) if named != expr => {
                    node.rebuilt(Selector::Where { expr: named })
                }
                _ => node.rebuilt(node.selector.with_children_ref(children)),
            }
        })
    }

    /// Use the named value's colour for membership nodes when available.
    pub fn recolored(&self, color: &impl Fn(&str, u32) -> Option<Rgb>) -> Self {
        self.fold(&mut |node, children| {
            let tested = match &node.selector {
                Selector::Invert { selections } => selections.first().unwrap_or(node),
                _ => node,
            };
            Self {
                color: tested
                    .selector
                    .member_test()
                    .and_then(|(field, id)| color(field, id))
                    .unwrap_or(node.color),
                ..node.rebuilt(node.selector.with_children_ref(children))
            }
        })
    }
}

pub(crate) enum Index {
    Field(String, Need),
    Spatial,
}

pub(crate) enum Need {
    Presence,
    Values,
}

impl Selector {
    /// Rows holding a value for `field`, as a filter's `has` means it.
    pub fn has(field: &str) -> Selector {
        Selector::Filter {
            field: field.into(),
            test: FilterOp::Has,
        }
    }

    /// Rows carrying `tag_id`. Membership on the `tags` list field, because that is all a
    /// tag ever was: there is no tag selector.
    pub fn tag(tag_id: u32) -> Selector {
        Selector::Filter {
            field: "tags".into(),
            test: FilterOp::Contains {
                value: serde_json::json!(tag_id),
            },
        }
    }

    /// Rows with no tags. `tags` resolves to nothing on an untagged row, so this is the
    /// ordinary "field absent" test.
    pub fn untagged() -> Selector {
        Selector::Filter {
            field: "tags".into(),
            test: FilterOp::Nothas,
        }
    }

    /// Rows whose heading was never set.
    pub fn unpanned() -> Selector {
        Selector::Filter {
            field: "heading".into(),
            test: FilterOp::Eq {
                value: serde_json::json!(0),
            },
        }
    }

    /// Rows pinned to one exact pano: they load by pano id and hold one.
    pub fn pinned() -> Selector {
        Selector::all([
            Selector::Filter {
                field: "loadAsPanoId".into(),
                test: FilterOp::Eq {
                    value: serde_json::json!(true),
                },
            },
            Selector::has("panoId"),
        ])
    }

    pub fn walk(&self, visit: &mut impl FnMut(&Selector)) {
        visit(self);
        for child in self.children() {
            child.selector.walk(visit);
        }
    }

    pub(crate) fn indexes(&self) -> Vec<Index> {
        let of = |field: String, test: &FilterOp| {
            let need = match test {
                FilterOp::Has | FilterOp::Nothas => Need::Presence,
                _ => Need::Values,
            };
            Index::Field(field, need)
        };
        let mut indexes = Vec::new();
        self.walk(&mut |selector| match selector {
            Self::Filter { field, test } => indexes.push(of(field.clone(), test)),
            Self::Where { expr } => {
                indexes.extend(FilterOp::spelling(expr).map(|(field, test)| of(field, &test)));
            }
            Self::Nearby { .. } | Self::Nearest { .. } => indexes.push(Index::Spatial),
            _ => {}
        });
        indexes
    }

    /// The field and value of a list-membership test, if this is one.
    pub fn member_test(&self) -> Option<(&str, u32)> {
        match self {
            Selector::Filter {
                field,
                test: FilterOp::Contains { value },
            } => Some((field, u32::try_from(value.as_u64()?).ok()?)),
            _ => None,
        }
    }

    /// Rows every selector keeps. Of none: no rows.
    pub fn all(selectors: impl IntoIterator<Item = Selector>) -> Selector {
        Selector::Intersection {
            selections: selectors.into_iter().map(Selection::of).collect(),
        }
    }

    #[allow(
        clippy::should_implement_trait,
        reason = "builder DSL alongside all/any, not the operator"
    )]
    pub fn not(self) -> Selector {
        Selector::Invert {
            selections: vec![Selection::of(self)],
        }
    }
}

// ---------------------------------------------------------------------------
// Field indexes
// ---------------------------------------------------------------------------

/// Canonical index key for a scalar value. Numbers render through `f64` so a value written
/// as `1` and one arriving as `1.0` land in the same bucket, matching `same_field_value`.
pub fn index_key(v: &serde_json::Value) -> Option<String> {
    match v {
        serde_json::Value::Number(n) => n.as_f64().map(|f| f.to_string()),
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Bool(b) => Some(b.to_string()),
        serde_json::Value::Null | serde_json::Value::Array(_) | serde_json::Value::Object(_) => {
            None
        }
    }
}

/// The keys one row contributes to a field's index, per the field type's [`IndexShape`].
pub fn index_keys(shape: IndexShape, v: &serde_json::Value) -> Vec<String> {
    match (shape, v) {
        (IndexShape::Scalar, v) => index_key(v).into_iter().collect(),
        (IndexShape::Multi, serde_json::Value::Array(a)) => {
            a.iter().filter_map(index_key).collect()
        }
        _ => Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// LocView: unified view over Arrow batch + overlay
// ---------------------------------------------------------------------------

/// Unified read-only view over Arrow batch + overlay (dead, patches, adds).
/// Caches column downcast refs on construction to avoid repeated downcasts. Only
/// references, so a copy costs nothing.
#[derive(Clone, Copy)]
pub struct LocView<'a> {
    dead: &'a IdSet<Location>,
    patches: &'a HashMap<Id<Location>, Location>,
    adds: &'a [Location],
    /// The base batch's columns, downcast once.
    cols: Option<Columns<'a>>,
    /// Optional per-field inverted indexes. When one covers the filtered field and the
    /// operator is a lookup, a `Filter` leaf resolves by cloning postings instead of
    /// scanning every row.
    field_indexes: Option<&'a FieldIndexes>,
    /// The synced selected-id set, which a `Selected` leaf borrows instead of
    /// re-resolving the live selection tree.
    selected: Option<&'a IdSet<Location>>,
    /// The store's spatial index, when built: the candidates a distance node tests.
    spatial: Option<&'a SpatialIndex>,
    /// What an expression's names mean on this map.
    names: Names<'a>,
}

/// One alive location yielded by [`Scope::rows`]. Provides uniform field
/// access regardless of whether the data lives in an Arrow batch column or a
/// materialized `Location` struct (patch or overlay add).
pub struct RowRef<'a, 'v> {
    inner: RowInner<'a, 'v>,
}

// SAFETY: RowRef only holds shared references to immutable Arrow arrays and
// Location structs. Nothing is mutated through these references during parallel
// iteration. The borrow checker can't prove this statically because LocView
// holds non-Send references, but all accessed data is effectively read-only.
unsafe impl Send for RowRef<'_, '_> {}
unsafe impl Sync for RowRef<'_, '_> {}

enum RowInner<'a, 'v> {
    Base(&'v LocView<'a>, usize),
    Loc(&'a Location),
}

impl PartialEq<Location> for RowRef<'_, '_> {
    fn eq(&self, expected: &Location) -> bool {
        match &self.inner {
            RowInner::Loc(row) => *row == expected,
            RowInner::Base(_, _) => self.to_location() == *expected,
        }
    }
}

impl mma_algebra::Holds<Location> for LocView<'_> {
    fn holds(&self, key: &Id<Location>, expected: Option<&Location>) -> bool {
        match (self.get(*key), expected) {
            (Some(row), Some(expected)) => row == *expected,
            (None, None) => true,
            _ => false,
        }
    }
}

impl<'a> RowRef<'a, '_> {
    pub fn from_loc(loc: &'a Location) -> Self {
        RowRef {
            inner: RowInner::Loc(loc),
        }
    }
}

impl<'a, 'v> RowRef<'a, 'v> {
    /// Hand `f` each of `fields` this row holds, by position, with its value. Built-in
    /// fields read their columns; every other field comes from one walk of the row's
    /// extras that stops once all of them are found. A null value is not held.
    pub fn resolve_fields(&self, fields: &[&str], mut f: impl FnMut(usize, serde_json::Value)) {
        let mut wanted = 0;
        for (i, field) in fields.iter().enumerate() {
            match builtin_value(self, field) {
                Some(Some(v)) => f(i, v),
                Some(None) => {}
                None => wanted += 1,
            }
        }
        if wanted == 0 {
            return;
        }
        let mut found = 0;
        let mut member = |key: &str, raw: &str| {
            for (i, field) in fields.iter().enumerate() {
                if *field != key || builtin_value(self, field).is_some() {
                    continue;
                }
                found += 1;
                match serde_json::from_str::<serde_json::Value>(raw) {
                    Ok(v) if !v.is_null() => f(i, v),
                    _ => {}
                }
            }
            found == wanted
        };
        let Some(extra) = self.extra().0 else {
            return;
        };
        types::scan_fields(extra.as_bytes(), |fs| {
            member(
                &types::decode_json_key(&extra[fs.key.clone()]),
                &extra[fs.value.clone()],
            )
        });
    }
    /// The ids of the interned values this row holds in `field`.
    pub(crate) fn held_ids(&self, field: &str) -> Vec<Id<ValueRecord>> {
        match self.resolve_field(field) {
            Some(serde_json::Value::Array(ids)) => ids
                .iter()
                .filter_map(|id| Some(Id::new(u32::try_from(id.as_u64()?).ok()?)))
                .collect(),
            _ => Vec::new(),
        }
    }

    pub fn resolve_field(&self, field: &str) -> Option<serde_json::Value> {
        let mut value = None;
        self.resolve_fields(&[field], |_, v| value = Some(v));
        value
    }
    /// `field` and the row's `timezone`, which a local-time date test reads together.
    pub fn resolve_field_and_tz(&self, field: &str) -> (Option<serde_json::Value>, Option<String>) {
        let (mut value, mut tz) = (None, None);
        self.resolve_fields(&[field, "timezone"], |i, v| match i {
            0 => value = Some(v),
            _ => tz = v.as_str().map(str::to_owned),
        });
        (value, tz)
    }
    pub fn to_location(&self) -> Location {
        match &self.inner {
            RowInner::Base(v, i) => v.cols.unwrap().location(*i),
            RowInner::Loc(l) => (*l).clone(),
        }
    }
}

/// A selector compiled to a test of one row.
pub(crate) enum RowTest<'s> {
    Everything,
    Listed(&'s [Id<Location>]),
    Polygon(&'s PolygonGeometry),
    Holds(Expr),
    All(Vec<RowTest<'s>>),
    Any(Vec<RowTest<'s>>),
    Not(Box<RowTest<'s>>),
    Within(DistanceTo, f64),
}

impl RowTest<'_> {
    pub fn holds(&self, row: &RowRef) -> bool {
        match self {
            RowTest::Everything => true,
            RowTest::Listed(ids) => ids.contains(&row.id()),
            RowTest::Polygon(polygon) => point_in_geometry(row.lng(), row.lat(), polygon),
            RowTest::Holds(expr) => expr.holds(row),
            RowTest::All(tests) => tests.iter().all(|test| test.holds(row)),
            RowTest::Any(tests) => tests.iter().any(|test| test.holds(row)),
            RowTest::Not(test) => !test.holds(row),
            RowTest::Within(to, radius_m) => to.score(row) <= *radius_m,
        }
    }
}

impl Selector {
    /// This selector as a test of one row, its expressions read through `names`. `None`
    /// when it depends on other rows.
    pub(crate) fn row_test(&self, names: &Names) -> Option<RowTest<'_>> {
        fn pool<'s>(child: &'s Option<Box<Selection>>, names: &Names) -> Option<RowTest<'s>> {
            match child {
                Some(child) => child.selector.row_test(names),
                None => Some(RowTest::Everything),
            }
        }
        fn tests<'s>(selections: &'s [Selection], names: &Names) -> Option<Vec<RowTest<'s>>> {
            selections
                .iter()
                .map(|child| child.selector.row_test(names))
                .collect()
        }
        Some(match self {
            Selector::Everything => RowTest::Everything,
            Selector::Locations { locations, .. }
            | Selector::Manual { locations }
            | Selector::Validation { locations, .. }
            | Selector::Reviewed { locations, .. } => RowTest::Listed(locations),
            Selector::Polygon { polygon } => RowTest::Polygon(polygon),
            Selector::Filter { field, test } => RowTest::Holds(test.expr(field).bind(names)),
            Selector::Where { expr } => RowTest::Holds(expr.bind(names)),
            Selector::Intersection { selections } if selections.is_empty() => {
                RowTest::Any(Vec::new())
            }
            Selector::Intersection { selections } => RowTest::All(tests(selections, names)?),
            Selector::Union { selections } => RowTest::Any(tests(selections, names)?),
            Selector::Invert { selections } => match selections.first() {
                Some(child) => RowTest::Not(Box::new(child.selector.row_test(names)?)),
                None => RowTest::Everything,
            },
            Selector::Ranked {
                selection, k: None, ..
            } => pool(selection, names)?,
            Selector::Nearby {
                selection,
                lat,
                lng,
                radius_m,
            } => RowTest::All(vec![
                pool(selection, names)?,
                RowTest::Within(
                    DistanceTo {
                        lat: *lat,
                        lng: *lng,
                    },
                    *radius_m,
                ),
            ]),
            Selector::Selected
            | Selector::Uncommitted
            | Selector::Duplicates { .. }
            | Selector::Ranked { k: Some(_), .. }
            | Selector::Sample { .. }
            | Selector::Spaced { .. }
            | Selector::EvenlySpaced { .. }
            | Selector::Nearest { .. } => return None,
        })
    }
}

// One typed reader per `Location` field (`#[derive(Fields)]`): the column's value in
// place on a base row, the field on an overlay row.
macro_rules! row_readers {
    ($({ $idx:literal, $f:ident, $ty:ty }),* $(,)?) => {
        #[allow(dead_code, reason = "one reader per column, generated whether or not it is called")]
        impl<'a, 'v> RowRef<'a, 'v> {
            $(
                #[inline]
                pub fn $f(&self) -> <$ty as Column>::Cell<'_> {
                    match &self.inner {
                        RowInner::Base(v, i) => <$ty as Column>::cell_at(v.cols.unwrap().$f, *i),
                        RowInner::Loc(l) => l.$f.cell(),
                    }
                }
            )*
        }
    };
}

crate::types::location_columns!(row_readers);

impl<'a> LocView<'a> {
    pub(crate) fn select<'v>(&self, selector: &Selector) -> Scope<'v, 'a> {
        self.all().narrow(selector)
    }

    /// Resolve selection memberships and per-node counts. Child counts are independent of their parents.
    pub fn resolve_forest(
        &self,
        sels: &[Selection],
    ) -> (Vec<IdSet<Location>>, HashMap<String, u32>) {
        let scope = self.all();
        let mut counts = HashMap::new();
        let sets = sels
            .iter()
            .map(|selection| {
                selection.fold(&mut |node, children: Vec<IdSet<Location>>| {
                    let set = match &node.selector {
                        Selector::Intersection { .. } => children
                            .into_iter()
                            .reduce(|left, right| left & right)
                            .unwrap_or_default(),
                        Selector::Union { .. } => children
                            .into_iter()
                            .fold(IdSet::new(), |left, right| left | right),
                        Selector::Invert { .. } => match children.into_iter().next() {
                            Some(first) => scope.ids() - first,
                            None => scope.ids(),
                        },
                        _ => scope.resolve(&node.selector),
                    };
                    counts.insert(node.key.clone(), set.len() as u32);
                    set
                })
            })
            .collect();
        (sets, counts)
    }

    pub(crate) fn indexed(
        mut self,
        fields: &'a FieldIndexes,
        spatial: Option<&'a SpatialIndex>,
    ) -> Self {
        self.field_indexes = Some(fields);
        self.spatial = spatial;
        self
    }

    pub fn new(
        batch: Option<&'a RecordBatch>,
        dead: &'a IdSet<Location>,
        patches: &'a HashMap<Id<Location>, Location>,
        adds: &'a [Location],
        selected: Option<&'a IdSet<Location>>,
        names: Names<'a>,
    ) -> Self {
        Self {
            dead,
            patches,
            adds,
            cols: batch.map(Columns::of),
            field_indexes: None,
            selected,
            spatial: None,
            names,
        }
    }

    /// How many rows the base batch holds, dead ones included.
    fn batch_rows(&self) -> usize {
        self.cols.map_or(0, |c| c.id.len())
    }

    /// How many rows are alive.
    pub fn len(&self) -> usize {
        self.batch_rows() + self.adds.len() - self.dead.len() as usize
    }

    /// Read the raw batch ID at row `i` (no overlay check).
    fn batch_id(&self, i: usize) -> Id<Location> {
        Id::new(self.cols.unwrap().id.value(i))
    }

    /// Whether batch row `i` is alive (not in the dead set).
    #[inline]
    fn is_alive(&self, i: usize) -> bool {
        !self.dead.contains(self.batch_id(i))
    }

    #[inline]
    fn patch_at(&self, i: usize) -> Option<&'a Location> {
        self.patches.get(&self.batch_id(i))
    }

    /// Every alive row, in view order: batch rows, then overlay adds.
    fn alive(&self) -> impl Iterator<Item = RowRef<'a, '_>> {
        (0..self.batch_rows())
            .filter(move |&i| self.is_alive(i))
            .map(move |i| self.row(i))
            .chain(self.adds.iter().map(RowRef::from_loc))
    }

    /// Batch row `i` as it reads now: its patch when it has one, else the base row.
    fn row(&self, i: usize) -> RowRef<'a, '_> {
        match self.patch_at(i) {
            Some(p) => RowRef::from_loc(p),
            None => RowRef {
                inner: RowInner::Base(self, i),
            },
        }
    }

    pub fn get(&self, id: Id<Location>) -> Option<RowRef<'a, '_>> {
        if self.dead.contains(id) {
            return None;
        }
        if let Some(row) = self.patches.get(&id) {
            return Some(RowRef::from_loc(row));
        }
        if let Ok(i) = self.adds.binary_search_by_key(&id, |row| row.id) {
            return Some(RowRef::from_loc(&self.adds[i]));
        }
        Some(self.row(self.cols?.row_of(id)?))
    }

    /// Every alive row.
    pub fn all<'v>(&self) -> Scope<'v, 'a> {
        Scope {
            view: *self,
            rows: None,
        }
    }
}

// ---------------------------------------------------------------------------
// Bitmask resolve
// ---------------------------------------------------------------------------

/// A spaced pick's ids, or none when its thinning is out of range.
fn picked(r: types::AppResult<SpacedPickResult>) -> IdSet<Location> {
    match r {
        Ok(r) => r.ids.into_iter().collect(),
        Err(e) => {
            log::warn!("[selections] {e}");
            IdSet::new()
        }
    }
}

/// Minimum rayon chunk size for parallel batch iteration. Tuned to amortize
/// per-chunk overhead while keeping cache-friendly access patterns.
const CHUNK_SIZE: usize = 64 * 1024;

/// The three ways a scope walks its rows, chosen once by [`Scope::rows`]: every alive row,
/// a dense pass filtered to the set, or a seek by each id in a sparse set.
enum Walk<A, D, S> {
    All(A),
    Dense(D),
    Seek(S),
}

impl<T, A, D, S> Iterator for Walk<A, D, S>
where
    A: Iterator<Item = T>,
    D: Iterator<Item = T>,
    S: Iterator<Item = T>,
{
    type Item = T;
    fn next(&mut self) -> Option<T> {
        match self {
            Walk::All(rows) => rows.next(),
            Walk::Dense(rows) => rows.next(),
            Walk::Seek(rows) => rows.next(),
        }
    }
}

/// The rows a query ranges over: every alive row, or the alive rows of one set. The only
/// place "the whole map or these rows" is said; everything that walks, tests or resolves
/// rows does it through one.
#[derive(Clone)]
pub struct Scope<'v, 'a> {
    view: LocView<'a>,
    rows: Option<Cow<'v, IdSet<Location>>>,
}

impl<'v, 'a> Scope<'v, 'a> {
    /// The rows in scope, in view order: batch rows, then overlay adds. A set small enough
    /// that seeking each id beats one sequential pass is walked by id.
    pub fn rows(&self) -> impl Iterator<Item = RowRef<'a, '_>> + '_ {
        let view = &self.view;
        let Some(set) = self.rows.as_deref() else {
            return Walk::All(view.alive());
        };
        let physical = view.batch_rows() + view.adds.len();
        let seek_steps = view.batch_rows().checked_ilog2().unwrap_or(0)
            + view.adds.len().checked_ilog2().unwrap_or(0)
            + 2;
        if set.len().saturating_mul(u64::from(seek_steps)) >= physical as u64 {
            return Walk::Dense(view.alive().filter(move |r| set.contains(r.id())));
        }
        let base = set.iter().filter_map(move |id| {
            view.cols?.row_of(id)?;
            view.get(id)
        });
        let adds = set.iter().filter_map(move |id| {
            view.adds.binary_search_by_key(&id, |row| row.id).ok()?;
            view.get(id)
        });
        Walk::Seek(base.chain(adds))
    }

    pub fn any_within(&self, lat: f64, lng: f64, radius_m: f64) -> bool {
        let distance = DistanceTo { lat, lng };
        let close = |row: RowRef<'_, '_>| distance.score(&row) <= radius_m;
        if let Some(index) = self.view.spatial {
            return index.any_candidate(lat, lng, radius_m, |id| {
                if self
                    .rows
                    .as_deref()
                    .is_some_and(|rows| !rows.contains(Id::new(id)))
                {
                    return false;
                }
                self.view.get(Id::new(id)).is_some_and(close)
            });
        }
        self.rows().any(close)
    }

    /// The ids in scope.
    pub fn ids(&self) -> IdSet<Location> {
        self.rows().map(|r| r.id()).collect()
    }

    /// Whether the scope holds no rows at all.
    pub fn is_empty(&self) -> bool {
        self.rows.as_deref().is_some_and(IdSet::is_empty)
    }

    /// The rows of `set` that are in scope.
    fn clip(&self, set: IdSet<Location>) -> IdSet<Location> {
        match self.rows.as_deref() {
            Some(rows) => set & rows,
            None => set,
        }
    }

    /// The rows in scope `test` keeps. Over the whole map the batch is tested in parallel.
    pub fn keep(&self, test: impl Fn(&RowRef) -> bool + Sync + Send) -> IdSet<Location> {
        if self.rows.is_some() {
            return self.rows().filter(|r| test(r)).map(|r| r.id()).collect();
        }
        let view = &self.view;
        let base: Vec<Id<Location>> = (0..view.batch_rows())
            .into_par_iter()
            .with_min_len(CHUNK_SIZE)
            .filter_map(|i| {
                let row = view.is_alive(i).then(|| view.row(i))?;
                test(&row).then(|| row.id())
            })
            .collect();
        let adds = view.adds.iter().filter(|loc| test(&RowRef::from_loc(loc)));
        base.into_iter().chain(adds.map(|loc| loc.id)).collect()
    }

    /// The rows of `set` in this scope.
    pub fn within<'s>(&self, set: &'s IdSet<Location>) -> Scope<'s, 'a> {
        Scope {
            view: self.view,
            rows: Some(match self.rows.as_deref() {
                None => Cow::Borrowed(set),
                Some(rows) => Cow::Owned(rows & set),
            }),
        }
    }

    pub(crate) fn coverage(&self, fields: &[String]) -> Vec<(String, u32)> {
        let mut counts: Vec<_> = fields
            .iter()
            .filter_map(|field| {
                let count = self.resolve(&Selector::has(field)).len() as u32;
                (count > 0).then_some((field.clone(), count))
            })
            .collect();
        counts.sort_by(|a, b| a.0.cmp(&b.0));
        counts
    }

    /// A narrower scope: the rows here `selector` keeps. `Everything` keeps this scope.
    fn narrow(&self, selector: &Selector) -> Scope<'v, 'a> {
        match selector {
            Selector::Everything => self.clone(),
            _ => Scope {
                view: self.view,
                rows: Some(Cow::Owned(self.resolve(selector))),
            },
        }
    }

    /// The rows here `selector` keeps. Composites combine their children's sets, and an
    /// intersection narrows the scope child by child, so `page AND has(field)` costs the
    /// page, not the map. Duplicates and top-k depend on rows outside the scope, so they
    /// resolve over the whole map and are clipped to it.
    fn resolve(&self, selector: &Selector) -> IdSet<Location> {
        let names = &self.view.names;
        let holding = |expr: Expr| self.keep(|row| expr.holds(row));
        match selector {
            Selector::Everything => self.ids(),
            Selector::Selected => match self.view.selected {
                Some(ids) => self.within(ids).ids(),
                None => IdSet::new(),
            },
            Selector::Intersection { selections } => {
                if selections.is_empty() {
                    return IdSet::new();
                }
                let mut scope = self.clone();
                for s in selections {
                    if scope.is_empty() {
                        break;
                    }
                    scope = scope.narrow(&s.selector);
                }
                scope.ids()
            }
            Selector::Union { selections } => selections
                .iter()
                .fold(IdSet::new(), |acc, s| acc | self.resolve(&s.selector)),
            Selector::Invert { selections } => match selections.first() {
                Some(first) => self.ids() - self.resolve(&first.selector),
                None => self.ids(),
            },
            Selector::Locations { locations, .. }
            | Selector::Manual { locations }
            | Selector::Validation { locations, .. }
            | Selector::Reviewed { locations, .. } => {
                let ids: IdSet<Location> = locations.iter().copied().collect();
                self.within(&ids).ids()
            }
            Selector::Filter { field, test } => {
                let expr = test.expr(field);
                let bound = expr.bind(names);
                let indexed = (bound == expr).then(|| self.indexed(field, test)).flatten();
                indexed.unwrap_or_else(|| holding(bound))
            }
            Selector::Where { expr } => {
                let bound = expr.bind(names);
                let indexed = (bound == *expr)
                    .then(|| FilterOp::spelling(expr))
                    .flatten()
                    .and_then(|(field, test)| self.indexed(&field, &test));
                indexed.unwrap_or_else(|| holding(bound))
            }
            Selector::Uncommitted => self.keep(|row| matches!(row.inner, RowInner::Loc(_))),
            Selector::Polygon { polygon } => match geometry_bbox(polygon) {
                None => IdSet::new(),
                Some(bb) => {
                    let prepared = polygon.prepared();
                    self.keep(|r| {
                        mma_geo::in_bbox(r.lng(), r.lat(), &bb)
                            && prepared.contains(r.lng(), r.lat())
                    })
                }
            },
            Selector::Duplicates { distance } => self.clip(duplicates(&self.view, *distance)),
            Selector::Ranked {
                selection,
                expr,
                k,
                ascending,
            } => {
                let pool = self.pool(selection);
                let Some(k) = k else {
                    return self.clip(pool.ids());
                };
                self.clip(
                    pool.ranked(expr, Some(*k as usize), Order::ascending(*ascending))
                        .into_iter()
                        .collect(),
                )
            }
            Selector::Sample { selection, n } => self.clip(
                self.pool(selection)
                    .sample(*n as usize)
                    .into_iter()
                    .collect(),
            ),
            Selector::Spaced { selection, thin } => {
                self.clip(picked(pick_spaced(self.pool(selection).points(), *thin)))
            }
            Selector::EvenlySpaced { selection, thin } => {
                self.clip(picked(pick_even(&self.pool(selection).points(), *thin)))
            }
            Selector::Nearby {
                selection,
                lat,
                lng,
                radius_m,
            } => self.clip(
                DistanceTo {
                    lat: *lat,
                    lng: *lng,
                }
                .within(&self.pool(selection), *radius_m),
            ),
            Selector::Nearest {
                selection,
                lat,
                lng,
            } => self.clip(
                DistanceTo {
                    lat: *lat,
                    lng: *lng,
                }
                .minimum(&self.pool(selection))
                .into_iter()
                .collect(),
            ),
        }
    }

    /// Resolve a set-dependent child over the whole map before clipping to this scope.
    fn pool(&self, selection: &Option<Box<Selection>>) -> Scope<'v, 'a> {
        let all = self.view.all();
        match selection {
            Some(child) => all.narrow(&child.selector),
            None => all,
        }
    }

    /// A filter's rows answered from its field's index: existence from the rows holding
    /// the field, equality on a scalar and membership in a list from the postings. Every
    /// row move updates the index beside the mutation, so the set is already the answer.
    /// `None` when the field has no index or the operator is not a lookup and needs a scan.
    fn indexed(&self, field: &str, test: &FilterOp) -> Option<IdSet<Location>> {
        let index = self.view.field_indexes?.get(field)?;
        Some(match (index.projection.shape, test) {
            (_, FilterOp::Has) => self.clip(index.rows.clone()),
            (_, FilterOp::Nothas) => self.ids() - &index.rows,
            (IndexShape::Scalar, FilterOp::Eq { value })
            | (IndexShape::Multi, FilterOp::Contains { value }) => {
                let key = index_key(value)?;
                self.clip(index.by_value.get(&key).cloned().unwrap_or_default())
            }
            _ => return None,
        })
    }

    /// One value per row in scope for each of `fields`, in view order, `Null` where the
    /// row lacks it. An interned field's value is the row's list of value ids.
    pub fn columns(&self, fields: &[String]) -> Vec<Vec<serde_json::Value>> {
        let mut out: Vec<Vec<serde_json::Value>> = fields.iter().map(|_| Vec::new()).collect();
        for row in self.rows() {
            for (col, field) in out.iter_mut().zip(fields) {
                col.push(row.resolve_field(field).unwrap_or(serde_json::Value::Null));
            }
        }
        out
    }

    /// This scope's ids sorted by `score` in `order` within numbers and within text, numbers
    /// before text, unscored rows last and ties in scope order, cut to the first `take`.
    pub fn rank_by(
        &self,
        score: impl Fn(&RowRef) -> Option<Rating>,
        take: Option<usize>,
        order: Order,
    ) -> Vec<Id<Location>> {
        use std::cmp::Ordering;
        let mut scored: Vec<_> = self
            .rows()
            .enumerate()
            .map(|(place, row)| (row.id(), score(&row), place))
            .collect();
        let better = |a: &(Id<Location>, Option<Rating>, usize),
                      b: &(Id<Location>, Option<Rating>, usize)| {
            let by_score = match (&a.1, &b.1) {
                (Some(a), Some(b)) if a.is_text() != b.is_text() => a.cmp(b),
                (Some(a), Some(b)) => match order {
                    Order::Ascending => a.cmp(b),
                    Order::Descending => b.cmp(a),
                },
                (Some(_), None) => Ordering::Less,
                (None, Some(_)) => Ordering::Greater,
                (None, None) => Ordering::Equal,
            };
            by_score.then_with(|| a.2.cmp(&b.2))
        };
        if let Some(take) = take {
            if take == 0 {
                return Vec::new();
            }
            if take < scored.len() {
                scored.select_nth_unstable_by(take - 1, better);
                scored.truncate(take);
            }
        }
        scored.sort_by(better);
        scored.into_iter().map(|(id, _, _)| id).collect()
    }

    /// This scope's ids ranked by `expr` in `order`, cut to the first `take`.
    pub fn ranked(&self, expr: &Expr, take: Option<usize>, order: Order) -> Vec<Id<Location>> {
        let expr = expr.bind(&self.view.names);
        self.rank_by(|row| expr.rating(row), take, order)
    }

    /// What expressions mean on the map this scope reads.
    pub fn names(&self) -> &Names<'a> {
        &self.view.names
    }

    /// `n` distinct ids in scope drawn uniformly at random. Partial Fisher-Yates, so drawing
    /// 5 from a million swaps 5 entries rather than shuffling the pool.
    pub fn sample(&self, n: usize) -> Vec<Id<Location>> {
        let mut ids: Vec<Id<Location>> = self.rows().map(|r| r.id()).collect();
        let k = n.min(ids.len());
        for i in 0..k {
            let j = i + fastrand::usize(..ids.len() - i);
            ids.swap(i, j);
        }
        ids.truncate(k);
        ids
    }

    /// Distinct values of `field` in scope, sorted. Scalars stringify so they match the
    /// string-typed options they populate; null and containers are skipped.
    pub fn distinct_values(&self, field: &str) -> Vec<String> {
        let mut seen = BTreeSet::new();
        for row in self.rows() {
            if let Some(key) = row.resolve_field(field).as_ref().and_then(value_key) {
                seen.insert(key);
            }
        }
        seen.into_iter().collect()
    }
}

#[cfg(test)]
#[path = "selections.test.rs"]
mod tests;
