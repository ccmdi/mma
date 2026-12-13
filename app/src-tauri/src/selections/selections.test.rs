#![allow(clippy::needless_pass_by_value)]
use super::*;
use crate::store::arrow::locations_to_batch;
use crate::store::engine::merge_group;
use crate::store::id_set::IdSet;
use crate::store::maps::{FieldDef, FieldType};
use crate::test_util::{loc, loc_ids, tag_ids, Fx};
use crate::types::{AppResult, Location, RawExtra};
use crate::util::Rgb;
use chrono::TimeZone;
use chrono::Utc;
use mma_algebra::Id;
use mma_geo::{haversine_m, in_bbox, point_in_ring, polygon_contains, unwrap_ring};
use std::collections::HashSet;
use std::iter;
use std::slice;

/// Whether a field holding `value` passes `test`.
fn compare_filter(value: &serde_json::Value, test: &FilterOp) -> bool {
    let row = Location {
        extra: RawExtra::from_string(serde_json::json!({ "value": value }).to_string()),
        ..Default::default()
    };
    let bound = test.expr("value").bind(&Names::builtins());
    bound.holds(&RowRef::from_loc(&row))
}

// for_each must visit every alive location exactly once, overlay applied: dead rows
// skipped, patched rows surfaced with the patch's coordinates, then the overlay adds.
#[test]
fn for_each_visits_alive_overlay_applied() {
    let base = vec![loc(1, 1.0, 1.0), loc(2, 2.0, 2.0), loc(3, 3.0, 3.0)];

    let adds = vec![loc(4, 4.0, 4.0)];
    let fx = Fx::base(&base)
        .with_adds(adds)
        .with_dead([2])
        .with_patch(3, loc(3, 30.0, 30.0));
    let view = fx.view();

    let mut seen: Vec<(u32, f64, f64)> = Vec::new();
    for row in view.all().rows() {
        seen.push((row.id().get(), row.lat(), row.lng()));
    }

    // id 1 from base, id 2 skipped (dead), id 3 with patched coords, id 4 the add.
    assert_eq!(seen, vec![(1, 1.0, 1.0), (3, 30.0, 30.0), (4, 4.0, 4.0)]);
}

// within(None) is the full alive walk; within(Some) filters to the resolved set,
// preserving view order (batch rows, then adds).
#[test]
fn within_iterates_resolved_set_in_view_order() {
    let base = vec![loc(1, 1.0, 1.0), loc(2, 2.0, 2.0), loc(3, 3.0, 3.0)];
    let fx = Fx::base(&base)
        .with_adds(vec![loc(4, 4.0, 4.0)])
        .with_dead([2]);
    let view = fx.view();

    let ids = |set: Option<&IdSet<Location>>| {
        let scope = match set {
            Some(s) => view.all().within(s),
            None => view.all(),
        };
        scope
            .rows()
            .map(|r| r.id())
            .map(Id::get)
            .collect::<Vec<u32>>()
    };
    assert_eq!(ids(None), vec![1, 3, 4]);
    let set: IdSet<Location> = [4u32, 1].into_iter().map(Id::new).collect();
    assert_eq!(ids(Some(&set)), vec![1, 4]);
    assert_eq!(ids(Some(&IdSet::new())), Vec::<u32>::new());
}

#[test]
fn within_sparse_applies_overlay_and_preserves_view_order() {
    let base: Vec<Location> = (1..=1_000).map(|id| loc(id, id as f64, 0.0)).collect();
    let fx = Fx::base(&base)
        .with_adds(vec![loc(1_001, 1_001.0, 0.0)])
        .with_dead([500])
        .with_patch(750, loc(750, 7_500.0, 0.0));
    let view = fx.view();
    let set: IdSet<Location> = [1, 500, 750, 1_001, 9_999]
        .into_iter()
        .map(Id::new)
        .collect();

    let mut rows = Vec::new();
    for row in view.all().within(&set).rows() {
        rows.push((row.id(), row.lat()));
    }

    assert_eq!(
        rows,
        vec![
            (Id::new(1), 1.0),
            (Id::new(750), 7_500.0),
            (Id::new(1_001), 1_001.0)
        ]
    );
}

// -----------------------------------------------------------------------
// Geometry: point_in_ring / polygon_contains
// -----------------------------------------------------------------------

#[test]
fn point_inside_square() {
    let ring = vec![
        [0.0, 0.0],
        [10.0, 0.0],
        [10.0, 10.0],
        [0.0, 10.0],
        [0.0, 0.0],
    ];
    assert!(point_in_ring(5.0, 5.0, &ring));
}

#[test]
fn point_outside_square() {
    let ring = vec![
        [0.0, 0.0],
        [10.0, 0.0],
        [10.0, 10.0],
        [0.0, 10.0],
        [0.0, 0.0],
    ];
    assert!(!point_in_ring(15.0, 5.0, &ring));
}

#[test]
fn polygon_contains_respects_a_hole() {
    let outer = vec![
        [0.0, 0.0],
        [20.0, 0.0],
        [20.0, 20.0],
        [0.0, 20.0],
        [0.0, 0.0],
    ];
    let hole = vec![
        [5.0, 5.0],
        [15.0, 5.0],
        [15.0, 15.0],
        [5.0, 15.0],
        [5.0, 5.0],
    ];
    let coords = vec![outer, hole];
    let contains = |lng, lat| polygon_contains(lng, lat, coords.iter().map(Vec::as_slice));
    assert!(contains(2.0, 2.0)); // outside hole, inside outer
    assert!(!contains(10.0, 10.0)); // inside hole
}

#[test]
fn point_in_geometry_extra_polygons() {
    let main = vec![vec![
        [0.0, 0.0],
        [10.0, 0.0],
        [10.0, 10.0],
        [0.0, 10.0],
        [0.0, 0.0],
    ]];
    let extra = vec![vec![
        [20.0, 20.0],
        [30.0, 20.0],
        [30.0, 30.0],
        [20.0, 30.0],
        [20.0, 20.0],
    ]];
    let geom = PolygonGeometry {
        coordinates: main,
        extra_polygons: Some(vec![extra]),
        properties: None,
    };
    assert!(point_in_geometry(5.0, 5.0, &geom));
    assert!(point_in_geometry(25.0, 25.0, &geom));
    assert!(!point_in_geometry(15.0, 15.0, &geom));
}

// -----------------------------------------------------------------------
// Polygon bbox broad-phase reject
// -----------------------------------------------------------------------

#[test]
fn geometry_bbox_spans_all_rings() {
    // Outer [0..10] plus an extra polygon [20..30] -> bbox covers both.
    let main = vec![vec![
        [0.0, 0.0],
        [10.0, 0.0],
        [10.0, 10.0],
        [0.0, 10.0],
        [0.0, 0.0],
    ]];
    let extra = vec![vec![
        [20.0, 20.0],
        [30.0, 20.0],
        [30.0, 30.0],
        [20.0, 30.0],
        [20.0, 20.0],
    ]];
    let geom = PolygonGeometry {
        coordinates: main,
        extra_polygons: Some(vec![extra]),
        properties: None,
    };
    // [min_lng, min_lat, max_lng, max_lat]
    assert_eq!(geometry_bbox(&geom), Some([0.0, 0.0, 30.0, 30.0]));
    assert_eq!(
        geometry_bbox(&PolygonGeometry {
            coordinates: vec![],
            extra_polygons: None,
            properties: None
        }),
        None
    );
}

#[test]
fn in_bbox_edges_and_outside() {
    let bb = [0.0, 0.0, 10.0, 10.0]; // min_lng, min_lat, max_lng, max_lat
    assert!(in_bbox(5.0, 5.0, &bb));
    assert!(in_bbox(0.0, 0.0, &bb)); // corner inclusive
    assert!(in_bbox(10.0, 10.0, &bb));
    assert!(!in_bbox(-0.1, 5.0, &bb));
    assert!(!in_bbox(5.0, 10.1, &bb));
}

// The bbox reject must not change WHICH points a polygon selection returns. The
// tricky case is a point inside the bbox but outside the (concave) polygon: the
// broad-phase lets it through, the full crossing test must still exclude it.
#[test]
fn polygon_resolve_matches_full_test_with_bbox_reject() {
    // L-shaped (concave) polygon: covers bbox [0..10]x[0..10] but the top-right
    // quadrant (>5,>5) is carved out.
    let l_shape = vec![vec![
        [0.0, 0.0],
        [10.0, 0.0],
        [10.0, 5.0],
        [5.0, 5.0],
        [5.0, 10.0],
        [0.0, 10.0],
        [0.0, 0.0],
    ]];
    let geom = PolygonGeometry {
        coordinates: l_shape,
        extra_polygons: None,
        properties: None,
    };

    let adds = vec![
        loc(1, 1.0, 1.0),   // inside L  -> selected
        loc(2, 8.0, 8.0),   // inside bbox, in the carved-out notch -> NOT selected
        loc(3, 50.0, 50.0), // outside bbox -> rejected by broad-phase
        loc(4, 1.0, 8.0),   // inside L (left column) -> selected
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(
        &view,
        &Selector::Polygon {
            polygon: geom.clone(),
        },
    );
    assert!(ids.contains(&1));
    assert!(!ids.contains(&2)); // bbox would include it; full test must exclude
    assert!(!ids.contains(&3));
    assert!(ids.contains(&4));

    // Cross-check: resolve agrees with point_in_geometry applied directly.
    for l in &fx.adds {
        let want = point_in_geometry(l.lng, l.lat, &geom);
        assert_eq!(ids.contains(&l.id.get()), want, "mismatch for loc {}", l.id);
    }
}

// -----------------------------------------------------------------------
// Antimeridian
// -----------------------------------------------------------------------

#[test]
fn point_in_ring_across_antimeridian() {
    // Polygon spanning the antimeridian: 170E to 170W (i.e., 170 to -170)
    let ring = vec![
        [170.0, -10.0],
        [-170.0, -10.0],
        [-170.0, 10.0],
        [170.0, 10.0],
        [170.0, -10.0],
    ];
    assert!(point_in_ring(175.0, 0.0, &ring)); // inside, east side
    assert!(point_in_ring(-175.0, 0.0, &ring)); // inside, west side
    assert!(point_in_ring(180.0, 0.0, &ring)); // on the dateline
    assert!(!point_in_ring(160.0, 0.0, &ring)); // outside, well west
    assert!(!point_in_ring(-160.0, 0.0, &ring)); // outside, well east
    assert!(!point_in_ring(0.0, 0.0, &ring)); // outside, other side of world
}

#[test]
fn geometry_bbox_antimeridian() {
    let ring = vec![
        [170.0, -10.0],
        [-170.0, -10.0],
        [-170.0, 10.0],
        [170.0, 10.0],
        [170.0, -10.0],
    ];
    let geom = PolygonGeometry {
        coordinates: vec![ring],
        extra_polygons: None,
        properties: None,
    };
    let bb = geometry_bbox(&geom).unwrap();
    // After normalization: 170 and 190 (= -170 + 360)
    assert_eq!(bb[0], 170.0); // min_lng
    assert_eq!(bb[2], 190.0); // max_lng

    // in_bbox handles the normalized space transparently
    assert!(in_bbox(175.0, 0.0, &bb));
    assert!(in_bbox(-175.0, 0.0, &bb)); // negative lng auto-shifted
    assert!(!in_bbox(0.0, 0.0, &bb));
}

#[test]
fn prepared_geometry_matches_point_in_geometry() {
    // The prepared form (per-ring bbox + band index) must agree with the per-point
    // path everywhere, or polygon selections change under the optimization.
    let square =
        |x0: f64, y0: f64, x1: f64, y1: f64| vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
    let geoms = vec![
        // plain polygon
        PolygonGeometry {
            coordinates: vec![square(0.0, 0.0, 10.0, 10.0)],
            extra_polygons: None,
            properties: None,
        },
        // polygon with a hole
        PolygonGeometry {
            coordinates: vec![square(0.0, 0.0, 10.0, 10.0), square(4.0, 4.0, 6.0, 6.0)],
            extra_polygons: None,
            properties: None,
        },
        // antimeridian-crossing (wrapped coords)
        PolygonGeometry {
            coordinates: vec![vec![
                [170.0, -10.0],
                [-170.0, -10.0],
                [-170.0, 10.0],
                [170.0, 10.0],
                [170.0, -10.0],
            ]],
            extra_polygons: None,
            properties: None,
        },
        // antimeridian-crossing (unwrapped coords, lng > 180)
        PolygonGeometry {
            coordinates: vec![square(170.0, -10.0, 190.0, 10.0)],
            extra_polygons: None,
            properties: None,
        },
        // multipolygon: island near the origin + island past the dateline
        PolygonGeometry {
            coordinates: vec![square(0.0, 0.0, 10.0, 10.0)],
            extra_polygons: Some(vec![vec![square(175.0, -5.0, 185.0, 5.0)]]),
            properties: None,
        },
    ];
    for geom in &geoms {
        let prepared = geom.prepared();
        let mut lat = -20.0;
        while lat <= 20.0 {
            let mut lng = -180.0;
            while lng < 180.0 {
                assert_eq!(
                    prepared.contains(lng, lat),
                    point_in_geometry(lng, lat, geom),
                    "divergence at ({lng}, {lat})"
                );
                lng += 0.5;
            }
            lat += 0.5;
        }
    }
}

#[test]
fn polygon_resolve_across_antimeridian() {
    let ring = vec![
        [170.0, -10.0],
        [-170.0, -10.0],
        [-170.0, 10.0],
        [170.0, 10.0],
        [170.0, -10.0],
    ];
    let geom = PolygonGeometry {
        coordinates: vec![ring],
        extra_polygons: None,
        properties: None,
    };
    let adds = vec![
        loc(1, 5.0, 175.0),  // inside (east of dateline)
        loc(2, 5.0, -175.0), // inside (west of dateline)
        loc(3, 5.0, 0.0),    // outside (other side of world)
        loc(4, 5.0, 160.0),  // outside (west of polygon)
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Polygon { polygon: geom });
    assert!(ids.contains(&1));
    assert!(ids.contains(&2));
    assert!(!ids.contains(&3));
    assert!(!ids.contains(&4));
}

#[test]
fn point_in_ring_unwrapped_antimeridian() {
    // Rectangle-style unwrapped: east > 180 instead of negative
    let ring = vec![
        [170.0, -10.0],
        [190.0, -10.0],
        [190.0, 10.0],
        [170.0, 10.0],
        [170.0, -10.0],
    ];
    assert!(point_in_ring(175.0, 0.0, &ring));
    assert!(point_in_ring(-175.0, 0.0, &ring)); // = 185 after normalization
    assert!(!point_in_ring(0.0, 0.0, &ring));
    assert!(!point_in_ring(160.0, 0.0, &ring));
}

#[test]
fn polygon_resolve_unwrapped_antimeridian() {
    // Rectangle-mode coordinates: east=190 instead of -170
    let ring = vec![
        [170.0, -10.0],
        [190.0, -10.0],
        [190.0, 10.0],
        [170.0, 10.0],
        [170.0, -10.0],
    ];
    let geom = PolygonGeometry {
        coordinates: vec![ring],
        extra_polygons: None,
        properties: None,
    };
    let adds = vec![
        loc(1, 5.0, 175.0),  // inside
        loc(2, 5.0, -175.0), // inside (other side of IDL)
        loc(3, 5.0, 0.0),    // outside
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Polygon { polygon: geom });
    assert!(ids.contains(&1));
    assert!(ids.contains(&2));
    assert!(!ids.contains(&3));
}

/// A box `west` -> `east` with the mid-edge vertices the drawing tools densify in, so
/// no edge reaches 180° and the span survives `unwrap_ring`.
fn wide_box(west: f64, east: f64) -> Vec<[f64; 2]> {
    let mid = (west + east) / 2.0;
    vec![
        [west, 10.0],
        [mid, 10.0],
        [east, 10.0],
        [east, -10.0],
        [mid, -10.0],
        [west, -10.0],
        [west, 10.0],
    ]
}

#[test]
fn unwrap_ring_keeps_a_span_wider_than_180() {
    // 190° box drawn westward from 20. Normalized vertices alone can't tell it from the
    // 170° box on the other side of the seam, so the span has to survive untouched.
    let ring = wide_box(-170.0, 20.0);
    let unwrapped = unwrap_ring(&ring);
    assert_eq!(&*unwrapped, &ring[..]);
}

#[test]
fn point_in_ring_wide_box_selects_the_drawn_side() {
    let ring = wide_box(-170.0, 20.0);
    assert!(point_in_ring(0.0, 0.0, &ring));
    assert!(point_in_ring(-100.0, 0.0, &ring));
    assert!(point_in_ring(-169.0, 0.0, &ring));
    assert!(!point_in_ring(100.0, 0.0, &ring));
    assert!(!point_in_ring(-175.0, 0.0, &ring));
    assert!(!point_in_ring(170.0, 0.0, &ring));
}

#[test]
fn point_in_ring_across_both_meridians() {
    // 195° box running east from 170: over the antimeridian and on past Greenwich.
    // Shifting to [0, 360) used to only move the seam, tearing this one at lng 0.
    let ring = wide_box(170.0, 365.0);
    assert!(point_in_ring(180.0, 0.0, &ring));
    assert!(point_in_ring(-90.0, 0.0, &ring));
    assert!(point_in_ring(0.0, 0.0, &ring));
    assert!(point_in_ring(3.0, 0.0, &ring));
    assert!(!point_in_ring(30.0, 0.0, &ring));
    assert!(!point_in_ring(100.0, 0.0, &ring));
}

#[test]
fn polygon_resolve_wide_box() {
    // End-to-end through geometry_bbox + in_bbox + the prepared form, which is where a
    // broad-phase in the wrong frame would silently reject the whole selection.
    let geom = PolygonGeometry {
        coordinates: vec![wide_box(-170.0, 20.0)],
        extra_polygons: None,
        properties: None,
    };
    let adds = vec![
        loc(1, 5.0, 0.0),    // inside
        loc(2, 5.0, -100.0), // inside
        loc(3, 5.0, 100.0),  // outside, the short way round
        loc(4, 5.0, -175.0), // outside, just past the western edge
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Polygon { polygon: geom });
    assert!(ids.contains(&1));
    assert!(ids.contains(&2));
    assert!(!ids.contains(&3));
    assert!(!ids.contains(&4));
}

#[test]
fn geometry_bbox_merges_straddling_parts_into_one_frame() {
    // One part unwrapped past 180, the other still negative. Read in their own frames
    // the box would span the globe and reject nothing.
    let geom = PolygonGeometry {
        coordinates: vec![vec![
            [170.0, -10.0],
            [190.0, -10.0],
            [190.0, 10.0],
            [170.0, 10.0],
            [170.0, -10.0],
        ]],
        extra_polygons: Some(vec![vec![vec![
            [-175.0, -5.0],
            [-172.0, -5.0],
            [-172.0, 5.0],
            [-175.0, 5.0],
            [-175.0, -5.0],
        ]]]),
        properties: None,
    };
    let bb = geometry_bbox(&geom).unwrap();
    assert_eq!([bb[0], bb[2]], [170.0, 190.0]);
    assert!(in_bbox(-174.0, 0.0, &bb));
    assert!(!in_bbox(0.0, 0.0, &bb));
    assert!(!in_bbox(160.0, 0.0, &bb));
}

// -----------------------------------------------------------------------
// compare_filter
// -----------------------------------------------------------------------

#[test]
fn filter_eq_string() {
    assert!(compare_filter(
        &serde_json::json!("BR"),
        &FilterOp::Eq {
            value: serde_json::json!("BR")
        }
    ));
    assert!(!compare_filter(
        &serde_json::json!("US"),
        &FilterOp::Eq {
            value: serde_json::json!("BR")
        }
    ));
}

#[test]
fn filter_neq() {
    assert!(compare_filter(
        &serde_json::json!("US"),
        &FilterOp::Neq {
            value: serde_json::json!("BR")
        }
    ));
    assert!(!compare_filter(
        &serde_json::json!("BR"),
        &FilterOp::Neq {
            value: serde_json::json!("BR")
        }
    ));
}

#[test]
fn filter_gt_numeric() {
    assert!(compare_filter(
        &serde_json::json!(100),
        &FilterOp::Gt {
            value: serde_json::json!(50),
            tz_local: false
        }
    ));
    assert!(!compare_filter(
        &serde_json::json!(50),
        &FilterOp::Gt {
            value: serde_json::json!(100),
            tz_local: false
        }
    ));
}

#[test]
fn filter_between() {
    assert!(compare_filter(
        &serde_json::json!(500),
        &FilterOp::Between {
            lo: serde_json::json!(100),
            hi: serde_json::json!(1000),
            tz_local: false
        }
    ));
    assert!(!compare_filter(
        &serde_json::json!(50),
        &FilterOp::Between {
            lo: serde_json::json!(100),
            hi: serde_json::json!(1000),
            tz_local: false
        }
    ));
}

#[test]
fn filter_between_anyyear_normal_range() {
    // April 15 2023 00:00 UTC = 1681516800
    let apr15 = serde_json::json!(1681516800.0);
    // May 1 2021 00:00 UTC = 1619827200
    let may1 = serde_json::json!(1619827200.0);
    // June 10 2020 00:00 UTC = 1591747200
    let jun10 = serde_json::json!(1591747200.0);

    let lo = "04-15".to_string();
    let hi = "05-15".to_string();

    assert!(compare_filter(
        &apr15,
        &FilterOp::BetweenAnyyear {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
    assert!(compare_filter(
        &may1,
        &FilterOp::BetweenAnyyear {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
    assert!(!compare_filter(
        &jun10,
        &FilterOp::BetweenAnyyear {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
}

#[test]
fn filter_between_anyyear_wrapping_range() {
    // Dec 1 2022 00:00 UTC = 1669852800
    let dec1 = serde_json::json!(1669852800.0);
    // Jan 15 2023 00:00 UTC = 1673740800
    let jan15 = serde_json::json!(1673740800.0);
    // July 4 2021 00:00 UTC = 1625356800
    let jul4 = serde_json::json!(1625356800.0);

    let lo = "11-15".to_string();
    let hi = "02-15".to_string();

    assert!(compare_filter(
        &dec1,
        &FilterOp::BetweenAnyyear {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
    assert!(compare_filter(
        &jan15,
        &FilterOp::BetweenAnyyear {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
    assert!(!compare_filter(
        &jul4,
        &FilterOp::BetweenAnyyear {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
}

#[test]
fn filter_between_anyyear_string_field() {
    let ym = serde_json::json!("2023-04");
    let lo = "03-01".to_string();
    let hi = "05-01".to_string();
    assert!(compare_filter(
        &ym,
        &FilterOp::BetweenAnyyear {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));

    let ym_out = serde_json::json!("2023-07");
    assert!(!compare_filter(
        &ym_out,
        &FilterOp::BetweenAnyyear {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
}

#[test]
fn filter_between_anytime_normal_range() {
    // 2023-04-15 14:30 UTC = 1681567800
    let ts_1430 = serde_json::json!(1681567800.0);
    // 2021-05-01 08:00 UTC = 1619856000
    let ts_0800 = serde_json::json!(1619856000.0);
    // 2020-06-10 22:00 UTC = 1591826400
    let ts_2200 = serde_json::json!(1591826400.0);

    let lo = "08:00".to_string();
    let hi = "15:00".to_string();

    assert!(compare_filter(
        &ts_1430,
        &FilterOp::BetweenAnytime {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
    assert!(compare_filter(
        &ts_0800,
        &FilterOp::BetweenAnytime {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
    assert!(!compare_filter(
        &ts_2200,
        &FilterOp::BetweenAnytime {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
}

#[test]
fn filter_between_anytime_wrapping_range() {
    // 2023-01-01 23:00 UTC = 1672614000
    let ts_2300 = serde_json::json!(1672614000.0);
    // 2023-01-01 02:00 UTC = 1672538400
    let ts_0200 = serde_json::json!(1672538400.0);
    // 2023-01-01 12:00 UTC = 1672574400
    let ts_1200 = serde_json::json!(1672574400.0);

    let lo = "22:00".to_string();
    let hi = "06:00".to_string();

    assert!(compare_filter(
        &ts_2300,
        &FilterOp::BetweenAnytime {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
    assert!(compare_filter(
        &ts_0200,
        &FilterOp::BetweenAnytime {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
    assert!(!compare_filter(
        &ts_1200,
        &FilterOp::BetweenAnytime {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
}

#[test]
fn filter_between_anytime_string_field_returns_false() {
    let ym = serde_json::json!("2023-04");
    let lo = "08:00".to_string();
    let hi = "15:00".to_string();
    assert!(!compare_filter(
        &ym,
        &FilterOp::BetweenAnytime {
            lo: lo.clone(),
            hi: hi.clone(),
            tz_local: false
        }
    ));
}

#[test]
fn filter_has_nothas() {
    assert!(compare_filter(
        &serde_json::json!("anything"),
        &FilterOp::Has
    ));
    assert!(!compare_filter(
        &serde_json::json!("anything"),
        &FilterOp::Nothas
    ));
}

#[test]
fn val_eq_same_type() {
    assert!(val_eq(&serde_json::json!("BR"), &serde_json::json!("BR")));
    assert!(val_eq(&serde_json::json!(42), &serde_json::json!(42)));
    assert!(!val_eq(&serde_json::json!("a"), &serde_json::json!("b")));
}

#[test]
fn val_eq_cross_type() {
    // number vs string
    assert!(val_eq(&serde_json::json!(2), &serde_json::json!("2")));
    assert!(val_eq(&serde_json::json!("2"), &serde_json::json!(2)));
    assert!(val_eq(&serde_json::json!(10), &serde_json::json!("10")));
    assert!(!val_eq(&serde_json::json!(2), &serde_json::json!("3")));
    // float vs int
    assert!(val_eq(&serde_json::json!(2.0), &serde_json::json!(2)));
    assert!(val_eq(&serde_json::json!(100), &serde_json::json!(100.0)));
    // float vs string
    assert!(val_eq(&serde_json::json!(3.5), &serde_json::json!("3.5")));
    // bool never equals number/string
    assert!(!val_eq(&serde_json::json!(true), &serde_json::json!(1)));
    assert!(!val_eq(
        &serde_json::json!(true),
        &serde_json::json!("true")
    ));
    // null
    assert!(val_eq(&serde_json::json!(null), &serde_json::json!(null)));
    assert!(!val_eq(&serde_json::json!(null), &serde_json::json!(0)));
    assert!(!val_eq(&serde_json::json!(null), &serde_json::json!("")));
}

// -----------------------------------------------------------------------
// resolve with LocView (overlay adds only, no batch)
// -----------------------------------------------------------------------

#[test]
fn resolve_everything() {
    let adds = vec![loc(1, 10.0, 20.0), loc(2, 30.0, 40.0)];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Everything);
    assert_eq!(ids.len(), 2);
}

#[test]
fn resolve_tag_on_adds() {
    let mut l1 = loc(1, 0.0, 0.0);
    l1.tags = tag_ids([10]);
    let l2 = loc(2, 0.0, 0.0);
    let adds = vec![l1, l2];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::tag(10));
    assert_eq!(ids, vec![1]);
}

#[test]
fn resolve_untagged() {
    let mut l1 = loc(1, 0.0, 0.0);
    l1.tags = tag_ids([10]);
    let l2 = loc(2, 0.0, 0.0);
    let adds = vec![l1, l2];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::untagged());
    assert_eq!(ids, vec![2]);
}

// The built-in field vocabulary is one table. All three resolver paths (Location, Arrow
// columns, and the single-parse tz path) must cover exactly its keys: extras shadow every
// builtin key here, so a key missing from a path resolves to the sentinel instead.
#[test]
fn builtin_fields_resolve_on_every_path() {
    let mut l = loc(1, 12.0, 34.0);
    l.tags = tag_ids([10, 11]);
    l.modified_at = Some(99);
    let builtins: Vec<&str> = FieldRegistry::builtins()
        .iter()
        .filter(|(_, def)| def.builtin.is_some())
        .map(|(key, _)| key)
        .collect();
    let shadow: serde_json::Map<String, serde_json::Value> = builtins
        .iter()
        .map(|key| (key.to_string(), serde_json::json!("SHADOW")))
        .chain(iter::once((
            "timezone".to_string(),
            serde_json::json!("UTC"),
        )))
        .collect();
    l.extra = RawExtra::from_map(&shadow);

    let fx = Fx::batch(locations_to_batch(slice::from_ref(&l)));
    let view = fx.view();
    let base_row = RowRef {
        inner: RowInner::Base(&view, 0),
    };

    let sentinel = Some(serde_json::json!("SHADOW"));
    for key in builtins {
        assert_ne!(
            RowRef::from_loc(&l).resolve_field(key),
            sentinel,
            "{key} falls through to extras on the Location path"
        );
        assert_ne!(
            base_row.resolve_field(key),
            sentinel,
            "{key} falls through to extras on the Arrow path"
        );
        assert_ne!(
            base_row.resolve_field_and_tz(key).0,
            sentinel,
            "{key} falls through to extras on the tz path"
        );
    }

    // Non-builtin keys still come from extras on every path.
    assert!(FieldRegistry::builtins().get("timezone").is_none());
    let utc = Some(serde_json::json!("UTC"));
    assert_eq!(RowRef::from_loc(&l).resolve_field("timezone"), utc);
    assert_eq!(base_row.resolve_field("timezone"), utc);
    assert_eq!(base_row.resolve_field_and_tz("timezone").0, utc);
}

// tagCount is a virtual field: filtered through the Filter primitive, resolved as the
// length of the tag list. Counts every assigned tag (visibility is a display concern).
// Covers both row kinds: base-batch rows and overlay adds.
#[test]
fn resolve_filter_tag_count() {
    let b1 = loc(1, 0.0, 0.0); // base: 0 tags
    let mut b2 = loc(2, 0.0, 0.0);
    b2.tags = tag_ids([10, 11]); // base: 2 tags

    let mut a3 = loc(3, 0.0, 0.0);
    a3.tags = tag_ids([10, 11, 12]); // add: 3 tags
    let adds = vec![a3];
    let fx = Fx::base(&[b1, b2]).with_adds(adds);
    let view = fx.view();

    let eq2 = Selector::Filter {
        field: "tagCount".into(),
        test: FilterOp::Eq {
            value: serde_json::json!(2),
        },
    };
    assert_eq!(ids_of(&view, &eq2), vec![2]);

    let gt1 = Selector::Filter {
        field: "tagCount".into(),
        test: FilterOp::Gt {
            value: serde_json::json!(1),
            tz_local: false,
        },
    };
    assert_eq!(ids_of(&view, &gt1), vec![2, 3]);

    let eq0 = Selector::Filter {
        field: "tagCount".into(),
        test: FilterOp::Eq {
            value: serde_json::json!(0),
        },
    };
    assert_eq!(ids_of(&view, &eq0), vec![1]);
}

// Uncommitted resolves to overlay membership: committed base rows are excluded, while
// both overlay adds (new) and patched base rows (edited since commit) are included.
#[test]
fn resolve_uncommitted() {
    let b1 = loc(1, 0.0, 0.0); // committed, untouched
    let b2 = loc(2, 0.0, 0.0); // committed, will be patched
    let batch = locations_to_batch(&[b1, b2]);

    let mut p2 = loc(2, 1.0, 1.0); // edited -> uncommitted
    p2.heading = 90.0;
    let a3 = loc(3, 0.0, 0.0); // new add -> uncommitted
    let adds = vec![a3];
    let fx = Fx::batch(batch).with_adds(adds).with_patch(2, p2);
    let view = fx.view();

    assert_eq!(ids_of(&view, &Selector::Uncommitted), vec![2, 3]);
}

#[test]
fn resolve_reviewed_is_an_id_set_leaf_over_batch() {
    let locs = vec![
        loc(1, 0.0, 0.0),
        loc(2, 0.0, 0.0),
        loc(3, 0.0, 0.0),
        loc(4, 0.0, 0.0),
    ];
    let fx = Fx::base(&locs);
    let view = fx.view();
    let ids = ids_of(
        &view,
        &Selector::Reviewed {
            locations: loc_ids([2, 4]),
            session_id: "abc".into(),
            mode: ReviewMode::Reviewed,
        },
    );
    assert_eq!(ids, vec![2, 4]);
}

#[test]
fn resolve_reviewed_on_adds() {
    let adds = vec![loc(1, 0.0, 0.0), loc(2, 0.0, 0.0), loc(3, 0.0, 0.0)];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(
        &view,
        &Selector::Reviewed {
            locations: loc_ids([1, 3]),
            session_id: "s".into(),
            mode: ReviewMode::Unreviewed,
        },
    );
    assert_eq!(ids, vec![1, 3]);
}

// -----------------------------------------------------------------------
// Tag membership index (roaring fast-path) - must match the scan path exactly.
// -----------------------------------------------------------------------

// Build a batch of tagged locations + the matching tag index, so the indexed Tag
// leaf and the scan-path Tag leaf can be compared on identical data.
/// A batch plus the `tags` field index over it. There is no tag index any more: this is the
/// ordinary `array`-field index, built the way the store builds one.
fn tagged_batch_and_index(locs: &[Location]) -> (RecordBatch, FieldIndexes) {
    let batch = locations_to_batch(locs);
    let mut by_value: HashMap<String, IdSet<Location>> = HashMap::new();
    for l in locs {
        for &t in &l.tags {
            by_value
                .entry(index_key(&serde_json::json!(t)).unwrap())
                .or_default()
                .insert(l.id);
        }
    }
    let index = FieldIndex {
        projection: FieldProjection {
            field: "tags".into(),
            shape: IndexShape::Multi,
        },
        rows: locs.iter().map(|l| l.id).collect(),
        by_value,
    };
    (batch, HashMap::from([("tags".to_string(), index)]))
}

#[test]
fn tag_index_matches_scan_path() {
    let mut a = loc(1, 0.0, 0.0);
    a.tags = tag_ids([10, 20]);
    let mut b = loc(2, 0.0, 0.0);
    b.tags = tag_ids([20]);
    let mut c = loc(3, 0.0, 0.0);
    c.tags = tag_ids([10]);
    let locs = vec![a, b, c];
    let (batch, sets) = tagged_batch_and_index(&locs);
    let fx = Fx::batch(batch);
    let scan = fx.view();
    let idx = fx.view().indexed(&sets, None);

    for tag_id in [10u32, 20, 99] {
        let s = ids_of(&scan, &Selector::tag(tag_id));
        let i = ids_of(&idx, &Selector::tag(tag_id));
        assert_eq!(s, i, "tag {tag_id}: scan {s:?} != index {i:?}");
    }
    // sanity on the actual membership
    assert_eq!(ids_of(&idx, &Selector::tag(10)), vec![1, 3]);
}

/// The postings as the store maintains them: built over the effective live view,
/// overlay included, never over the base batch alone.
fn live_tag_index(view: &LocView) -> FieldIndexes {
    let mut by_value: HashMap<String, IdSet<Location>> = HashMap::new();
    for row in view.all().rows() {
        let id = row.id();
        for &t in row.tags() {
            by_value
                .entry(index_key(&serde_json::json!(t)).unwrap())
                .or_default()
                .insert(id);
        }
    }
    let index = FieldIndex {
        projection: FieldProjection {
            field: "tags".into(),
            shape: IndexShape::Multi,
        },
        rows: view.all().ids(),
        by_value,
    };
    HashMap::from([("tags".to_string(), index)])
}

#[test]
fn indexed_tag_filters_match_a_full_scan_after_mixed_overlay_changes() {
    let base: Vec<Location> = (1..=768)
        .map(|id| {
            let mut row = loc(id, id as f64 / 10.0, -(id as f64) / 10.0);
            row.tags = (0..3)
                .map(|offset| Id::new(((id * (offset + 7) + offset * 13) % 47) + 1))
                .collect();
            row
        })
        .collect();
    let mut replacement = loc(120, 12.0, -12.0);
    replacement.tags = tag_ids([2, 19, 44]);
    let mut added = loc(800, 80.0, -80.0);
    added.tags = tag_ids([2, 19]);
    let fx = Fx::base(&base)
        .with_dead([1, 17, 301, 768])
        .with_patch(120, replacement)
        .with_adds(vec![added]);
    let view = fx.view();
    let sets = live_tag_index(&view);
    let indexed = fx.view().indexed(&sets, None);

    for tag in 1..=50 {
        let selector = Selector::tag(tag);
        assert_eq!(
            ids_of(&indexed, &selector),
            ids_of(&view, &selector),
            "indexed postings diverged from scan for tag {tag}"
        );
    }
}
#[test]
fn tag_index_excludes_dead_includes_adds() {
    let mut a = loc(1, 0.0, 0.0);
    a.tags = tag_ids([10]);
    let mut b = loc(2, 0.0, 0.0);
    b.tags = tag_ids([10]);
    let (batch, _) = tagged_batch_and_index(&[a, b]);
    let mut add = loc(3, 0.0, 0.0);
    add.tags = tag_ids([10]); // overlay add carries the tag
    let fx = Fx::batch(batch).with_adds(vec![add]).with_dead([2]);
    let sets = live_tag_index(&fx.view());
    let idx = fx.view().indexed(&sets, None);
    // 2 is dead -> excluded; 3 is an overlay add -> included; 1 stays.
    assert_eq!(ids_of(&idx, &Selector::tag(10)), vec![1, 3]);
    assert_eq!(
        ids_of(&idx, &Selector::tag(10)),
        ids_of(&fx.view(), &Selector::tag(10))
    );
}

#[test]
fn tag_index_honors_patches() {
    // Base: loc 1 has tag 10, loc 2 has nothing.
    let mut a = loc(1, 0.0, 0.0);
    a.tags = tag_ids([10]);
    let b = loc(2, 0.0, 0.0);
    let (batch, _) = tagged_batch_and_index(&[a, b]);
    // Patch: loc 1 LOSES tag 10, loc 2 GAINS tag 10.
    let mut p1 = loc(1, 0.0, 0.0);
    p1.tags = vec![];
    let mut p2 = loc(2, 0.0, 0.0);
    p2.tags = tag_ids([10]);
    let fx = Fx::batch(batch).with_patch(1, p1).with_patch(2, p2);
    let sets = live_tag_index(&fx.view());
    let idx = fx.view().indexed(&sets, None);
    assert_eq!(ids_of(&idx, &Selector::tag(10)), vec![2]);
    assert_eq!(
        ids_of(&idx, &Selector::tag(10)),
        ids_of(&fx.view(), &Selector::tag(10))
    );
}

#[test]
fn tag_index_in_composite() {
    let mut a = loc(1, 0.0, 0.0);
    a.tags = tag_ids([10, 20]);
    let mut b = loc(2, 0.0, 0.0);
    b.tags = tag_ids([10]);
    let mut c = loc(3, 0.0, 0.0);
    c.tags = tag_ids([20]);
    let (batch, sets) = tagged_batch_and_index(&[a, b, c]);
    let fx = Fx::batch(batch);
    let idx = fx.view().indexed(&sets, None);

    let t10 = Selection {
        key: "t10".into(),
        color: Rgb([0, 0, 0]),
        selector: Selector::tag(10),
    };
    let t20 = Selection {
        key: "t20".into(),
        color: Rgb([0, 0, 0]),
        selector: Selector::tag(20),
    };
    // 10 AND 20 -> only loc 1
    let inter = ids_of(
        &idx,
        &Selector::Intersection {
            selections: vec![t10.clone(), t20.clone()],
        },
    );
    assert_eq!(inter, vec![1]);
    // 10 OR 20 -> all three
    let union = ids_of(
        &idx,
        &Selector::Union {
            selections: vec![t10, t20],
        },
    );
    assert_eq!(union, vec![1, 2, 3]);
}

#[test]
fn resolve_unpanned() {
    let l1 = loc(1, 0.0, 0.0); // heading = 0
    let mut l2 = loc(2, 0.0, 0.0);
    l2.heading = 90.0;
    let adds = vec![l1, l2];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::unpanned());
    assert_eq!(ids, vec![1]);
}

#[test]
fn resolve_panoids() {
    let mut pinned = loc(1, 0.0, 0.0);
    pinned.flags = LocationFlags::LOAD_AS_PANO_ID;
    pinned.pano_id = Some("AAA".into());
    let mut flag_only = loc(2, 0.0, 0.0);
    flag_only.flags = LocationFlags::LOAD_AS_PANO_ID;
    let mut id_only = loc(3, 0.0, 0.0);
    id_only.pano_id = Some("BBB".into());
    let bare = loc(4, 0.0, 0.0);
    for fx in [
        Fx::adds(vec![
            pinned.clone(),
            flag_only.clone(),
            id_only.clone(),
            bare.clone(),
        ]),
        Fx::base(&[pinned, flag_only, id_only, bare]),
    ] {
        let view = fx.view();
        assert_eq!(ids_of(&view, &Selector::pinned()), vec![1]);
        assert_eq!(ids_of(&view, &Selector::pinned().not()), vec![2, 3, 4]);
    }
}

#[test]
fn a_saved_flag_filter_written_as_one_resolves_after_normalizing() {
    let mut pinned = loc(1, 0.0, 0.0);
    pinned.flags = LocationFlags::LOAD_AS_PANO_ID;
    let bare = loc(2, 0.0, 0.0);
    let stored = r#"{"type":"Filter","field":"loadAsPanoId","test":{"op":"eq","value":1}}"#;
    let selector: Selector =
        serde_json::from_value(saved::modernize(serde_json::from_str(stored).unwrap())).unwrap();
    for fx in [
        Fx::adds(vec![pinned.clone(), bare.clone()]),
        Fx::base(&[pinned, bare]),
    ] {
        assert_eq!(ids_of(&fx.view(), &selector), vec![1]);
    }
}

#[test]
fn resolve_with_dead_batch_rows() {
    let locs = vec![loc(1, 10.0, 20.0), loc(2, 30.0, 40.0), loc(3, 50.0, 60.0)];
    let fx = Fx::base(&locs).with_dead([2]);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Everything);
    assert_eq!(ids.len(), 2);
    assert!(ids.contains(&1));
    assert!(ids.contains(&3));
    assert!(!ids.contains(&2));
}

#[test]
fn resolve_with_patched_tags() {
    let locs = vec![loc(1, 0.0, 0.0), loc(2, 0.0, 0.0)];
    let mut patched = loc(1, 0.0, 0.0);
    patched.tags = tag_ids([10]);
    let fx = Fx::base(&locs).with_patch(1, patched);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::tag(10));
    assert_eq!(ids, vec![1]);
}

// -----------------------------------------------------------------------
// Composite selections
// -----------------------------------------------------------------------

#[test]
fn resolve_intersection() {
    let mut l1 = loc(1, 0.0, 0.0);
    l1.tags = tag_ids([10]);
    l1.flags = LocationFlags::LOAD_AS_PANO_ID;
    l1.pano_id = Some("AAA".into());
    let mut l2 = loc(2, 0.0, 0.0);
    l2.tags = tag_ids([10]);
    let mut l3 = loc(3, 0.0, 0.0);
    l3.flags = LocationFlags::LOAD_AS_PANO_ID;
    l3.pano_id = Some("AAA".into());
    let adds = vec![l1, l2, l3];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let selector = Selector::Intersection {
        selections: vec![
            Selection {
                key: "a".into(),
                color: Rgb([0, 0, 0]),
                selector: Selector::tag(10),
            },
            Selection {
                key: "b".into(),
                color: Rgb([0, 0, 0]),
                selector: Selector::pinned(),
            },
        ],
    };
    let ids = ids_of(&view, &selector);
    assert_eq!(ids, vec![1]); // only l1 has both tag 10 and PanoId flag
}

#[test]
fn resolve_union() {
    let mut l1 = loc(1, 0.0, 0.0);
    l1.tags = tag_ids([10]);
    let mut l2 = loc(2, 0.0, 0.0);
    l2.flags = LocationFlags::LOAD_AS_PANO_ID;
    l2.pano_id = Some("AAA".into());
    let l3 = loc(3, 0.0, 0.0);
    let adds = vec![l1, l2, l3];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let selector = Selector::Union {
        selections: vec![
            Selection {
                key: "a".into(),
                color: Rgb([0, 0, 0]),
                selector: Selector::tag(10),
            },
            Selection {
                key: "b".into(),
                color: Rgb([0, 0, 0]),
                selector: Selector::pinned(),
            },
        ],
    };
    let ids = ids_of(&view, &selector);
    assert_eq!(ids.len(), 2);
    assert!(ids.contains(&1));
    assert!(ids.contains(&2));
}

#[test]
fn resolve_invert() {
    let mut l1 = loc(1, 0.0, 0.0);
    l1.flags = LocationFlags::LOAD_AS_PANO_ID;
    l1.pano_id = Some("AAA".into());
    let l2 = loc(2, 0.0, 0.0);
    let l3 = loc(3, 0.0, 0.0);
    let adds = vec![l1, l2, l3];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let selector = Selector::Invert {
        selections: vec![Selection {
            key: "a".into(),
            color: Rgb([0, 0, 0]),
            selector: Selector::pinned(),
        }],
    };
    let ids = ids_of(&view, &selector);
    assert_eq!(ids.len(), 2);
    assert!(ids.contains(&2));
    assert!(ids.contains(&3));
}

// -----------------------------------------------------------------------
// Per-node counts (resolve_node_counts)
// -----------------------------------------------------------------------

// Counts must cover every node - the composite AND its nested children, keyed by key.
#[test]
fn node_counts_cover_nested_children() {
    let mut l1 = loc(1, 0.0, 0.0);
    l1.tags = tag_ids([10, 20]);
    let mut l2 = loc(2, 0.0, 0.0);
    l2.tags = tag_ids([10]);
    let mut l3 = loc(3, 0.0, 0.0);
    l3.tags = tag_ids([20]);
    let adds = vec![l1, l2, l3];
    let fx = Fx::adds(adds);
    let view = fx.view();

    let tree = vec![Selection {
        key: "root".into(),
        color: Rgb([0, 0, 0]),
        selector: Selector::Intersection {
            selections: vec![
                Selection {
                    key: "a".into(),
                    color: Rgb([0, 0, 0]),
                    selector: Selector::tag(10),
                },
                Selection {
                    key: "b".into(),
                    color: Rgb([0, 0, 0]),
                    selector: Selector::tag(20),
                },
            ],
        },
    }];

    let counts = view.resolve_forest(&tree).1;
    assert_eq!(counts.get("a"), Some(&2)); // tag 10: l1, l2
    assert_eq!(counts.get("b"), Some(&2)); // tag 20: l1, l3
    assert_eq!(counts.get("root"), Some(&1)); // intersection: only l1 has both
}

// Invert's count is the global complement (universe - inner), not parent-relative.
#[test]
fn node_counts_invert_is_global_complement() {
    let mut l1 = loc(1, 0.0, 0.0);
    l1.tags = tag_ids([10]);
    let l2 = loc(2, 0.0, 0.0);
    let l3 = loc(3, 0.0, 0.0);
    let adds = vec![l1, l2, l3];
    let fx = Fx::adds(adds);
    let view = fx.view();

    let tree = vec![Selection {
        key: "inv".into(),
        color: Rgb([0, 0, 0]),
        selector: Selector::Invert {
            selections: vec![Selection {
                key: "t".into(),
                color: Rgb([0, 0, 0]),
                selector: Selector::tag(10),
            }],
        },
    }];

    let counts = view.resolve_forest(&tree).1;
    assert_eq!(counts.get("t"), Some(&1)); // tag 10: l1
    assert_eq!(counts.get("inv"), Some(&2)); // NOT tag 10: l2, l3 (universe of 3 minus 1)
}

// The single-pass forest must produce exactly what per-selection resolve does -
// same top-level sets, same count for every node key.
#[test]
fn resolve_forest_matches_individual_resolve() {
    let mut l1 = loc(1, 0.0, 0.0);
    l1.tags = tag_ids([10, 20]);
    let mut l2 = loc(2, 0.0, 0.0);
    l2.tags = tag_ids([10]);
    let mut l3 = loc(3, 5.0, 5.0);
    l3.tags = tag_ids([20]);
    let l4 = loc(4, 5.0, 5.0);
    let adds = vec![l1, l2, l3, l4];
    let fx = Fx::adds(adds);
    let view = fx.view();

    let sels = vec![
        Selection {
            key: "t10".into(),
            color: Rgb([0, 0, 0]),
            selector: Selector::tag(10),
        },
        Selection {
            key: "inv".into(),
            color: Rgb([0, 0, 0]),
            selector: Selector::Invert {
                selections: vec![Selection {
                    key: "u".into(),
                    color: Rgb([0, 0, 0]),
                    selector: Selector::Union {
                        selections: vec![
                            Selection {
                                key: "a".into(),
                                color: Rgb([0, 0, 0]),
                                selector: Selector::tag(10),
                            },
                            Selection {
                                key: "b".into(),
                                color: Rgb([0, 0, 0]),
                                selector: Selector::tag(20),
                            },
                        ],
                    },
                }],
            },
        },
        Selection {
            key: "none".into(),
            color: Rgb([0, 0, 0]),
            selector: Selector::untagged(),
        },
    ];

    let (sets, counts) = view.resolve_forest(&sels);
    assert_eq!(sets.len(), sels.len());
    for (i, sel) in sels.iter().enumerate() {
        assert_eq!(
            sets[i],
            view.all().resolve(&sel.selector),
            "set mismatch for {}",
            sel.key
        );
    }
    for key in ["t10", "inv", "u", "a", "b", "none"] {
        assert!(counts.contains_key(key), "missing count for {key}");
    }
    assert_eq!(counts.get("t10"), Some(&2));
    assert_eq!(counts.get("u"), Some(&3)); // union of tag10 {1,2} and tag20 {1,3}
    assert_eq!(counts.get("inv"), Some(&1)); // universe {1..4} minus union {1,2,3}
    assert_eq!(counts.get("none"), Some(&1)); // l4
}

// -----------------------------------------------------------------------
// Duplicates
// -----------------------------------------------------------------------

#[test]
fn duplicates_finds_nearby() {
    let adds = vec![
        loc(1, 51.5000, -0.1000),
        loc(2, 51.5000, -0.1000), // exact same
        loc(3, 0.0, 0.0),         // far away
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Duplicates { distance: 1.0 });
    assert!(ids.contains(&1));
    assert!(ids.contains(&2));
    assert!(!ids.contains(&3));
}

// Chain A~B~C at ~1.1m steps, 2m threshold, A-C out of range: every point with a
// within-distance neighbour is a duplicate. C's only witness pair (B, C) fires from
// anchor B, so B must not be skipped just because an earlier anchor grouped it.
#[test]
fn duplicates_chain_marks_all_members() {
    let adds = vec![
        loc(1, 0.00000, 0.0),
        loc(2, 0.00001, 0.0),
        loc(3, 0.00002, 0.0),
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Duplicates { distance: 2.0 });
    assert_eq!(ids, vec![1, 2, 3]);
}

// The Duplicates selection and the merge dialog's groups are two views of the same
// relation: "has a neighbour within d" == "member of a component of size >= 2".
#[test]
fn duplicates_bitmask_matches_flattened_groups() {
    let adds = vec![
        // chain of three
        loc(1, 0.00000, 0.0),
        loc(2, 0.00001, 0.0),
        loc(3, 0.00002, 0.0),
        // tight pair
        loc(4, 10.0, 10.0),
        loc(5, 10.000005, 10.0),
        // singletons
        loc(6, 20.0, 20.0),
        loc(7, -30.0, 40.0),
        // coincident stack
        loc(8, 50.0, 50.0),
        loc(9, 50.0, 50.0),
        loc(10, 50.0, 50.0),
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    for d in [0.5, 2.0, 25.0] {
        let selected = ids_of(&view, &Selector::Duplicates { distance: d });
        let mut grouped: Vec<u32> = view
            .all()
            .duplicate_groups(d)
            .into_iter()
            .flatten()
            .map(Id::get)
            .collect();
        grouped.sort_unstable();
        assert_eq!(selected, grouped, "bitmask != groups at d={d}");
    }
}

// The grid broad-phase must not miss longitude-separated pairs at high latitude.
// Oracle: brute-force nearest-neighbor haversine, with a 0.5m dead band around the
// threshold so equirect-vs-haversine rounding on borderline pairs can't flake the assert.
#[test]
fn duplicates_match_brute_force_at_high_latitude() {
    let mut rng = fastrand::Rng::with_seed(42);
    for &lat0 in &[70.0f64, 78.0] {
        let adds: Vec<Location> = (0..300)
            .map(|i| {
                let lat = lat0 + (rng.f64() - 0.5) * 0.01;
                let lng = 20.0 + (rng.f64() - 0.5) * 0.05;
                loc(i + 1, lat, lng)
            })
            .collect();
        let d = 100.0;
        let fx = Fx::adds(adds);
        let ids: HashSet<u32> = ids_of(&fx.view(), &Selector::Duplicates { distance: d })
            .into_iter()
            .collect();
        for a in &fx.adds {
            let nn = fx
                .adds
                .iter()
                .filter(|b| b.id != a.id)
                .map(|b| haversine_m(a.lat, a.lng, b.lat, b.lng))
                .fold(f64::INFINITY, f64::min);
            if nn <= d - 0.5 {
                assert!(
                    ids.contains(&a.id.get()),
                    "missed dup id {} at lat0={} (nn={nn:.1}m)",
                    a.id,
                    lat0
                );
            } else if nn >= d + 0.5 {
                assert!(
                    !ids.contains(&a.id.get()),
                    "false dup id {} at lat0={} (nn={nn:.1}m)",
                    a.id,
                    lat0
                );
            }
        }
    }
}

// Pairs straddling the antimeridian are real neighbors (~106m here) and must be
// detected; the third point is ~1km away on the same side and must not be.
#[test]
fn duplicates_detected_across_antimeridian() {
    let fx = Fx::adds(vec![
        loc(1, -17.8, 179.9995),
        loc(2, -17.8, -179.9995),
        loc(3, -17.8, 179.99),
    ]);
    let ids = ids_of(&fx.view(), &Selector::Duplicates { distance: 150.0 });
    assert_eq!(ids, vec![1, 2]);
}

// Dense cluster: every member of a same-cell stack is a duplicate at d > 0.
#[test]
fn duplicates_dense_cluster_marks_every_member() {
    let adds: Vec<Location> = (0..50).map(|i| loc(i + 1, 12.0, 34.0)).collect();
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Duplicates { distance: 5.0 });
    assert_eq!(ids.len(), 50);
}

// distance == 0 means exact-coordinate duplicates. Must not overflow (debug) and must
// match only locations at the identical coordinate. (#69)
#[test]
fn duplicates_zero_distance_is_exact_match() {
    let adds = vec![
        loc(1, 51.5000, -0.1000),
        loc(2, 51.5000, -0.1000), // exact same -> dup of 1
        loc(3, 51.5000, -0.1001), // 1 m off -> not a 0 m dup
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Duplicates { distance: 0.0 });
    assert!(ids.contains(&1));
    assert!(ids.contains(&2));
    assert!(!ids.contains(&3));
}

// A non-finite coordinate floors to i32::MAX; the neighbor key must not overflow.
#[test]
fn duplicates_non_finite_coord_does_not_overflow() {
    let adds = vec![
        loc(1, 51.5, -0.1),
        loc(2, 51.5, -0.1),
        loc(3, f64::INFINITY, 0.0),
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Duplicates { distance: 10.0 });
    assert!(ids.contains(&1));
    assert!(ids.contains(&2));
    assert!(!ids.contains(&3));
}

// 0.00001 deg latitude ~= 1.11 m. Three points spaced one step apart chain pairwise
// (1-2, 2-3) but 1-3 (~2.22 m) exceeds a 2 m threshold: only transitivity unites them.
#[test]
fn duplicate_groups_are_transitive() {
    let adds = vec![
        loc(1, 0.00000, 0.0),
        loc(2, 0.00001, 0.0),
        loc(3, 0.00002, 0.0),
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let groups = view.all().duplicate_groups(2.0);
    assert_eq!(groups, vec![loc_ids([1, 2, 3])]);
}

#[test]
fn duplicate_groups_separate_clusters_and_drop_singletons() {
    let adds = vec![
        loc(1, 0.00000, 0.0),
        loc(2, 0.00001, 0.0), // with 1
        loc(4, 0.50000, 0.0),
        loc(5, 0.50001, 0.0), // with 4
        loc(6, 0.80000, 0.0), // alone -> excluded
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let groups = view.all().duplicate_groups(2.0);
    assert_eq!(groups, vec![loc_ids([1, 2]), loc_ids([4, 5])]);
}

#[test]
fn duplicate_groups_empty_when_all_far() {
    let adds = vec![loc(1, 0.0, 0.0), loc(2, 0.5, 0.0), loc(3, 1.0, 0.0)];
    let fx = Fx::adds(adds);
    let view = fx.view();
    assert!(view.all().duplicate_groups(2.0).is_empty());
}

// -----------------------------------------------------------------------
// prune_duplicates
// -----------------------------------------------------------------------

fn default_score() -> field_expr::Expr {
    parse_duplicate_score(None, &Names::builtins()).expect("default expression parses")
}

// <= 25m relevance mode: the best-scored location in a cluster survives.
#[test]
fn prune_relevance_keeps_highest_score() {
    let mut best = loc(1, 0.00000, 0.0);
    best.pano_id = Some("p".into());
    best.tags = tag_ids([7]);
    let locs = vec![best, loc(2, 0.00001, 0.0), loc(3, 0.00002, 0.0)];
    let mut removed = prune_duplicates(&locs, 10.0, &default_score());
    removed.sort_unstable();
    assert_eq!(removed, loc_ids([2, 3]));
}

// Score tie: the oldest location survives.
#[test]
fn prune_relevance_tie_keeps_oldest() {
    let mut old = loc(1, 0.00000, 0.0);
    old.created_at = 100;
    let mut new = loc(2, 0.00001, 0.0);
    new.created_at = 200;
    let removed = prune_duplicates(&[new, old], 10.0, &default_score());
    assert_eq!(removed, loc_ids([2]));
}

// Chain at ~1.1m steps with 2m threshold: clusters are radius-based, not transitive.
// Anchor 1's cluster {1,2} keeps 1; then 3 is alone (2 pruned) -> 3 survives too.
#[test]
fn prune_relevance_is_radius_scoped_not_transitive() {
    let locs = vec![
        loc(1, 0.00000, 0.0),
        loc(2, 0.00001, 0.0),
        loc(3, 0.00002, 0.0),
    ];
    let removed = prune_duplicates(&locs, 2.0, &default_score());
    assert_eq!(removed, loc_ids([2]));
}

// > 25m thinning mode: the chain's hub (most neighbours) goes first, endpoints survive.
// 0.0003 deg ~= 33m; threshold 40m links 1-2 and 2-3 but not 1-3 (~66m).
#[test]
fn prune_thinning_drops_hub_keeps_endpoints() {
    let locs = vec![
        loc(1, 0.0000, 0.0),
        loc(2, 0.0003, 0.0),
        loc(3, 0.0006, 0.0),
    ];
    let removed = prune_duplicates(&locs, 40.0, &default_score());
    assert_eq!(removed, loc_ids([2]));
}

// Thinning invariant: no two survivors remain within the distance.
#[test]
fn prune_thinning_no_survivors_in_range() {
    let mut locs = Vec::new();
    for i in 0..12u32 {
        locs.push(loc(i + 1, 0.0003 * f64::from(i), 0.0)); // ~33m spacing
    }
    let removed = prune_duplicates(&locs, 40.0, &default_score());
    let removed_set: HashSet<u32> = removed.iter().copied().map(Id::get).collect();
    let survivors: Vec<&Location> = locs
        .iter()
        .filter(|l| !removed_set.contains(&l.id.get()))
        .collect();
    assert!(survivors.len() >= 2);
    for a in 0..survivors.len() {
        for b in (a + 1)..survivors.len() {
            let d = haversine_m(
                survivors[a].lat,
                survivors[a].lng,
                survivors[b].lat,
                survivors[b].lng,
            );
            assert!(
                d > 40.0,
                "survivors {} and {} are {}m apart",
                survivors[a].id,
                survivors[b].id,
                d
            );
        }
    }
}

// -----------------------------------------------------------------------
// Filter on adds
// -----------------------------------------------------------------------

#[test]
fn extra_filter_eq_on_adds() {
    let mut l1 = loc(1, 0.0, 0.0);
    l1.extra = Some(serde_json::from_str(r#"{"country":"BR"}"#).unwrap());
    let mut l2 = loc(2, 0.0, 0.0);
    l2.extra = Some(serde_json::from_str(r#"{"country":"US"}"#).unwrap());
    let adds = vec![l1, l2];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(
        &view,
        &Selector::Filter {
            field: "country".into(),
            test: FilterOp::Eq {
                value: serde_json::json!("BR"),
            },
        },
    );
    assert_eq!(ids, vec![1]);
}

// Base-batch extras go through the byte-scan path (no full JSON parse per row):
// top-level keys resolve; the same key nested inside another value must not.
#[test]
fn extra_filter_scans_base_batch_top_level_only() {
    let mut l1 = loc(1, 0.0, 0.0);
    l1.extra =
        Some(serde_json::from_str(r#"{"alt":100,"note":"a\"b}","wrap":{"alt":999}}"#).unwrap());
    let mut l2 = loc(2, 0.0, 0.0);
    l2.extra = Some(serde_json::from_str(r#"{"wrap":{"alt":100}}"#).unwrap());
    let fx = Fx::base(&[l1, l2]);
    let view = fx.view();

    let filter = |field: &str, test: FilterOp| Selector::Filter {
        field: field.into(),
        test,
    };
    // l1 matches on its top-level alt; l2's nested alt must not count.
    assert_eq!(
        ids_of(
            &view,
            &filter(
                "alt",
                FilterOp::Eq {
                    value: serde_json::json!(100)
                }
            )
        ),
        vec![1]
    );
    assert_eq!(ids_of(&view, &filter("alt", FilterOp::Has)), vec![1]);
    // Escaped quote and brace inside a string value must not derail the scan.
    assert_eq!(
        ids_of(
            &view,
            &filter(
                "note",
                FilterOp::Eq {
                    value: serde_json::json!("a\"b}")
                }
            )
        ),
        vec![1]
    );
}

// Absence has one meaning on both read paths: a key that is not there and a key holding
// JSON null. Only `nothas` matches an absent field; `neq` needs a value to differ from.
#[test]
fn an_absent_field_matches_only_nothas() {
    let mut nulled = loc(1, 0.0, 0.0);
    nulled.extra = Some(serde_json::from_str(r#"{"alt":null}"#).unwrap());
    let mut valued = loc(2, 0.0, 0.0);
    valued.extra = Some(serde_json::from_str(r#"{"alt":5}"#).unwrap());
    let mut added = loc(3, 0.0, 0.0);
    added.extra = Some(serde_json::from_str(r#"{"alt":null}"#).unwrap());
    let fx = Fx::base(&[nulled, valued]).with_adds(vec![added]);
    let view = fx.view();
    let filter = |field: &str, test: FilterOp| Selector::Filter {
        field: field.into(),
        test,
    };

    assert_eq!(ids_of(&view, &filter("alt", FilterOp::Has)), vec![2]);
    assert_eq!(ids_of(&view, &filter("alt", FilterOp::Nothas)), vec![1, 3]);
    assert_eq!(
        ids_of(
            &view,
            &filter(
                "alt",
                FilterOp::Neq {
                    value: serde_json::json!(6)
                }
            )
        ),
        vec![2]
    );
    assert_eq!(
        ids_of(
            &view,
            &filter(
                "alt",
                FilterOp::Eq {
                    value: serde_json::json!(5)
                }
            )
        ),
        vec![2]
    );
    assert_eq!(
        ids_of(&view, &filter("gone", FilterOp::Nothas)),
        vec![1, 2, 3]
    );
    assert_eq!(
        ids_of(
            &view,
            &filter(
                "gone",
                FilterOp::Neq {
                    value: serde_json::json!(1)
                }
            )
        ),
        Vec::<u32>::new()
    );
}

// A field whose name arrived ASCII-escaped (`"café"`) is canonicalized on ingest,
// so filtering it by name matches instead of silently returning nothing.
#[test]
fn extra_filter_matches_ascii_escaped_field_name() {
    let bs = '\\';
    let mut l1 = loc(1, 0.0, 0.0);
    l1.extra = RawExtra::from_string(format!("{{\"caf{bs}u00e9\":\"noir\"}}"));
    let fx = Fx::batch(locations_to_batch(&[l1]));
    let view = fx.view();

    assert_eq!(
        ids_of(
            &view,
            &Selector::Filter {
                field: "café".into(),
                test: FilterOp::Eq {
                    value: serde_json::json!("noir")
                },
            }
        ),
        vec![1]
    );
}

// -----------------------------------------------------------------------
// tz_local filters: bucket each location's absolute `datetime` into its own
// timezone before comparing. Same instant, different zones -> different days.
// -----------------------------------------------------------------------

fn tz_fixture() -> Vec<Location> {
    // 2020-03-01 00:00:00 UTC. In Tokyo that's Mar 1 09:00; in New York Feb 29 19:00.
    let ts = 1583020800u64;
    let mut tokyo = loc(1, 0.0, 0.0);
    tokyo.extra =
        RawExtra::from_value(&serde_json::json!({ "datetime": ts, "timezone": "Asia/Tokyo" }));
    let mut newyork = loc(2, 0.0, 0.0);
    newyork.extra = RawExtra::from_value(
        &serde_json::json!({ "datetime": ts, "timezone": "America/New_York" }),
    );
    let mut no_tz = loc(3, 0.0, 0.0);
    no_tz.extra = RawExtra::from_value(&serde_json::json!({ "datetime": ts }));
    vec![tokyo, newyork, no_tz]
}

#[test]
fn filter_tz_local_between_buckets_per_timezone() {
    let adds = tz_fixture();
    let fx = Fx::adds(adds);
    let view = fx.view();

    // Filter "all of Mar 1, 2020" as wall-clock-as-UTC epoch seconds.
    let lo = serde_json::json!(1583020800u64); // 2020-03-01 00:00
    let hi = serde_json::json!(1583107140u64); // 2020-03-01 23:59
    let ids = ids_of(
        &view,
        &Selector::Filter {
            field: "datetime".into(),
            test: FilterOp::Between {
                lo,
                hi,
                tz_local: true,
            },
        },
    );
    // Tokyo lands on Mar 1 -> in; New York is Feb 29 -> out; no timezone -> excluded.
    assert_eq!(ids, vec![1]);
}

// Same assertions against baked Arrow rows: covers the single-parse extras path
// in resolve_field_and_tz (the adds-based tests go through the Location path).
#[test]
fn filter_tz_local_between_on_base_batch() {
    let fx = Fx::base(&tz_fixture());
    let view = fx.view();
    let ids = ids_of(
        &view,
        &Selector::Filter {
            field: "datetime".into(),
            test: FilterOp::Between {
                lo: serde_json::json!(1583020800u64),
                hi: serde_json::json!(1583107140u64),
                tz_local: true,
            },
        },
    );
    assert_eq!(ids, vec![1]);
}

#[test]
fn filter_tz_local_anyyear_uses_local_month_day() {
    let adds = tz_fixture();
    let fx = Fx::adds(adds);
    let view = fx.view();

    // Feb 29 in the pano's local clock: only New York (Feb 29 19:00 local) matches.
    let ids = ids_of(
        &view,
        &Selector::Filter {
            field: "datetime".into(),
            test: FilterOp::BetweenAnyyear {
                lo: "02-29".into(),
                hi: "02-29".into(),
                tz_local: true,
            },
        },
    );
    assert_eq!(ids, vec![2]);
}

#[test]
fn filter_tz_local_anytime_uses_local_clock() {
    let adds = tz_fixture();
    let fx = Fx::adds(adds);
    let view = fx.view();

    // Morning (in the pano's local clock): Tokyo is 09:00 -> in; New York 19:00 -> out.
    let ids = ids_of(
        &view,
        &Selector::Filter {
            field: "datetime".into(),
            test: FilterOp::BetweenAnytime {
                lo: "06:00".into(),
                hi: "12:00".into(),
                tz_local: true,
            },
        },
    );
    assert_eq!(ids, vec![1]);
}

// The flag is ignored for ops where a clock frame is meaningless: nothas keeps its
// normal missing-field semantics instead of excluding everything.
#[test]
fn filter_tz_local_ignored_for_nothas() {
    let mut with_field = loc(1, 0.0, 0.0);
    with_field.extra = RawExtra::from_value(&serde_json::json!({ "datetime": 100 }));
    let without = loc(2, 0.0, 0.0);
    let adds = vec![with_field, without];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(
        &view,
        &Selector::Filter {
            field: "datetime".into(),
            test: FilterOp::Nothas,
        },
    );
    assert_eq!(ids, vec![2]);
}

// -----------------------------------------------------------------------
// Partition: group-by aggregation
// -----------------------------------------------------------------------

fn loc_extra(id: u32, extra: serde_json::Value) -> Location {
    Location {
        extra: RawExtra::from_value(&extra),
        ..loc(id, 0.0, 0.0)
    }
}

// --- Ranked ---

fn ranked(expr: &str, k: Option<u32>, ascending: bool) -> Selector {
    Selector::Ranked {
        selection: None,
        expr: expr.parse().unwrap(),
        k,
        ascending,
    }
}

/// Ranking over only the rows that hold the field, the way the top-k UI composes it.
fn ranked_having(field: &str, k: Option<u32>, ascending: bool) -> Selector {
    Selector::Ranked {
        selection: Some(Box::new(leaf(
            "has",
            Selector::Filter {
                field: field.into(),
                test: FilterOp::Has,
            },
        ))),
        expr: field.parse().unwrap(),
        k,
        ascending,
    }
}

fn alt_fx() -> Fx {
    Fx::adds(vec![
        loc_extra(1, serde_json::json!({"alt": 100})),
        loc_extra(2, serde_json::json!({"alt": 300})),
        loc_extra(3, serde_json::json!({"alt": 200})),
        loc_extra(4, serde_json::json!({"alt": 500})),
        loc_extra(5, serde_json::json!({"alt": 400})),
    ])
}

#[test]
fn ranked_k_keeps_the_highest() {
    let fx = alt_fx();
    let ids = ids_of(&fx.view(), &ranked("alt", Some(3), false));
    assert_eq!(ids, vec![2, 4, 5]); // 500, 400, 300
}

#[test]
fn ranked_k_ascending_keeps_the_lowest() {
    let fx = alt_fx();
    let ids = ids_of(&fx.view(), &ranked("alt", Some(2), true));
    assert_eq!(ids, vec![1, 3]); // 100, 200
}

#[test]
fn ranked_orders_the_ids_it_returns() {
    let fx = alt_fx();
    let view = fx.view();
    // Membership is a set, so the order lives in the read, not in `resolve`.
    assert_eq!(
        view.all()
            .ranked(&"alt".parse().unwrap(), None, Order::Descending),
        loc_ids([4, 5, 2, 3, 1])
    );
    assert_eq!(
        view.all()
            .ranked(&"alt".parse().unwrap(), None, Order::Ascending),
        loc_ids([1, 3, 2, 5, 4])
    );
}

#[test]
fn ranked_sinks_what_it_cannot_score_and_keeps_text_below_numbers_in_either_direction() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"alt": 100})),
        loc_extra(2, serde_json::json!({})),
        loc_extra(3, serde_json::json!({"alt": "x"})),
        loc_extra(4, serde_json::json!({"alt": 50})),
        loc_extra(5, serde_json::json!({"alt": "y"})),
    ];
    let fx = Fx::adds(locs);
    let view = fx.view();
    let alt = "alt".parse().unwrap();
    assert_eq!(
        view.all().ranked(&alt, None, Order::Descending),
        loc_ids([1, 4, 5, 3, 2])
    );
    assert_eq!(
        view.all().ranked(&alt, None, Order::Ascending),
        loc_ids([4, 1, 3, 5, 2])
    );
}

#[test]
fn ranked_orders_a_text_field_by_its_text() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"imageDate": "2020-03"})),
        loc_extra(2, serde_json::json!({"imageDate": "2023-11"})),
        loc_extra(3, serde_json::json!({"imageDate": "2019-07"})),
    ];
    let fx = Fx::adds(locs);
    let newest = ranked_having("imageDate", Some(2), false);
    assert_eq!(ids_of(&fx.view(), &newest), vec![1, 2]);
    assert_eq!(
        fx.view()
            .all()
            .ranked(&"imageDate".parse().unwrap(), None, Order::Descending),
        loc_ids([2, 1, 3])
    );
}

#[test]
fn ranked_keeps_unscorable_members_but_a_filtered_child_drops_them() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"alt": 100})),
        loc_extra(2, serde_json::json!({})),
        loc_extra(3, serde_json::json!({"alt": 50})),
    ];
    let fx = Fx::adds(locs);
    let view = fx.view();
    // Ranking never drops: k=10 over 3 rows keeps all 3, unscorable included.
    assert_eq!(
        ids_of(&view, &ranked("alt", Some(10), false)),
        vec![1, 2, 3]
    );
    // Dropping is the child's job.
    assert_eq!(
        ids_of(&view, &ranked_having("alt", Some(10), false)),
        vec![1, 3]
    );
}

#[test]
fn ranked_without_k_selects_its_child_unchanged() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"alt": 100})),
        loc_extra(2, serde_json::json!({})),
        loc_extra(3, serde_json::json!({"alt": 50})),
    ];
    let fx = Fx::adds(locs);
    let view = fx.view();
    assert_eq!(ids_of(&view, &ranked("alt", None, false)), vec![1, 2, 3]);
    assert_eq!(
        ids_of(&view, &ranked_having("alt", None, false)),
        vec![1, 3]
    );
}

#[test]
fn ranked_works_on_base_batch() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"val": 10})),
        loc_extra(2, serde_json::json!({"val": 30})),
        loc_extra(3, serde_json::json!({"val": 20})),
    ];
    let fx = Fx::base(&locs);
    let ids = ids_of(&fx.view(), &ranked("val", Some(1), false));
    assert_eq!(ids, vec![2]); // 30 is highest
}

#[test]
fn ranked_zero_k_selects_nothing() {
    let fx = alt_fx();
    let ids = ids_of(&fx.view(), &ranked("alt", Some(0), false));
    assert_eq!(ids, Vec::<u32>::new());
}

#[test]
fn ranked_k_equals_len_selects_all() {
    let fx = alt_fx();
    let ids = ids_of(&fx.view(), &ranked("alt", Some(5), false));
    assert_eq!(ids, vec![1, 2, 3, 4, 5]);
}

#[test]
fn ranked_within_honours_the_set() {
    let fx = alt_fx();
    let set: IdSet<Location> = [1u32, 3].into_iter().map(Id::new).collect();
    assert_eq!(
        fx.view()
            .all()
            .within(&set)
            .ranked(&"alt".parse().unwrap(), None, Order::Descending),
        loc_ids([3, 1])
    );
}

#[test]
fn ranked_takes_a_whole_expression_not_just_a_field() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"a": 1, "b": 10})),
        loc_extra(2, serde_json::json!({"a": 5, "b": 1})),
        loc_extra(3, serde_json::json!({"a": 2, "b": 2})),
    ];
    let fx = Fx::adds(locs);
    assert_eq!(
        fx.view()
            .all()
            .ranked(&"a + b".parse().unwrap(), None, Order::Descending),
        loc_ids([1, 2, 3])
    );
}

#[test]
fn a_stored_ranking_whose_text_is_no_expression_ranks_by_the_field_it_names() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"my field": 1})),
        loc_extra(2, serde_json::json!({"my field": 3})),
        loc_extra(3, serde_json::json!({"my field": 2})),
    ];
    let fx = Fx::adds(locs);
    let stored = serde_json::json!({
        "type": "Ranked", "selection": null, "expr": "my field", "k": 2, "ascending": false,
    });
    assert!(serde_json::from_value::<Selector>(stored.clone()).is_err());
    let read: Selector = serde_json::from_value(saved::modernize(stored)).unwrap();
    assert_eq!(ids_of(&fx.view(), &read), vec![2, 3]);
}

#[test]
fn partition_numeric_count_matches_js() {
    let adds = vec![
        loc_extra(1, serde_json::json!({"alt": 0})),
        loc_extra(2, serde_json::json!({"alt": 50})),
        loc_extra(3, serde_json::json!({"alt": 100})),
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let groups = view.all().partition(
        &"alt".parse().unwrap(),
        &KeySpec::NumericBin {
            binning: NumericBinning::Count { n: 2 },
        },
    );
    assert_eq!(groups.len(), 2);
    assert_eq!(groups[0].key, "0–50");
    assert_eq!(groups[0].bin, Some([0.0, 50.0]));
    assert_eq!(groups[1].key, "50–100");
    assert_eq!(groups[1].bin, Some([50.0, 100.0]));
    let mut all: Vec<u32> = groups
        .iter()
        .flat_map(|g| g.ids.clone())
        .map(Id::get)
        .collect();
    all.sort();
    assert_eq!(all, vec![1, 2, 3]);
}

#[test]
fn partition_numeric_width_anchors_at_multiples() {
    let adds = vec![
        loc_extra(1, serde_json::json!({"n": 84})),
        loc_extra(2, serde_json::json!({"n": 1237})),
        loc_extra(3, serde_json::json!({"n": 1300})),
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let groups = view.all().partition(
        &"n".parse().unwrap(),
        &KeySpec::NumericBin {
            binning: NumericBinning::Width { w: 500.0 },
        },
    );
    let g0 = groups.iter().find(|g| g.key == "0–500").unwrap();
    assert_eq!(g0.ids, loc_ids([1]));
    let g2 = groups.iter().find(|g| g.key == "1000–1500").unwrap();
    let mut ids = g2.ids.clone();
    ids.sort();
    assert_eq!(ids, loc_ids([2, 3]));
    let gap = groups.iter().find(|g| g.key == "500–1000").unwrap();
    assert!(gap.ids.is_empty());
    assert_eq!(gap.bin, Some([500.0, 1000.0]));
}

#[test]
fn partition_numeric_drops_empties_once_the_table_would_be_unusable() {
    let adds = vec![
        loc_extra(1, serde_json::json!({"n": 0})),
        loc_extra(2, serde_json::json!({"n": 150})),
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let groups = view.all().partition(
        &"n".parse().unwrap(),
        &KeySpec::NumericBin {
            binning: NumericBinning::Width { w: 1.0 },
        },
    );
    assert_eq!(groups.len(), 2);
    assert!(groups.iter().all(|g| !g.ids.is_empty()));
}

#[test]
fn partition_value_never_invents_a_group() {
    let adds = vec![
        loc_extra(1, serde_json::json!({"c": "a"})),
        loc_extra(2, serde_json::json!({"c": "c"})),
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let groups = view.all().partition(&"c".parse().unwrap(), &KeySpec::Value);
    assert_eq!(groups.len(), 2);
    assert!(groups.iter().all(|g| !g.ids.is_empty()));
}

#[test]
fn partition_value_groups_by_distinct() {
    let adds = vec![
        loc_extra(1, serde_json::json!({"c": "FR"})),
        loc_extra(2, serde_json::json!({"c": "DE"})),
        loc_extra(3, serde_json::json!({"c": "FR"})),
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let groups = view.all().partition(&"c".parse().unwrap(), &KeySpec::Value);
    assert_eq!(groups.len(), 2);
    assert!(groups.iter().all(|g| g.bin.is_none()));
    assert_eq!(
        groups.iter().find(|g| g.key == "FR").unwrap().ids,
        loc_ids([1, 3])
    );
}

#[test]
fn partition_date_tz_local_follows_the_zone_offset() {
    // 2019-12-31T20:00:00Z is 2020-01-01 05:00 in Tokyo (UTC+9, no DST), so every calendar
    // part crosses into the new year.
    let ts = Utc
        .with_ymd_and_hms(2019, 12, 31, 20, 0, 0)
        .unwrap()
        .timestamp();
    let adds = vec![loc_extra(
        1,
        serde_json::json!({"t": ts, "timezone": "Asia/Tokyo"}),
    )];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let part = |p: DatePart| {
        view.all().partition(
            &"t".parse().unwrap(),
            &KeySpec::DatePart {
                part: p,
                tz_local: true,
            },
        )[0]
        .key
        .clone()
    };
    assert_eq!(part(DatePart::Year), "2020");
    assert_eq!(part(DatePart::Day), "2020-01-01");
    assert_eq!(part(DatePart::HourOfDay), "05:00");
}

#[test]
fn partition_date_non_local_reads_utc() {
    // tz_local=false reads the UTC frame (not device-local).
    let ts = Utc
        .with_ymd_and_hms(2021, 3, 14, 9, 0, 0)
        .unwrap()
        .timestamp();
    let adds = vec![loc_extra(1, serde_json::json!({"t": ts}))];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let day = view.all().partition(
        &"t".parse().unwrap(),
        &KeySpec::DatePart {
            part: DatePart::Day,
            tz_local: false,
        },
    );
    assert_eq!(day[0].key, "2021-03-14");
    let hour = view.all().partition(
        &"t".parse().unwrap(),
        &KeySpec::DatePart {
            part: DatePart::HourOfDay,
            tz_local: false,
        },
    );
    assert_eq!(hour[0].key, "09:00");
}

#[test]
fn partition_month_field_year_and_month_of_year() {
    let adds = vec![
        loc_extra(1, serde_json::json!({"m": "2019-07"})),
        loc_extra(2, serde_json::json!({"m": "2019-07"})),
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let y = view.all().partition(
        &"m".parse().unwrap(),
        &KeySpec::DatePart {
            part: DatePart::Year,
            tz_local: false,
        },
    );
    assert_eq!(y[0].key, "2019");
    assert_eq!(y[0].ids, loc_ids([1, 2]));
    let mo = view.all().partition(
        &"m".parse().unwrap(),
        &KeySpec::DatePart {
            part: DatePart::MonthOfYear,
            tz_local: false,
        },
    );
    assert_eq!(mo[0].key, "07");
}

/// Month-of-year keys are zero-padded numeric tokens, so lexicographic order is calendar
/// order and the label is the locale's to write.
#[test]
fn month_of_year_keys_are_padded_numbers() {
    let key = |mo| parts_to_key(2019, mo, 1, 0, DatePart::MonthOfYear);
    let all: Vec<String> = (1..=12).map(key).collect();
    assert_eq!(all[0], "01");
    assert_eq!(all[8], "09");
    assert_eq!(all[11], "12");
    let mut sorted = all.clone();
    sorted.sort();
    assert_eq!(sorted, all);
}

#[test]
fn partition_respects_the_selector() {
    let adds = vec![
        loc_extra(1, serde_json::json!({"c": "FR"})),
        loc_extra(2, serde_json::json!({"c": "DE"})),
        loc_extra(3, serde_json::json!({"c": "FR"})),
    ];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let set = view.all().resolve(&Selector::Locations {
        locations: loc_ids([1, 2]),
        name: None,
    });
    let groups = view
        .all()
        .within(&set)
        .partition(&"c".parse().unwrap(), &KeySpec::Value);
    assert_eq!(
        groups.iter().find(|g| g.key == "FR").unwrap().ids,
        loc_ids([1])
    );
    assert_eq!(
        groups.iter().find(|g| g.key == "DE").unwrap().ids,
        loc_ids([2])
    );
}

#[test]
fn bound_label_matches_js_fmt() {
    assert_eq!(bound_label(0.0, 50.0), "0–50");
    assert_eq!(bound_label(42.567, 43.0), "42.57–43");
    assert_eq!(bound_label(-500.0, 0.0), "-500–0");
    assert_eq!(bound_label(1e21, 2e21), "1e+21–2e+21");
}

#[test]
fn value_keys_print_numbers_the_way_javascript_does() {
    let key = |v: serde_json::Value| value_key(&v);
    assert_eq!(key(serde_json::json!(3)), Some("3".into()));
    assert_eq!(key(serde_json::json!(3.0)), Some("3".into()));
    assert_eq!(key(serde_json::json!(-0.0)), Some("0".into()));
    assert_eq!(key(serde_json::json!(1e21)), Some("1e+21".into()));
    assert_eq!(key(serde_json::json!(1e-7)), Some("1e-7".into()));
    assert_eq!(key(serde_json::json!("")), None);
}

// Property-based selection tests against a simple HashSet oracle.
// The oracle accounts for overlay adds, patches, and removals. Empty intersections
// select nothing; Invert uses its first child, while node counts include every child.

use proptest::prelude::*;

#[derive(Clone, Debug)]
enum OracleProps {
    Tag(u32),
    Manual(Vec<u32>),
    Intersection(Vec<OracleProps>),
    Union(Vec<OracleProps>),
    Invert(Vec<OracleProps>),
}

fn oracle_resolve(alive: &[(u32, Vec<u32>)], selector: &OracleProps) -> HashSet<u32> {
    match selector {
        OracleProps::Tag(t) => alive
            .iter()
            .filter(|(_, tags)| tags.contains(t))
            .map(|(id, _)| *id)
            .collect(),
        OracleProps::Manual(ids) => {
            let want: HashSet<u32> = ids.iter().copied().collect();
            alive
                .iter()
                .filter(|(id, _)| want.contains(id))
                .map(|(id, _)| *id)
                .collect()
        }
        OracleProps::Intersection(children) => {
            if children.is_empty() {
                return HashSet::new();
            }
            let mut acc = oracle_resolve(alive, &children[0]);
            for c in &children[1..] {
                let next = oracle_resolve(alive, c);
                acc = acc.intersection(&next).copied().collect();
            }
            acc
        }
        OracleProps::Union(children) => {
            let mut acc = HashSet::new();
            for c in children {
                acc.extend(oracle_resolve(alive, c));
            }
            acc
        }
        OracleProps::Invert(children) => {
            let universe: HashSet<u32> = alive.iter().map(|(id, _)| *id).collect();
            match children.first() {
                Some(first) => universe
                    .difference(&oracle_resolve(alive, first))
                    .copied()
                    .collect(),
                None => universe,
            }
        }
    }
}

fn to_selection(o: &OracleProps, counter: &mut u32) -> Selection {
    *counter += 1;
    let key = format!("k{counter}");
    let selector = match o {
        OracleProps::Tag(t) => Selector::tag(*t),
        OracleProps::Manual(ids) => Selector::Manual {
            locations: loc_ids(ids.clone()),
        },
        OracleProps::Intersection(cs) => Selector::Intersection {
            selections: cs.iter().map(|c| to_selection(c, counter)).collect(),
        },
        OracleProps::Union(cs) => Selector::Union {
            selections: cs.iter().map(|c| to_selection(c, counter)).collect(),
        },
        OracleProps::Invert(cs) => Selector::Invert {
            selections: cs.iter().map(|c| to_selection(c, counter)).collect(),
        },
    };
    Selection {
        key,
        color: Rgb([0, 0, 0]),
        selector,
    }
}

fn tags_from_mask(mask: u8) -> Vec<u32> {
    (0..6u32)
        .filter(|b| mask & (1 << b) != 0)
        .map(|b| b + 1)
        .collect()
}

fn masks_strategy(max: usize) -> impl Strategy<Value = Vec<u8>> {
    prop::collection::vec(0u8..64, 1..=max)
}

// (tag mask, role, patch tag mask). role 0 = plain base row, 1 = dead base row,
// 2 = patched base row (patch_mask replaces mask's tags), 3 = overlay add.
fn entries_strategy(max: usize) -> impl Strategy<Value = Vec<(u8, u8, u8)>> {
    prop::collection::vec((0u8..64, 0u8..4, 0u8..64), 1..=max)
}

fn oracle_tree_strategy() -> impl Strategy<Value = OracleProps> {
    let leaf = prop_oneof![
        (1u32..=6).prop_map(OracleProps::Tag),
        prop::collection::vec(1u32..=60, 0..5).prop_map(OracleProps::Manual),
    ];
    leaf.prop_recursive(3, 12, 3, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..3).prop_map(OracleProps::Intersection),
            prop::collection::vec(inner.clone(), 0..3).prop_map(OracleProps::Union),
            prop::collection::vec(inner, 0..2).prop_map(OracleProps::Invert),
        ]
    })
}

// All ids as overlay adds, no dead/patches.
fn build_adds_view(masks: &[u8]) -> (Vec<Location>, Vec<(u32, Vec<u32>)>) {
    let mut adds = Vec::new();
    let mut alive = Vec::new();
    for (i, &m) in masks.iter().enumerate() {
        let id = (i + 1) as u32;
        let tags = tags_from_mask(m);
        let mut l = loc(id, 0.0, 0.0);
        l.tags = tag_ids(tags.clone());
        adds.push(l);
        alive.push((id, tags));
    }
    (adds, alive)
}

// Mixed batch + overlay: dead/patched rows only take effect for ids that live in
// the Arrow batch (LocView only consults dead/patches while scanning batch rows),
// so roles 0/1/2 go into the batch and role 3 goes straight into adds.
#[allow(clippy::type_complexity)]
fn build_overlay_view(
    entries: &[(u8, u8, u8)],
) -> (
    RecordBatch,
    IdSet<Location>,
    HashMap<Id<Location>, Location>,
    Vec<Location>,
    Vec<(u32, Vec<u32>)>,
) {
    let mut base_locs = Vec::new();
    let mut dead = IdSet::new();
    let mut patches = HashMap::new();
    let mut adds = Vec::new();
    let mut alive = Vec::new();
    for (i, &(mask, role, patch_mask)) in entries.iter().enumerate() {
        let id = (i + 1) as u32;
        let tags = tags_from_mask(mask);
        match role {
            0 => {
                let mut l = loc(id, 0.0, 0.0);
                l.tags = tag_ids(tags.clone());
                base_locs.push(l);
                alive.push((id, tags));
            }
            1 => {
                let mut l = loc(id, 0.0, 0.0);
                l.tags = tag_ids(tags);
                base_locs.push(l);
                dead.insert(Id::new(id));
            }
            2 => {
                let mut l = loc(id, 0.0, 0.0);
                l.tags = tag_ids(tags);
                base_locs.push(l);
                let patch_tags = tags_from_mask(patch_mask);
                let mut p = loc(id, 0.0, 0.0);
                p.tags = tag_ids(patch_tags.clone());
                patches.insert(Id::new(id), p);
                alive.push((id, patch_tags));
            }
            _ => {
                let mut l = loc(id, 0.0, 0.0);
                l.tags = tag_ids(tags.clone());
                adds.push(l);
                alive.push((id, tags));
            }
        }
    }
    let batch = locations_to_batch(&base_locs);
    (batch, dead, patches, adds, alive)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn resolve_matches_oracle_adds_only(masks in masks_strategy(60), tree in oracle_tree_strategy()) {
        let (adds, alive) = build_adds_view(&masks);
        let fx = Fx::adds(adds);
        let view = fx.view();
        let selector = to_selection(&tree, &mut 0).selector;
        let got: HashSet<u32> = view.all().resolve(&selector).into_iter().map(Id::get).collect();
        let want = oracle_resolve(&alive, &tree);
        prop_assert_eq!(got, want);
    }

    #[test]
    fn resolve_matches_oracle_with_overlay(entries in entries_strategy(60), tree in oracle_tree_strategy()) {
        let (batch, dead, patches, adds, alive) = build_overlay_view(&entries);
        let fx = Fx { batch: Some(batch), dead, patches, adds, selected: None };
        let view = fx.view();
        let selector = to_selection(&tree, &mut 0).selector;
        let got: HashSet<u32> = view.all().resolve(&selector).into_iter().map(Id::get).collect();
        let want = oracle_resolve(&alive, &tree);
        prop_assert_eq!(got, want);
    }

    #[test]
    fn resolve_output_is_sorted_and_dedup(masks in masks_strategy(60), tree in oracle_tree_strategy()) {
        let (adds, _alive) = build_adds_view(&masks);
        let fx = Fx::adds(adds);
        let view = fx.view();
        let selector = to_selection(&tree, &mut 0).selector;
        let ids = ids_of(&view, &selector);
        for w in ids.windows(2) {
            prop_assert!(w[0] < w[1]);
        }
    }

    #[test]
    fn resolve_forest_agrees_with_resolve_set(
        masks in masks_strategy(60),
        trees in prop::collection::vec(oracle_tree_strategy(), 1..=4),
    ) {
        let (adds, _alive) = build_adds_view(&masks);
        let fx = Fx::adds(adds);
        let view = fx.view();
        let mut counter = 0u32;
        let sels: Vec<Selection> = trees.iter().map(|t| to_selection(t, &mut counter)).collect();
        let (sets, _counts) = view.resolve_forest(&sels);
        prop_assert_eq!(sets.len(), sels.len());
        for (i, sel) in sels.iter().enumerate() {
            prop_assert_eq!(&sets[i], &view.all().resolve(&sel.selector));
        }
    }

    // Invert = universe - ids_of(first child), and a leaf/composite's own set is
    // always a subset of the alive universe, so double-inverting is the identity.
    #[test]
    fn invert_is_involutive_on_alive_set(masks in masks_strategy(60), tree in oracle_tree_strategy()) {
        let (adds, _alive) = build_adds_view(&masks);
        let fx = Fx::adds(adds);
        let view = fx.view();
        let inner = to_selection(&tree, &mut 0);
        let x_set = view.all().resolve(&inner.selector);
        let double_invert = Selector::Invert {
            selections: vec![Selection {
                key: "outer".into(),
                color: Rgb([0, 0, 0]),
                selector: Selector::Invert {
                    selections: vec![inner],
                },
            }],
        };
        let got = view.all().resolve(&double_invert);
        prop_assert_eq!(got, x_set);
    }
}

// -----------------------------------------------------------------------
// Narrowing oracle: `resolve_within(sel, within)` is `resolve(sel) & within` for every
// leaf kind, including the ones that answer from outside the set (duplicates, top-k,
// the prepared polygon scan, an indexed tag), on a plain view and a tag-indexed one.
// -----------------------------------------------------------------------

// (lat cell, lng cell, heading step, tag mask, pinned). Cells are ~111m apart, so a
// 50m duplicate radius pairs same-cell rows and 200m pairs neighbours too.
type WithinRow = (u8, u8, u8, u8, bool);

fn within_rows_strategy(max: usize) -> impl Strategy<Value = Vec<WithinRow>> {
    prop::collection::vec((0u8..4, 0u8..4, 0u8..4, 0u8..64, any::<bool>()), 1..=max)
}

fn within_rows(rows: &[WithinRow]) -> Vec<Location> {
    rows.iter()
        .enumerate()
        .map(|(i, &(lat, lng, heading, mask, pinned))| {
            let mut l = loc(
                (i + 1) as u32,
                f64::from(lat) * 0.001,
                f64::from(lng) * 0.001,
            );
            l.heading = f64::from(heading) * 90.0;
            l.tags = tag_ids(tags_from_mask(mask));
            if pinned {
                l.pano_id = Some("PANO".into());
                l.flags = LocationFlags::LOAD_AS_PANO_ID;
            }
            l
        })
        .collect()
}

#[derive(Clone, Debug)]
enum WithinTree {
    Tag(u32),
    Manual(Vec<u32>),
    PanoIds,
    NotPanoIds,
    Untagged,
    Unpanned,
    CellBox((u8, u8), (u8, u8)),
    HeadingOver(u8),
    HasPano,
    Duplicates(f64),
    Ranked(u32, bool),
    Intersection(Vec<WithinTree>),
    Union(Vec<WithinTree>),
    Invert(Vec<WithinTree>),
}

fn within_selector(t: &WithinTree) -> Selector {
    let children = |c: &[WithinTree]| {
        c.iter()
            .map(|t| Selection {
                key: String::new(),
                color: Rgb([0, 0, 0]),
                selector: within_selector(t),
            })
            .collect()
    };
    match t {
        WithinTree::Tag(tag_id) => Selector::tag(*tag_id),
        WithinTree::Manual(locations) => Selector::Manual {
            locations: loc_ids(locations.clone()),
        },
        WithinTree::PanoIds => Selector::pinned(),
        WithinTree::NotPanoIds => Selector::pinned().not(),
        WithinTree::Untagged => Selector::untagged(),
        WithinTree::Unpanned => Selector::unpanned(),
        WithinTree::CellBox(a, b) => {
            let (lat0, lat1) = (a.0.min(b.0), a.0.max(b.0));
            let (lng0, lng1) = (a.1.min(b.1), a.1.max(b.1));
            let (s, n) = (
                f64::from(lat0) * 0.001 - 0.0005,
                f64::from(lat1) * 0.001 + 0.0005,
            );
            let (w, e) = (
                f64::from(lng0) * 0.001 - 0.0005,
                f64::from(lng1) * 0.001 + 0.0005,
            );
            Selector::Polygon {
                polygon: PolygonGeometry {
                    coordinates: vec![vec![[w, s], [e, s], [e, n], [w, n], [w, s]]],
                    extra_polygons: None,
                    properties: None,
                },
            }
        }
        WithinTree::HeadingOver(h) => Selector::Filter {
            field: "heading".into(),
            test: FilterOp::Gt {
                value: serde_json::json!(f64::from(*h) * 90.0 - 45.0),
                tz_local: false,
            },
        },
        WithinTree::HasPano => Selector::Filter {
            field: "panoId".into(),
            test: FilterOp::Has,
        },
        WithinTree::Duplicates(distance) => Selector::Duplicates {
            distance: *distance,
        },
        WithinTree::Ranked(k, ascending) => Selector::Ranked {
            selection: None,
            expr: "heading".parse().unwrap(),
            k: Some(*k),
            ascending: *ascending,
        },
        WithinTree::Intersection(c) => Selector::Intersection {
            selections: children(c),
        },
        WithinTree::Union(c) => Selector::Union {
            selections: children(c),
        },
        WithinTree::Invert(c) => Selector::Invert {
            selections: children(c),
        },
    }
}

fn within_tree_strategy() -> impl Strategy<Value = WithinTree> {
    let cell = (0u8..4, 0u8..4);
    let leaf = prop_oneof![
        (1u32..=6).prop_map(WithinTree::Tag),
        prop::collection::vec(1u32..=60, 0..5).prop_map(WithinTree::Manual),
        Just(WithinTree::PanoIds),
        Just(WithinTree::NotPanoIds),
        Just(WithinTree::Untagged),
        Just(WithinTree::Unpanned),
        (cell.clone(), cell).prop_map(|(a, b)| WithinTree::CellBox(a, b)),
        (0u8..4).prop_map(WithinTree::HeadingOver),
        Just(WithinTree::HasPano),
        prop_oneof![Just(50.0), Just(200.0)].prop_map(WithinTree::Duplicates),
        (1u32..=5, any::<bool>()).prop_map(|(k, asc)| WithinTree::Ranked(k, asc)),
    ];
    leaf.prop_recursive(3, 12, 3, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..3).prop_map(WithinTree::Intersection),
            prop::collection::vec(inner.clone(), 0..3).prop_map(WithinTree::Union),
            prop::collection::vec(inner, 0..2).prop_map(WithinTree::Invert),
        ]
    })
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn narrowing_equals_resolve_then_intersect(
        rows in within_rows_strategy(40),
        tree in within_tree_strategy(),
        keep in prop::collection::vec(any::<bool>(), 40),
    ) {
        let locs = within_rows(&rows);
        let within: IdSet<Location> = locs
            .iter()
            .zip(&keep)
            .filter(|(_, &k)| k)
            .map(|(l, _)| l.id)
            .collect();
        let selector = within_selector(&tree);
        let (batch, sets) = tagged_batch_and_index(&locs);
        let plain = Fx::adds(locs);
        let indexed = Fx::batch(batch);
        for view in [plain.view(), indexed.view().indexed(&sets, None)] {
            let want = view.all().resolve(&selector) & &within;
            prop_assert_eq!(view.all().within(&within).resolve(&selector), want);
        }
    }
}

// -----------------------------------------------------------------------
// Composite edge pins: empty selections vecs. resolve explicitly checks
// `is_empty()` before indexing, so none of these panic -- pinning the chosen
// (non-obvious) semantics rather than reproducing a crash.
// -----------------------------------------------------------------------

#[test]
fn intersection_of_empty_selections_is_empty_not_universe() {
    let adds = vec![loc(1, 0.0, 0.0), loc(2, 0.0, 0.0)];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Intersection { selections: vec![] });
    assert!(
        ids.is_empty(),
        "empty Intersection is vacuously empty, not the universe: {ids:?}"
    );
}

#[test]
fn union_of_empty_selections_is_empty() {
    let adds = vec![loc(1, 0.0, 0.0), loc(2, 0.0, 0.0)];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Union { selections: vec![] });
    assert!(ids.is_empty());
}

#[test]
fn invert_of_empty_selections_is_the_alive_universe() {
    let adds = vec![loc(1, 0.0, 0.0), loc(2, 0.0, 0.0), loc(3, 0.0, 0.0)];
    let fx = Fx::adds(adds);
    let view = fx.view();
    let ids = ids_of(&view, &Selector::Invert { selections: vec![] });
    assert_eq!(ids, vec![1, 2, 3]);
}

// -----------------------------------------------------------------------
// Query projections: one traversal, several accumulators
// -----------------------------------------------------------------------

#[test]
fn ids_within_applies_the_overlay_and_the_set() {
    let base = vec![loc(1, 1.0, 1.0), loc(2, 2.0, 2.0), loc(3, 3.0, 3.0)];
    let fx = Fx::base(&base)
        .with_adds(vec![loc(4, 4.0, 4.0)])
        .with_dead([2]);

    assert_eq!(
        fx.view()
            .all()
            .rows()
            .map(|r| r.id())
            .map(Id::get)
            .collect::<Vec<u32>>(),
        vec![1, 3, 4]
    );

    let set: IdSet<Location> = [2u32, 3, 4].into_iter().map(Id::new).collect();
    // 2 is dead, so the set cannot resurrect it.
    assert_eq!(
        fx.view()
            .all()
            .within(&set)
            .rows()
            .map(|r| r.id())
            .map(Id::get)
            .collect::<Vec<u32>>(),
        vec![3, 4]
    );
}

fn sample_of(ids: impl IntoIterator<Item = u32>, n: usize) -> Vec<u32> {
    let locs: Vec<Location> = ids.into_iter().map(|id| loc(id, 0.0, 0.0)).collect();
    Fx::base(&locs)
        .view()
        .all()
        .sample(n)
        .into_iter()
        .map(Id::get)
        .collect()
}

#[test]
fn sample_draws_n_distinct_ids_and_clamps_to_the_pool() {
    let pool: Vec<u32> = (1..=100).collect();

    let drawn = sample_of(pool.clone(), 5);
    assert_eq!(drawn.len(), 5);
    let unique: HashSet<u32> = drawn.iter().copied().collect();
    assert_eq!(unique.len(), 5, "sample returned duplicates");
    assert!(drawn.iter().all(|id| pool.contains(id)));

    assert_eq!(sample_of(pool.clone(), 1000).len(), pool.len());
    assert!(sample_of(pool, 0).is_empty());
    assert!(sample_of([], 5).is_empty());
}

#[test]
fn sample_reaches_every_member_of_the_pool() {
    // Uniformity isn't asserted, but a draw that can't reach an element is a bug.
    let mut seen = HashSet::new();
    for _ in 0..200 {
        seen.extend(sample_of([1, 2, 3, 4], 1));
    }
    assert_eq!(seen.len(), 4);
}

#[test]
fn distinct_values_sorts_stringifies_scalars_and_skips_the_rest() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"t":"UTC"})),
        loc_extra(2, serde_json::json!({"t":"Asia/Tokyo"})),
        loc_extra(3, serde_json::json!({"t":"UTC"})),
        loc_extra(4, serde_json::json!({"t":2})),
        loc_extra(5, serde_json::json!({"t":true})),
        loc_extra(6, serde_json::json!({"t":null})),
        loc_extra(7, serde_json::json!({"t":{"a":1}})),
        loc_extra(8, serde_json::json!({"t":[3]})),
        loc_extra(9, serde_json::json!({"t":""})),
        loc_extra(10, serde_json::json!({"other":1})),
    ];
    let fx = Fx::base(&locs);
    assert_eq!(
        fx.view().all().distinct_values("t"),
        vec!["2", "Asia/Tokyo", "UTC", "true"]
    );
}

#[test]
fn distinct_values_honours_the_set() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"t":"a"})),
        loc_extra(2, serde_json::json!({"t":"b"})),
    ];
    let fx = Fx::base(&locs);
    let set: IdSet<Location> = [1u32].into_iter().map(Id::new).collect();
    assert_eq!(fx.view().all().within(&set).distinct_values("t"), vec!["a"]);
}

#[test]
fn count_by_matches_the_group_sizes_partition_reports() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"c":"US"})),
        loc_extra(2, serde_json::json!({"c":"US"})),
        loc_extra(3, serde_json::json!({"c":"FR"})),
        loc_extra(4, serde_json::json!({"other":1})),
    ];
    let fx = Fx::base(&locs);
    let view = fx.view();

    let mut counted = view
        .all()
        .count_by(&["c".parse().unwrap()], &KeySpec::Value)
        .remove(0);
    counted.counts.sort();
    assert_eq!(
        counted.counts,
        vec![("FR".to_string(), 1u32), ("US".to_string(), 2)]
    );
    assert_eq!(counted.covered, 3);

    let mut sizes: Vec<(String, u32)> = view
        .all()
        .partition(&"c".parse().unwrap(), &KeySpec::Value)
        .into_iter()
        .map(|g| (g.key, g.ids.len() as u32))
        .collect();
    sizes.sort();
    assert_eq!(counted.counts, sizes);
}

#[test]
fn count_by_counts_each_field_as_it_would_alone() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"c": "US", "n": 2, "l": ["a", "b"]})),
        loc_extra(2, serde_json::json!({"c": "US", "n": 2.5})),
        loc_extra(3, serde_json::json!({"c": "FR", "l": ["a"]})),
        loc_extra(4, serde_json::json!({"other": 1})),
    ];
    let fx = Fx::base(&locs);
    let view = fx.view();
    let fields: Vec<field_expr::Expr> = ["c", "n", "l", "missing"]
        .map(|field| field.parse().unwrap())
        .into();

    for spec in [
        KeySpec::Value,
        KeySpec::NumericBin {
            binning: NumericBinning::Count { n: 2 },
        },
    ] {
        let together = view.all().count_by(&fields, &spec);
        assert_eq!(together.len(), fields.len());
        for (field, counted) in fields.iter().zip(&together) {
            let alone = view.all().count_by(slice::from_ref(field), &spec).remove(0);
            assert_eq!(counted.counts, alone.counts, "{field}");
            assert_eq!(counted.covered, alone.covered, "{field}");
            let sizes: Vec<(String, u32)> = view
                .all()
                .partition(field, &spec)
                .into_iter()
                .map(|g| (g.key, g.ids.len() as u32))
                .collect();
            assert_eq!(counted.counts, sizes, "{field}");
        }
    }
    let counted = view.all().count_by(&fields, &KeySpec::Value);
    assert_eq!(
        counted[1].counts,
        vec![("2".to_string(), 1u32), ("2.5".to_string(), 1)]
    );
    assert_eq!(counted[2].covered, 2);
    assert_eq!(counted[3].covered, 0);
}

#[test]
fn count_by_counts_each_tag_id() {
    let mut a = loc(1, 0.0, 0.0);
    a.tags = tag_ids([7, 9]);
    let mut b = loc(2, 0.0, 0.0);
    b.tags = tag_ids([7]);
    let fx = Fx::base(&[a, b, loc(3, 0.0, 0.0)]);
    let view = fx.view();

    let mut tags = view
        .all()
        .count_by(&["tags".parse().unwrap()], &KeySpec::Value)
        .remove(0);
    tags.counts.sort();
    assert_eq!(
        tags.counts,
        vec![("7".to_string(), 2u32), ("9".to_string(), 1)]
    );
    assert_eq!(tags.covered, 2);
}

#[test]
fn partition_value_fans_a_list_out_over_its_members() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"c": ["2015-06", "2019-08"]})),
        loc_extra(2, serde_json::json!({"c": ["2019-08"]})),
        loc_extra(3, serde_json::json!({"c": []})),
    ];
    let fx = Fx::adds(locs);
    let view = fx.view();

    let mut groups = view.all().partition(&"c".parse().unwrap(), &KeySpec::Value);
    groups.sort_by(|a, b| a.key.cmp(&b.key));
    assert_eq!(
        groups.iter().map(|g| g.key.as_str()).collect::<Vec<_>>(),
        vec!["2015-06", "2019-08"]
    );
    assert_eq!(groups[0].ids, loc_ids([1]));
    assert_eq!(groups[1].ids, loc_ids([1, 2]));
}

#[test]
fn partition_value_joins_a_group_once_per_row() {
    let locs = vec![loc_extra(1, serde_json::json!({"c": ["FR", "FR", "DE"]}))];
    let fx = Fx::adds(locs);
    let view = fx.view();

    let mut groups = view.all().partition(&"c".parse().unwrap(), &KeySpec::Value);
    groups.sort_by(|a, b| a.key.cmp(&b.key));
    assert_eq!(groups.len(), 2);
    assert_eq!(groups[0].ids, loc_ids([1]));
    assert_eq!(groups[1].ids, loc_ids([1]));
}

#[test]
fn count_by_covers_a_row_once_though_its_list_spans_groups() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"c": ["a", "b", "c"]})),
        loc_extra(2, serde_json::json!({"c": ["a"]})),
        loc_extra(3, serde_json::json!({"other": 1})),
    ];
    let fx = Fx::adds(locs);
    let view = fx.view();

    let counted = view
        .all()
        .count_by(&["c".parse().unwrap()], &KeySpec::Value)
        .remove(0);
    let summed: u32 = counted.counts.iter().map(|(_, n)| n).sum();
    assert_eq!(summed, 4);
    assert_eq!(counted.covered, 2);
}

#[test]
fn partition_date_parts_read_nothing_from_a_list() {
    let locs = vec![loc_extra(
        1,
        serde_json::json!({"c": ["2019-08", "2020-01"]}),
    )];
    let fx = Fx::adds(locs);
    let view = fx.view();

    let groups = view.all().partition(
        &"c".parse().unwrap(),
        &KeySpec::DatePart {
            part: DatePart::Year,
            tz_local: false,
        },
    );
    assert!(groups.is_empty());
}

#[test]
fn every_projection_id_is_value_or_a_date_part_wire_name() {
    for p in PROJECTIONS {
        if p.id == "value" {
            continue;
        }
        let parsed: Result<DatePart, _> = serde_json::from_str(&format!("\"{}\"", p.id));
        assert!(parsed.is_ok(), "projection id {} is not a DatePart", p.id);
        assert!(p.needs_tz, "date projection {} reads a clock", p.id);
    }
    assert_eq!(PROJECTIONS.iter().filter(|p| p.id == "value").count(), 1);
}

#[test]
fn columns_within_projects_one_value_per_row_per_field() {
    let mut tagged = loc_extra(2, serde_json::json!({"a":"x"}));
    tagged.tags = tag_ids([7, 9]);
    tagged.heading = 45.0;
    let base = vec![loc_extra(1, serde_json::json!({"a":1,"b":2})), tagged];
    let fx = Fx::base(&base).with_adds(vec![loc_extra(3, serde_json::json!({"b":3}))]);
    let fields: Vec<String> = ["a", "b", "heading", "tags", "nope"]
        .iter()
        .map(ToString::to_string)
        .collect();
    let cols = fx.view().all().columns(&fields);
    assert_eq!(
        cols[0],
        vec![
            serde_json::json!(1),
            serde_json::json!("x"),
            serde_json::Value::Null
        ]
    );
    assert_eq!(
        cols[1],
        vec![
            serde_json::json!(2),
            serde_json::Value::Null,
            serde_json::json!(3)
        ]
    );
    assert_eq!(
        cols[2],
        vec![
            serde_json::json!(0.0),
            serde_json::json!(45.0),
            serde_json::json!(0.0)
        ]
    );
    assert_eq!(
        cols[3],
        vec![
            serde_json::Value::Null,
            serde_json::json!([7, 9]),
            serde_json::Value::Null
        ]
    );
    assert_eq!(cols[4], vec![serde_json::Value::Null; 3]);

    let set: IdSet<Location> = [2u32].into_iter().map(Id::new).collect();
    let cols = fx.view().all().within(&set).columns(&fields[..1]);
    assert_eq!(cols[0], vec![serde_json::json!("x")]);
}

#[test]
fn optional_builtins_are_the_columns_a_row_can_lack() {
    // `tags` is here because an untagged row lacks it, which is what makes "untagged" an
    // ordinary `Nothas` rather than its own selector. Lacking a value is not the same as
    // being clearable, which `Patchable::CLEARS` declares separately.
    let optional: Vec<&str> = FieldRegistry::builtins()
        .iter()
        .filter(|(_, def)| def.optional())
        .map(|(key, _)| key)
        .collect();
    assert_eq!(optional, ["panoId", "tags", "modifiedAt"]);
}

fn pinned(id: u32, pano: Option<&str>, flag: bool) -> Location {
    Location {
        pano_id: pano.map(Into::into),
        flags: if flag {
            LocationFlags::LOAD_AS_PANO_ID
        } else {
            LocationFlags::empty()
        },
        ..loc(id, 0.0, 0.0)
    }
}

fn leaf(key: &str, selector: Selector) -> Selection {
    Selection {
        key: key.into(),
        color: Rgb([0, 0, 0]),
        selector,
    }
}

/// Base rows exercise the Arrow pano_id column; the add exercises the overlay row.
fn pano_fx() -> Fx {
    Fx::base(&[
        pinned(1, Some("a"), true),
        pinned(2, Some("b"), false),
        pinned(3, None, true),
        pinned(4, Some("d"), true),
    ])
    .with_adds(vec![pinned(5, Some("e"), true)])
    .with_dead([4])
}

#[test]
fn count_is_the_selected_size() {
    let fx = pano_fx();
    let view = fx.view();

    assert_eq!((view.all().rows().count() as u32), 4);

    // A named id list is raw: the dead id must not be counted.
    let set: IdSet<Location> = [2u32, 3, 4].into_iter().map(Id::new).collect();
    assert_eq!((view.all().within(&set).rows().count() as u32), 2);
}

/// `panoId` is a builtin field: the generic Filter predicate reaches the Arrow column
/// and the overlay row, so no bespoke selection variant is needed.
fn pano_filter(test: FilterOp) -> Selector {
    Selector::Filter {
        field: "panoId".into(),
        test,
    }
}

/// Count through a selector: the shape the bulk modal builds.
fn count_selector(view: &LocView, selector: Selector) -> u32 {
    view.all().narrow(&selector).rows().count() as u32
}

/// Resolved ids as a vec, for order-and-content assertions.
fn ids_of(view: &LocView, selector: &Selector) -> Vec<u32> {
    view.all()
        .resolve(selector)
        .into_iter()
        .map(Id::get)
        .collect()
}

fn intersect(selector: Vec<Selector>) -> Selector {
    Selector::Intersection {
        selections: selector
            .into_iter()
            .enumerate()
            .map(|(i, p)| leaf(&format!("c{i}"), p))
            .collect(),
    }
}

#[test]
fn pano_id_filter_counts_base_and_overlay_rows_and_skips_dead_ones() {
    let fx = pano_fx();
    let view = fx.view();
    let _none = IdSet::<Location>::new();

    assert_eq!(count_selector(&view, pano_filter(FilterOp::Has)), 3);
    assert_eq!(count_selector(&view, pano_filter(FilterOp::Nothas)), 1);

    // Narrowed by ids, the way a bulk operation does it.
    let ids = Selector::Locations {
        locations: loc_ids([2, 3]),
        name: None,
    };
    let narrow = |op| intersect(vec![ids.clone(), pano_filter(op)]);
    assert_eq!(count_selector(&view, narrow(FilterOp::Has)), 1);
    assert_eq!(count_selector(&view, narrow(FilterOp::Nothas)), 1);
}

#[test]
fn pano_id_filter_intersected_with_pano_ids_is_the_pinned_count() {
    let fx = pano_fx();
    let view = fx.view();
    let _none = IdSet::<Location>::new();
    let pinned = intersect(vec![pano_filter(FilterOp::Has), Selector::pinned()]);

    // 1 and 5 carry a pano ID and the flag; 3 has the flag but no pano ID.
    assert_eq!(count_selector(&view, pinned.clone()), 2);

    let narrowed = intersect(vec![
        Selector::Locations {
            locations: loc_ids([2, 3]),
            name: None,
        },
        pinned,
    ]);
    assert_eq!(count_selector(&view, narrowed), 0);
}

/// The flag alone is not enough: an empty or absent pano id is not pinned, in either
/// row variant.
#[test]
fn pinned_requires_the_flag_and_a_non_empty_pano_id() {
    let locs = vec![
        pinned(1, Some("a"), true),
        pinned(2, Some("b"), false),
        pinned(3, None, true),
        pinned(4, Some(""), true),
    ];
    let pinned_ids = |fx: &Fx| -> Vec<u32> {
        fx.view()
            .all()
            .resolve(&Selector::pinned())
            .iter()
            .map(Id::get)
            .collect()
    };
    assert_eq!(pinned_ids(&Fx::base(&locs)), vec![1], "base rows");
    assert_eq!(
        pinned_ids(&Fx::base(&[]).with_adds(locs)),
        vec![1],
        "overlay rows"
    );
}

#[test]
fn pano_id_resolves_from_both_row_variants_and_is_none_when_absent() {
    let fx = pano_fx();
    let view = fx.view();

    let base = |i| {
        RowRef {
            inner: RowInner::Base(&view, i),
        }
        .resolve_field("panoId")
    };
    assert_eq!(base(0), Some(serde_json::json!("a")));
    assert_eq!(base(2), None);

    let add = RowRef {
        inner: RowInner::Loc(&fx.adds[0]),
    };
    assert_eq!(add.resolve_field("panoId"), Some(serde_json::json!("e")));

    let bare = pinned(9, None, false);
    let bare_row = RowRef {
        inner: RowInner::Loc(&bare),
    };
    assert_eq!(bare_row.resolve_field("panoId"), None);
}

#[test]
fn narrow_resolves_to_the_id_set_it_names() {
    let locs = vec![loc(1, 0.0, 0.0), loc(2, 1.0, 1.0), loc(7, 2.0, 2.0)];
    let fx = Fx::base(&locs);
    let view = fx.view();

    // Everything is the whole map: no narrowing set at all.
    assert!(view.all().narrow(&Selector::Everything).rows.is_none());
    // A named id list answers as itself, without resolving.
    assert_eq!(
        view.all()
            .narrow(&Selector::Locations {
                locations: loc_ids([1, 2]),
                name: None,
            })
            .ids(),
        [1u32, 2]
            .into_iter()
            .map(Id::new)
            .collect::<IdSet<Location>>()
    );
    // Any other selector resolves like the selection it is.
    assert_eq!(
        view.all()
            .narrow(&Selector::Manual {
                locations: loc_ids([1, 7])
            })
            .ids(),
        [1u32, 7]
            .into_iter()
            .map(Id::new)
            .collect::<IdSet<Location>>()
    );
}

#[test]
fn selected_borrows_the_synced_set_clipped_to_alive_rows() {
    let locs = vec![loc(1, 0.0, 0.0), loc(2, 1.0, 1.0), loc(3, 2.0, 2.0)];
    let fx = Fx::base(&locs).with_dead([3]).with_selected([2, 3, 99]);
    let view = fx.view();

    // A dead row and an id the map never held both drop out.
    assert_eq!(
        view.all().resolve(&Selector::Selected),
        [2u32].into_iter().map(Id::new).collect::<IdSet<Location>>()
    );
    // Clipped inside a narrower scope, like any leaf.
    assert!(view
        .all()
        .narrow(&Selector::Locations {
            locations: loc_ids([1]),
            name: None,
        })
        .resolve(&Selector::Selected)
        .is_empty());
    // Composes: the inverse is the alive rows not selected.
    assert_eq!(
        view.all().resolve(&Selector::Invert {
            selections: vec![Selection::of(Selector::Selected)],
        }),
        [1u32].into_iter().map(Id::new).collect::<IdSet<Location>>()
    );
}

#[test]
fn selected_without_a_synced_set_is_empty() {
    let fx = Fx::base(&[loc(1, 0.0, 0.0)]);
    assert!(fx.view().all().resolve(&Selector::Selected).is_empty());
}

#[test]
fn every_projection_honours_a_named_id_list() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"c":"US"})),
        loc_extra(2, serde_json::json!({"c":"FR"})),
        loc_extra(3, serde_json::json!({"c":"FR"})),
    ];
    let fx = Fx::base(&locs);
    let view = fx.view();
    let scope = view.all().narrow(&Selector::Locations {
        locations: loc_ids([2, 3]),
        name: None,
    });

    assert_eq!(
        scope
            .rows()
            .map(|r| r.id())
            .map(Id::get)
            .collect::<Vec<u32>>(),
        vec![2, 3]
    );
    assert_eq!(scope.distinct_values("c"), vec!["FR"]);
    assert_eq!(
        scope.count_by(&["c".parse().unwrap()], &KeySpec::Value)[0].counts,
        vec![("FR".to_string(), 2u32)]
    );
}

#[test]
fn has_pano_id_matches_a_pinned_row_in_base_and_overlay() {
    let mut pinned = loc(1, 0.0, 0.0);
    pinned.pano_id = Some("abcdefghijklmnopqrstuv".into());
    let bare = loc(2, 0.0, 0.0);
    let filter = Selector::Filter {
        field: "panoId".into(),
        test: FilterOp::Has,
    };
    let base = Fx::base(&[pinned.clone(), bare.clone()]);
    assert_eq!(ids_of(&base.view(), &filter), vec![1]);
    let adds = Fx::adds(vec![pinned.clone(), bare.clone()]);
    assert_eq!(ids_of(&adds.view(), &filter), vec![1]);
    // Pinned after a commit: the base row is bare, the pano lives in a patch.
    let patched = Fx::base(&[bare.clone(), loc(1, 0.0, 0.0)]).with_patch(1, pinned);
    assert_eq!(ids_of(&patched.view(), &filter), vec![1]);
}

// Merge and prune answer "which duplicate is the better one" with the same expression.
#[test]
fn prune_and_merge_keep_the_same_survivor() {
    let mut finished = loc(1, 0.00000, 0.0);
    finished.pano_id = Some("p".into());
    finished.flags = LocationFlags::LOAD_AS_PANO_ID;
    finished.heading = 90.0;
    let mut bare = loc(2, 0.00001, 0.0);
    bare.tags = tag_ids([1, 2, 3]);
    let group = vec![finished, bare];

    let removed = prune_duplicates(&group, 10.0, &default_score());
    let kept = *group
        .iter()
        .map(|l| l.id)
        .find(|id| !removed.contains(id))
        .as_ref()
        .expect("one survivor");
    let merged = merge_group(FieldRegistry::builtins(), &group, &default_score());
    assert_eq!(kept, merged.id);
}

// The duplicates pane marks the location a merge keeps; it reads the same rule merge uses.
#[test]
fn the_duplicate_ranking_puts_the_location_a_merge_keeps_first() {
    let mut newer = loc(1, 0.00000, 0.0);
    newer.tags = tag_ids([1]);
    newer.created_at = 2021;
    let mut older = loc(2, 0.00001, 0.0);
    older.tags = tag_ids([2]);
    older.created_at = 2019;
    let mut best = loc(3, 0.00002, 0.0);
    best.tags = tag_ids([1, 2, 3]);
    let group = vec![newer, older, best];

    let fx = Fx::adds(group.clone());
    let ranked = fx.view().all().duplicate_ranking(&default_score());
    let merged = merge_group(FieldRegistry::builtins(), &group, &default_score());

    assert_eq!(
        ranked,
        vec![
            Scored {
                id: Id::new(3),
                score: Some(3.0)
            },
            Scored {
                id: Id::new(2),
                score: Some(1.0)
            },
            Scored {
                id: Id::new(1),
                score: Some(1.0)
            },
        ]
    );
    assert_eq!(ranked[0].id, merged.id);
}

#[test]
fn pinned_needs_the_pano_id_as_well_as_the_flag() {
    let fx = Fx::adds(vec![
        pinned(1, Some("a"), true),
        pinned(2, None, true),
        pinned(3, Some(""), true),
        pinned(4, Some("d"), false),
    ]);
    let view = fx.view();
    let pinned_sel = intersect(vec![pano_filter(FilterOp::Has), Selector::pinned()]);

    assert_eq!(ids_of(&view, &pinned_sel), vec![1]);

    let unpinned = Selector::Invert {
        selections: vec![leaf("pinned", pinned_sel)],
    };
    assert_eq!(ids_of(&view, &unpinned), vec![2, 3, 4]);
}

// -----------------------------------------------------------------------
// Ranked with overlay
// -----------------------------------------------------------------------

#[test]
fn ranked_with_overlay_uses_patched_values_and_skips_dead() {
    let base = vec![
        loc_extra(1, serde_json::json!({"val": 10})),
        loc_extra(2, serde_json::json!({"val": 90})),
        loc_extra(3, serde_json::json!({"val": 50})),
        loc_extra(4, serde_json::json!({"val": 80})),
    ];
    let patched_3 = Location {
        extra: RawExtra::from_value(&serde_json::json!({"val": 99})),
        ..loc(3, 0.0, 0.0)
    };
    let fx = Fx::base(&base)
        .with_dead([2])
        .with_patch(3, patched_3)
        .with_adds(vec![loc_extra(5, serde_json::json!({"val": 70}))]);
    let view = fx.view();

    // top-2 descending: id 3 (patched to 99) and id 4 (80). id 2 is dead.
    let top2 = view
        .all()
        .ranked(&"val".parse().unwrap(), Some(2), Order::Descending);
    assert_eq!(top2, loc_ids([3, 4]));

    // top-1 ascending: id 1 (10), the smallest among alive rows.
    let bottom1 = view
        .all()
        .ranked(&"val".parse().unwrap(), Some(1), Order::Ascending);
    assert_eq!(bottom1, loc_ids([1]));

    // through resolve: the full Ranked selector should agree.
    let sel = Selector::Ranked {
        selection: None,
        expr: "val".parse().unwrap(),
        k: Some(2),
        ascending: false,
    };
    assert_eq!(ids_of(&view, &sel), vec![3, 4]);
}

// -----------------------------------------------------------------------
// Contains / Notcontains on array fields
// -----------------------------------------------------------------------

#[test]
fn contains_matches_element_in_array_field() {
    assert!(compare_filter(
        &serde_json::json!(["x", "y", "z"]),
        &FilterOp::Contains {
            value: serde_json::json!("x")
        }
    ));
    assert!(compare_filter(
        &serde_json::json!(["x", "y", "z"]),
        &FilterOp::Contains {
            value: serde_json::json!("y")
        }
    ));
}

#[test]
fn contains_misses_absent_element() {
    assert!(!compare_filter(
        &serde_json::json!(["x", "y"]),
        &FilterOp::Contains {
            value: serde_json::json!("w")
        }
    ));
}

#[test]
fn notcontains_excludes_present_element() {
    assert!(!compare_filter(
        &serde_json::json!(["a", "b"]),
        &FilterOp::Notcontains {
            value: serde_json::json!("a")
        }
    ));
}

#[test]
fn notcontains_passes_for_absent_element() {
    assert!(compare_filter(
        &serde_json::json!(["a", "b"]),
        &FilterOp::Notcontains {
            value: serde_json::json!("c")
        }
    ));
}

#[test]
fn contains_on_a_scalar_tests_text_for_a_substring_and_nothing_else() {
    let contains = |held: serde_json::Value, value: serde_json::Value| {
        compare_filter(&held, &FilterOp::Contains { value })
    };
    assert!(contains(serde_json::json!("xyz"), serde_json::json!("y")));
    assert!(!contains(serde_json::json!("xyz"), serde_json::json!("Y")));
    assert!(!contains(serde_json::json!(42), serde_json::json!(42)));
}

#[test]
fn notcontains_on_a_scalar_holds_only_for_text_without_the_substring() {
    let lacks = |held: serde_json::Value, value: serde_json::Value| {
        compare_filter(&held, &FilterOp::Notcontains { value })
    };
    assert!(lacks(serde_json::json!("x"), serde_json::json!("y")));
    assert!(!lacks(serde_json::json!("xyz"), serde_json::json!("y")));
    assert!(!lacks(serde_json::json!(42), serde_json::json!(7)));
}

#[test]
fn contains_notcontains_end_to_end_via_resolve() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"items": ["a", "b"]})),
        loc_extra(2, serde_json::json!({"items": ["b", "c"]})),
        loc_extra(3, serde_json::json!({"items": ["a", "c"]})),
        loc_extra(4, serde_json::json!({"items": 7})),
    ];
    let fx = Fx::adds(locs);
    let view = fx.view();
    let filter = |op: FilterOp| Selector::Filter {
        field: "items".into(),
        test: op,
    };
    // Contains "a": arrays [1] and [3] have "a"; the number [4] does not match.
    assert_eq!(
        ids_of(
            &view,
            &filter(FilterOp::Contains {
                value: serde_json::json!("a")
            })
        ),
        vec![1, 3]
    );
    // Notcontains "b": array [3] lacks "b"; scalar [4] returns false (not an array).
    assert_eq!(
        ids_of(
            &view,
            &filter(FilterOp::Notcontains {
                value: serde_json::json!("b")
            })
        ),
        vec![3]
    );
}

// -----------------------------------------------------------------------
// Range operators on array-valued fields compare by array length
// -----------------------------------------------------------------------

#[test]
fn gt_lt_on_array_compares_by_length() {
    let arr2 = serde_json::json!(["a", "b"]);
    let arr4 = serde_json::json!(["a", "b", "c", "d"]);

    assert!(compare_filter(
        &arr4,
        &FilterOp::Gt {
            value: serde_json::json!(3),
            tz_local: false,
        }
    ));
    assert!(!compare_filter(
        &arr2,
        &FilterOp::Gt {
            value: serde_json::json!(3),
            tz_local: false,
        }
    ));

    assert!(compare_filter(
        &arr2,
        &FilterOp::Lt {
            value: serde_json::json!(3),
            tz_local: false,
        }
    ));
    assert!(!compare_filter(
        &arr4,
        &FilterOp::Lt {
            value: serde_json::json!(3),
            tz_local: false,
        }
    ));
}

#[test]
fn between_on_array_uses_length() {
    let arr3 = serde_json::json!(["x", "y", "z"]);
    assert!(compare_filter(
        &arr3,
        &FilterOp::Between {
            lo: serde_json::json!(2),
            hi: serde_json::json!(5),
            tz_local: false,
        }
    ));
    assert!(!compare_filter(
        &arr3,
        &FilterOp::Between {
            lo: serde_json::json!(4),
            hi: serde_json::json!(10),
            tz_local: false,
        }
    ));
}

#[test]
fn eq_on_array_compares_length_not_elements() {
    let arr = serde_json::json!(["a", "b"]);
    assert!(compare_filter(
        &arr,
        &FilterOp::Eq {
            value: serde_json::json!(2)
        }
    ));
    assert!(!compare_filter(
        &arr,
        &FilterOp::Eq {
            value: serde_json::json!(3)
        }
    ));
}

#[test]
fn has_nothas_on_array() {
    assert!(compare_filter(&serde_json::json!(["x"]), &FilterOp::Has));
    assert!(!compare_filter(
        &serde_json::json!(["x"]),
        &FilterOp::Nothas
    ));
}

#[test]
fn array_filter_end_to_end_via_resolve() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"arr": [1, 2, 3]})),
        loc_extra(2, serde_json::json!({"arr": [1]})),
        loc_extra(3, serde_json::json!({"arr": [1, 2, 3, 4, 5]})),
    ];
    let fx = Fx::adds(locs);
    let view = fx.view();
    let filter = |op: FilterOp| Selector::Filter {
        field: "arr".into(),
        test: op,
    };
    // length > 2
    assert_eq!(
        ids_of(
            &view,
            &filter(FilterOp::Gt {
                value: serde_json::json!(2),
                tz_local: false,
            })
        ),
        vec![1, 3]
    );
    // length between 2..4 (inclusive)
    assert_eq!(
        ids_of(
            &view,
            &filter(FilterOp::Between {
                lo: serde_json::json!(2),
                hi: serde_json::json!(4),
                tz_local: false,
            })
        ),
        vec![1]
    );
}

// -----------------------------------------------------------------------
// resolve_within for Duplicates and Ranked: whole-resolve then intersect
// -----------------------------------------------------------------------

#[test]
fn resolve_within_duplicates_equals_resolve_then_intersect() {
    let locs = vec![
        loc(1, 0.00000, 0.0),
        loc(2, 0.00001, 0.0),
        loc(3, 0.00002, 0.0),
        loc(4, 50.0, 50.0),
    ];
    let fx = Fx::adds(locs);
    let view = fx.view();
    let dups = Selector::Duplicates { distance: 10.0 };
    let full = view.all().resolve(&dups);
    let within_set: IdSet<Location> = [1u32, 2, 4].into_iter().map(Id::new).collect();
    let via_resolve_within = view.all().within(&within_set).resolve(&dups);
    let via_intersect = &full & &within_set;
    assert_eq!(via_resolve_within, via_intersect);
}

#[test]
fn resolve_within_ranked_equals_resolve_then_intersect() {
    let locs = vec![
        loc_extra(1, serde_json::json!({"v": 100})),
        loc_extra(2, serde_json::json!({"v": 200})),
        loc_extra(3, serde_json::json!({"v": 300})),
        loc_extra(4, serde_json::json!({"v": 400})),
    ];
    let fx = Fx::adds(locs);
    let view = fx.view();
    let ranked_sel = Selector::Ranked {
        selection: None,
        expr: "v".parse().unwrap(),
        k: Some(2),
        ascending: false,
    };
    let full = view.all().resolve(&ranked_sel);
    let within_set: IdSet<Location> = [1u32, 3, 4].into_iter().map(Id::new).collect();
    let via_resolve_within = view.all().within(&within_set).resolve(&ranked_sel);
    let via_intersect = &full & &within_set;
    assert_eq!(via_resolve_within, via_intersect);
}

#[test]
fn year_month_strings_match_the_shared_mirror_cases() {
    let cases: serde_json::Value =
        serde_json::from_str(include_str!("../../../test/fixtures/mirrors.json")).unwrap();
    for case in cases["yearMonth"]["valid"].as_array().unwrap() {
        let s = case[0].as_str().unwrap();
        let expected = (
            case[1].as_i64().unwrap() as i32,
            case[2].as_u64().unwrap() as u32,
        );
        assert_eq!(parse_year_month(s), Some(expected), "{s}");
    }
    for s in cases["yearMonth"]["invalid"].as_array().unwrap() {
        let s = s.as_str().unwrap();
        assert_eq!(parse_year_month(s), None, "{s}");
    }
}

#[test]
fn lng_delta_matches_the_shared_mirror_cases() {
    let cases: serde_json::Value =
        serde_json::from_str(include_str!("../../../test/fixtures/mirrors.json")).unwrap();
    for case in cases["lngDelta"].as_array().unwrap() {
        let [from, to, expected] = [0, 1, 2].map(|i| case[i].as_f64().unwrap());
        assert_eq!(mma_geo::lng_delta(from, to), expected, "{from} -> {to}");
    }
}

#[test]
fn resolve_fields_reports_each_requested_field_by_position() {
    let base = Location {
        pano_id: Some("p".into()),
        heading: 90.0,
        ..loc_extra(
            1,
            serde_json::json!({"b": "x", "n": null, "timezone": "Asia/Tokyo", "a": 1}),
        )
    };
    let add = Location {
        id: Id::new(2),
        ..base.clone()
    };
    let fx = Fx::base(slice::from_ref(&base)).with_adds(vec![add]);
    let view = fx.view();
    let all = view.all();
    let rows: Vec<RowRef> = all.rows().collect();
    assert_eq!(ids_of(&view, &Selector::Uncommitted), vec![2]);

    let fields = [
        "b", "heading", "n", "missing", "timezone", "panoId", "timezone", "a",
    ];
    let tz = serde_json::json!("Asia/Tokyo");
    let want = vec![
        (0, serde_json::json!("x")),
        (1, serde_json::json!(90.0)),
        (4, tz.clone()),
        (5, serde_json::json!("p")),
        (6, tz.clone()),
        (7, serde_json::json!(1)),
    ];
    for row in &rows {
        let mut got = Vec::new();
        row.resolve_fields(&fields, |i, v| got.push((i, v)));
        got.sort_by_key(|(i, _)| *i);
        assert_eq!(got, want, "row {}", row.id());

        let mut both = Vec::new();
        row.resolve_fields(&["timezone", "timezone"], |i, v| both.push((i, v)));
        both.sort_by_key(|(i, _)| *i);
        assert_eq!(
            both,
            vec![(0, tz.clone()), (1, tz.clone())],
            "row {}",
            row.id()
        );
    }
}

fn scope_fx() -> Fx {
    let base: Vec<Location> = (1..=1_000)
        .map(|id| {
            let mut l = if id % 5 == 0 {
                loc(id, 0.0, 0.0)
            } else {
                loc_extra(
                    id,
                    serde_json::json!({"c": if id % 3 == 0 { "FR" } else { "DE" }}),
                )
            };
            if id % 2 == 0 {
                l.tags = tag_ids([10]);
            }
            l
        })
        .collect();
    let mut tagged_fr = loc_extra(1_001, serde_json::json!({"c": "FR"}));
    tagged_fr.tags = tag_ids([10]);
    Fx::base(&base)
        .with_adds(vec![tagged_fr, loc(1_002, 0.0, 0.0)])
        .with_dead([3, 500])
        .with_patch(751, loc(751, 0.0, 0.0))
}

fn live_index(view: &LocView, field: &str, shape: IndexShape) -> FieldIndex {
    let mut index = FieldIndex {
        projection: FieldProjection {
            field: field.into(),
            shape,
        },
        rows: IdSet::new(),
        by_value: HashMap::new(),
    };
    for row in view.all().rows() {
        let Some(v) = row.resolve_field(field) else {
            continue;
        };
        index.rows.insert(row.id());
        for key in index_keys(shape, &v) {
            index.by_value.entry(key).or_default().insert(row.id());
        }
    }
    index
}

#[test]
fn a_scope_resolves_like_the_whole_map_clipped_to_its_rows() {
    let fx = scope_fx();
    let indexes: FieldIndexes = HashMap::from([
        (
            "c".to_string(),
            live_index(&fx.view(), "c", IndexShape::Scalar),
        ),
        (
            "tags".to_string(),
            live_index(&fx.view(), "tags", IndexShape::Multi),
        ),
    ]);
    let fr = Selector::Filter {
        field: "c".into(),
        test: FilterOp::Eq {
            value: serde_json::json!("FR"),
        },
    };
    let selectors = [
        ("filter", fr.clone()),
        ("has", Selector::has("c")),
        (
            "nothas",
            Selector::Filter {
                field: "c".into(),
                test: FilterOp::Nothas,
            },
        ),
        (
            "union",
            Selector::Union {
                selections: vec![Selection::of(fr.clone()), Selection::of(Selector::tag(10))],
            },
        ),
        ("invert", Selector::has("c").not()),
        ("intersection", Selector::all([Selector::tag(10), fr])),
    ];
    let sparse: IdSet<Location> = [1, 2, 3, 5, 6, 500, 751, 1_001, 1_002, 9_999]
        .into_iter()
        .map(Id::new)
        .collect();
    let dense: IdSet<Location> = (1..=1_002).chain([9_999]).map(Id::new).collect();
    for view in [fx.view(), fx.view().indexed(&indexes, None)] {
        for set in [&sparse, &dense] {
            for (name, sel) in &selectors {
                let clipped = view.all().resolve(sel) & set;
                assert!(
                    !clipped.is_empty(),
                    "{name}: the case must select something"
                );
                assert_eq!(view.all().within(set).resolve(sel), clipped, "{name}");
            }
        }
    }
}

#[test]
fn a_scope_walks_only_the_alive_rows_of_its_set() {
    let fx = scope_fx();
    let view = fx.view();
    let sparse: IdSet<Location> = [2, 3, 500, 751, 1_002, 9_999]
        .into_iter()
        .map(Id::new)
        .collect();
    assert_eq!(
        view.all()
            .within(&sparse)
            .rows()
            .map(|r| r.id())
            .map(Id::get)
            .collect::<Vec<u32>>(),
        vec![2, 751, 1_002]
    );
    let dense: IdSet<Location> = (1..=1_002).chain([9_999]).map(Id::new).collect();
    let walked: Vec<u32> = view
        .all()
        .within(&dense)
        .rows()
        .map(|r| r.id())
        .map(Id::get)
        .collect();
    assert_eq!(walked.len(), 1_000);
    assert!(!walked.contains(&3) && !walked.contains(&500) && !walked.contains(&9_999));
    assert_eq!(view.all().within(&dense).ids(), view.all().ids());
}

fn map_def(field_type: FieldType) -> FieldDef {
    FieldDef {
        field_type,
        label: None,
        values: None,
        comparison: None,
        interned: false,
        builtin: None,
    }
}

#[test]
fn a_view_compares_current_content_without_requiring_owned_rows() {
    use mma_algebra::Holds;
    let row = loc(1, 1.0, 2.0);
    let stamped = Location {
        modified_at: Some(99),
        ..row.clone()
    };
    for fixture in [
        Fx::base(slice::from_ref(&row)),
        Fx::adds(vec![row.clone()]),
        Fx::base(&[loc(1, 0.0, 0.0)]).with_patch(1, row.clone()),
    ] {
        let view = fixture.view();
        assert!(view.holds(&row.id, Some(&stamped)));
        assert!(!view.holds(&row.id, None));
        assert!(!view.holds(&row.id, Some(&loc(1, 9.0, 9.0))));
        assert!(view.holds(&Id::new(2), None));
    }
    let removed = Fx::base(slice::from_ref(&row)).with_dead([1]);
    assert!(removed.view().holds(&row.id, None));
    assert!(!removed.view().holds(&row.id, Some(&row)));
}

#[test]
fn reference_remapping_visits_only_written_references_and_keeps_patch_policies() {
    use mma_algebra::{Field, JsonWrite, Op, Patch, Patchable};
    let defs = HashMap::from([(
        "refs".to_string(),
        FieldDef {
            interned: true,
            ..map_def(FieldType::Array)
        },
    )]);
    let fields = FieldRegistry::new(&defs);
    for extra in [Field::Keep, Field::Clear] {
        let patch = Patch::<Location> {
            id: Id::new(1),
            pitch: Some(7.0),
            extra,
            ..Default::default()
        };
        assert_eq!(
            fields.remap(Op::Put(patch.clone()), |_, _| panic!(
                "no references written"
            )),
            Op::Put(patch)
        );
    }
    let raw = serde_json::json!({ "refs": [1, 2, 1], "ordinary": [2], "cleared": null });
    for write in [
        JsonWrite::Merge(raw.clone()),
        JsonWrite::Replace(raw.clone()),
    ] {
        let policy = write.policy();
        let patch = Patch::<Location> {
            id: Id::new(1),
            tags: Some(tag_ids([1, 2, 1])),
            extra: Field::Set(write),
            ..Default::default()
        };
        let mut visited = Vec::new();
        let Op::Put(mapped) = fields.remap(Op::Put(patch), |field, id| {
            visited.push((field.to_string(), id.get()));
            (id.get() == 1).then_some(Id::new(7))
        }) else {
            panic!("a patch stays a patch")
        };
        assert_eq!(mapped.tags, Some(tag_ids([7])));
        assert_eq!(
            visited,
            [
                ("tags", 1),
                ("tags", 2),
                ("tags", 1),
                ("refs", 1),
                ("refs", 2),
                ("refs", 1)
            ]
            .map(|(field, id)| (field.to_string(), id))
        );
        let Field::Set(ref extra) = mapped.extra else {
            panic!("the extra write remains")
        };
        assert_eq!(extra.policy(), policy);
        assert_eq!(
            *extra.value(),
            serde_json::json!({ "refs": [7], "ordinary": [2], "cleared": null })
        );
        let before = Location {
            extra: RawExtra::from_value(&serde_json::json!({"unwritten": 9})),
            ..loc(1, 0.0, 0.0)
        };
        let after = before.patched(&mapped);
        assert_eq!(
            after.extra.unwrap().get("unwritten").is_some(),
            policy == mma_algebra::Policy::Merge
        );
    }
}

#[test]
fn full_rows_remap_declared_references_without_rewriting_other_values() {
    use mma_algebra::{Field, JsonWrite, Op, Patch};
    let defs = HashMap::from([(
        "refs".to_string(),
        FieldDef {
            interned: true,
            ..map_def(FieldType::Array)
        },
    )]);
    let fields = FieldRegistry::new(&defs);
    let row = Location {
        tags: tag_ids([1, 2]),
        extra: RawExtra::from_value(&serde_json::json!({"refs": [1, 2], "other": {"kept": true}})),
        ..loc(1, 0.0, 0.0)
    };
    for edit in [Op::Add(row.clone()), Op::Set(row)] {
        let mapped = fields.remap(edit, |_, id| (id.get() == 1).then_some(Id::new(7)));
        let (Op::Add(row) | Op::Set(row)) = mapped else {
            panic!("the row stays whole")
        };
        assert_eq!(row.tags, tag_ids([7]));
        assert_eq!(
            row.extra.unwrap().to_map(),
            serde_json::json!({"refs": [7], "other": {"kept": true}})
                .as_object()
                .unwrap()
                .clone()
        );
    }
    let patch = Patch::<Location> {
        id: Id::new(1),
        extra: Field::Set(JsonWrite::Merge(
            serde_json::json!({"refs": [1, "unparsed"]}),
        )),
        ..Default::default()
    };
    assert_eq!(
        fields.remap(Op::Put(patch.clone()), |_, id| Some(id)),
        Op::Put(patch)
    );
}

#[test]
fn builtins_and_map_fields_answer_through_one_lookup() {
    let map = HashMap::from([
        ("cameraType".to_string(), map_def(FieldType::Enum)),
        ("heading".to_string(), map_def(FieldType::String)),
    ]);
    let fields = FieldRegistry::new(&map);

    let tags = fields.get("tags").unwrap();
    assert!(tags.interned);
    assert_eq!(tags.index_shape(), IndexShape::Multi);
    assert!(tags.assignable() && !tags.clearable() && tags.optional());
    assert_eq!(tags.flag(), None);

    let camera = fields.get("cameraType").unwrap();
    assert!(!camera.interned);
    assert_eq!(camera.index_shape(), IndexShape::Scalar);
    assert!(camera.assignable() && camera.clearable() && camera.optional());
    assert_eq!(camera.flag(), None);

    let flag = fields.get("loadAsPanoId").unwrap();
    assert_eq!(flag.flag(), Some(LocationFlags::LOAD_AS_PANO_ID));
    assert_eq!(flag.index_shape(), IndexShape::Scalar);

    let id = fields.get("id").unwrap();
    assert!(!id.assignable() && !id.clearable() && !id.optional());
    assert!(fields.get("panoId").unwrap().clearable());
    assert!(fields.get("nowhere").is_none());

    let heading = fields.get("heading").unwrap();
    assert!(
        heading.builtin.is_some(),
        "a built-in shadows a map field of its name"
    );
    assert_eq!(heading.field_type, FieldType::Number);
    let keys: Vec<&str> = fields.iter().map(|(key, _)| key).collect();
    assert_eq!(keys.iter().filter(|key| **key == "heading").count(), 1);
    assert_eq!(keys.first(), Some(&"id"));
    assert_eq!(keys.last(), Some(&"cameraType"));
    assert_eq!(fields.interned().keys().collect::<Vec<_>>(), ["tags"]);
}

#[test]
fn a_fields_index_shape_is_read_off_its_definition() {
    for (field_type, shape) in [
        (FieldType::Enum, IndexShape::Scalar),
        (FieldType::Boolean, IndexShape::Scalar),
        (FieldType::Array, IndexShape::Multi),
        (FieldType::String, IndexShape::None),
        (FieldType::Number, IndexShape::None),
        (FieldType::Date, IndexShape::None),
        (FieldType::Month, IndexShape::None),
    ] {
        assert_eq!(map_def(field_type).index_shape(), shape);
    }
}

fn written(
    writer: AppResult<FieldWriter<'_>>,
    flags: LocationFlags,
    value: serde_json::Value,
) -> AppResult<mma_algebra::Patch<Location>> {
    let mut patch = mma_algebra::Patch::<Location>::of(Id::new(1));
    writer?.write(&mut patch, flags, &value)?;
    Ok(patch)
}

#[test]
fn a_column_writer_sets_its_slot_and_refuses_a_value_of_the_wrong_type() {
    let fields = FieldRegistry::builtins();
    let heading = written(fields.assign("heading"), LocationFlags::empty(), 90.into()).unwrap();
    assert_eq!(heading.heading, Some(90.0));
    assert!(heading.extra.is_keep());
    let err = written(fields.assign("heading"), LocationFlags::empty(), "x".into()).unwrap_err();
    assert_eq!(err.0, r#"invalid type: string "x", expected f64"#);

    let tags = written(
        fields.assign("tags"),
        LocationFlags::empty(),
        serde_json::json!([3, 1]),
    )
    .unwrap();
    assert_eq!(tags.tags, Some(tag_ids([3, 1])));
    let pano = written(
        fields.clear("panoId"),
        LocationFlags::empty(),
        serde_json::json!(null),
    )
    .unwrap();
    assert_eq!(pano.pano_id, mma_algebra::Field::Clear);
}

#[test]
fn a_flag_writer_toggles_its_bit_and_keeps_the_others() {
    let fields = FieldRegistry::builtins();
    let flags = LocationFlags::INFORMATIONAL;
    let on = written(fields.assign("loadAsPanoId"), flags, true.into()).unwrap();
    assert_eq!(on.flags, Some(flags | LocationFlags::LOAD_AS_PANO_ID));
    let off = written(
        fields.assign("loadAsPanoId"),
        flags | LocationFlags::LOAD_AS_PANO_ID,
        false.into(),
    )
    .unwrap();
    assert_eq!(off.flags, Some(flags));
    let err = written(fields.assign("loadAsPanoId"), flags, 1.into()).unwrap_err();
    assert_eq!(err.0, "'loadAsPanoId' takes true or false, not 1");
}

#[test]
fn map_fields_and_undeclared_keys_write_into_extra_key_by_key() {
    let map = HashMap::from([("cameraType".to_string(), map_def(FieldType::Enum))]);
    let fields = FieldRegistry::new(&map);
    let camera = fields.assign("cameraType").unwrap();
    let loose = fields.clear("loose").unwrap();
    assert!(camera.is_extra() && loose.is_extra());

    let mut patch = mma_algebra::Patch::<Location>::of(Id::new(1));
    camera
        .write(&mut patch, LocationFlags::empty(), &"gen4".into())
        .unwrap();
    loose
        .write(&mut patch, LocationFlags::empty(), &serde_json::json!(null))
        .unwrap();
    let mma_algebra::Field::Set(mma_algebra::JsonWrite::Merge(extra)) = &patch.extra else {
        panic!("extra keys write into extra");
    };
    assert_eq!(
        extra.clone(),
        serde_json::json!({ "cameraType": "gen4", "loose": null })
    );
}

#[test]
fn an_extra_key_write_keeps_a_pending_clear_or_replacement_of_the_whole_extra() {
    use mma_algebra::{Field, JsonWrite};
    let fields = FieldRegistry::builtins();
    let write = |pending: Field<JsonWrite>, key: &str, value: serde_json::Value| {
        let mut patch = mma_algebra::Patch::<Location> {
            id: Id::new(1),
            extra: pending,
            ..Default::default()
        };
        fields
            .assign(key)
            .unwrap()
            .write(&mut patch, LocationFlags::empty(), &value)
            .unwrap();
        patch.extra
    };
    let replace = |v: serde_json::Value| Field::Set(JsonWrite::Replace(v));

    assert_eq!(
        write(Field::Clear, "a", serde_json::json!(1)),
        replace(serde_json::json!({ "a": 1 }))
    );
    assert_eq!(
        write(Field::Clear, "a", serde_json::json!(null)),
        Field::Clear
    );
    assert_eq!(
        write(
            replace(serde_json::json!({ "b": 2 })),
            "a",
            serde_json::json!(1)
        ),
        replace(serde_json::json!({ "a": 1, "b": 2 }))
    );
    assert_eq!(
        write(
            replace(serde_json::json!({ "a": 1 })),
            "a",
            serde_json::json!(null)
        ),
        Field::Clear
    );
    assert_eq!(
        write(Field::Keep, "a", serde_json::json!(1)),
        Field::Set(JsonWrite::Merge(serde_json::json!({ "a": 1 })))
    );
}

#[test]
fn a_field_that_cannot_take_a_write_grants_no_writer() {
    let fields = FieldRegistry::builtins();
    for key in ["id", "lat", "panoId", "createdAt", "modifiedAt", "tagCount"] {
        assert_eq!(
            fields.assign(key).err().map(|e| e.0),
            Some(format!("'{key}' cannot be assigned"))
        );
    }
    for key in ["id", "lat", "heading", "tags", "tagCount", "loadAsPanoId"] {
        assert_eq!(
            fields.clear(key).err().map(|e| e.0),
            Some(format!("'{key}' cannot be removed"))
        );
    }
}

#[test]
fn each_builtin_reads_its_type_and_absence_off_its_column() {
    let fields = FieldRegistry::builtins();
    let types: Vec<(&str, FieldType)> = fields
        .iter()
        .map(|(key, def)| (key, def.field_type.clone()))
        .collect();
    assert_eq!(
        types,
        [
            ("id", FieldType::Number),
            ("lat", FieldType::Number),
            ("lng", FieldType::Number),
            ("heading", FieldType::Number),
            ("pitch", FieldType::Number),
            ("zoom", FieldType::Number),
            ("panoId", FieldType::String),
            ("tags", FieldType::Array),
            ("createdAt", FieldType::Date),
            ("modifiedAt", FieldType::Date),
            ("tagCount", FieldType::Number),
            ("loadAsPanoId", FieldType::Boolean),
        ]
    );
    let blank = Location {
        pano_id: Some("".into()),
        created_at: 7,
        ..Location::default()
    };
    let row = RowRef::from_loc(&blank);
    assert_eq!(row.resolve_field("panoId"), None);
    assert_eq!(row.resolve_field("tags"), None);
    assert_eq!(row.resolve_field("modifiedAt"), None);
    assert_eq!(row.resolve_field("tagCount"), Some(serde_json::json!(0)));
    assert_eq!(row.resolve_field("createdAt"), Some(serde_json::json!(7.0)));
    assert_eq!(
        row.resolve_field("loadAsPanoId"),
        Some(serde_json::json!(false))
    );
}
