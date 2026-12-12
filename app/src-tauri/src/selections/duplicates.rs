//! Near-duplicate detection and pruning over a location view: a neighborhood read as
//! connected components.

use super::*;
use crate::selections::field_expr::{self, Expr};
use crate::selections::neighborhood::{for_pairs_within, Lookup};
use crate::types::{AppResult, Location};
use mma_algebra::Id;
use std::cmp::Ordering;
use std::collections::HashMap;

/// Every alive row within `distance_m` metres of another, over the whole map. A per-point
/// predicate rather than a pair sweep: the grid is read-only after build, so points are
/// tested in parallel, and each test early-exits on its first neighbour - a dense cluster
/// costs O(1) per member instead of O(members) pair callbacks.
pub(super) fn duplicates(view: &LocView, distance_m: f64) -> IdSet<Location> {
    use rayon::prelude::*;
    let (ids, pts): (Vec<Id<Location>>, Vec<(f64, f64)>) = view
        .alive()
        .map(|row| (row.id(), (row.lat(), row.lng())))
        .unzip();
    if ids.len() < 2 {
        return IdSet::new();
    }
    let lookup = Lookup::build(&pts, distance_m);
    let near: Vec<Id<Location>> = (0..ids.len())
        .into_par_iter()
        .with_min_len(4096)
        .filter(|&pi| {
            let (lat, lng) = pts[pi];
            lookup.for_each_near(lat, lng, |pj| pj != pi)
        })
        .map(|pi| ids[pi])
        .collect();
    near.into_iter().collect()
}

impl Scope<'_, '_> {
    /// Transitive (connected-component) spatial grouping. Two locations are linked when within
    /// `distance_m` metres; each returned group is a connected component of size >= 2. Same
    /// grid broad-phase as `duplicates`, but union-find preserves the partition
    /// instead of flattening to a membership set. Chains collapse: A~B, B~C => {A,B,C} even
    /// if A and C are out of range. Output is deterministic: ids ascending within each group,
    /// groups ordered by first id.
    pub fn duplicate_groups(&self, distance_m: f64) -> Vec<Vec<Id<Location>>> {
        struct Pt {
            lat: f64,
            lng: f64,
            id: Id<Location>,
        }
        let mut points: Vec<Pt> = Vec::new();
        for row in self.rows() {
            points.push(Pt {
                lat: row.lat(),
                lng: row.lng(),
                id: row.id(),
            });
        }

        let n = points.len();
        if n < 2 {
            return Vec::new();
        }

        // Union-find with path halving and union by size.
        fn find(parent: &mut [usize], mut x: usize) -> usize {
            while parent[x] != x {
                parent[x] = parent[parent[x]];
                x = parent[x];
            }
            x
        }
        let mut uf: (Vec<usize>, Vec<u32>) = ((0..n).collect(), vec![1; n]);

        for_pairs_within(
            n,
            |i| (points[i].lat, points[i].lng),
            distance_m,
            &mut uf,
            |uf, pi, pj| {
                let ra = find(&mut uf.0, pi);
                let rb = find(&mut uf.0, pj);
                if ra != rb {
                    let (small, big) = if uf.1[ra] < uf.1[rb] {
                        (ra, rb)
                    } else {
                        (rb, ra)
                    };
                    uf.0[small] = big;
                    uf.1[big] += uf.1[small];
                }
            },
        );
        let mut parent = uf.0;

        let mut comps: HashMap<usize, Vec<Id<Location>>> = HashMap::new();
        for (pi, point) in points.iter().enumerate() {
            let r = find(&mut parent, pi);
            comps.entry(r).or_default().push(point.id);
        }

        let mut groups: Vec<Vec<Id<Location>>> = comps
            .into_values()
            .filter(|g| g.len() >= 2)
            .map(|mut g| {
                g.sort_unstable();
                g
            })
            .collect();
        groups.sort_unstable_by_key(|g| g[0]);
        groups
    }

    /// Every location here ranked the way a merge picks the one it keeps, best first.
    pub fn duplicate_ranking(&self, score: &Expr) -> Vec<Scored> {
        let mut locations: Vec<Location> = self.rows().map(|row| row.to_location()).collect();
        locations.sort_by(|a, b| better(b, a, score));
        locations
            .iter()
            .map(|location| Scored {
                id: location.id,
                score: duplicate_score(location, score),
            })
            .collect()
    }
}

/// A location and its duplicate score, `null` where the score cannot rate it.
#[derive(Debug, PartialEq, serde::Serialize, specta::Type)]
pub struct Scored {
    pub id: Id<Location>,
    pub score: Option<f64>,
}

/// The default duplicate score: how finished a location is. Doubles as the placeholder
/// the map settings input shows when a map states no preference of its own.
pub const DEFAULT_DUPLICATE_SCORE: &str = "tagCount + has(panoId) + loadAsPanoId + (heading != 0)";

/// The map's duplicate preference, or the built-in default when it states none. Merge
/// and prune both rank through this, so a map has one answer to "which duplicate is the
/// better one", not two.
pub fn parse_duplicate_score(src: Option<&str>) -> AppResult<Expr> {
    let src = src.map(str::trim).filter(|s| !s.is_empty());
    Ok(field_expr::parse(src.unwrap_or(DEFAULT_DUPLICATE_SCORE))?)
}

/// Which of two duplicates is the better one to keep, greatest first. `created_at` and
/// `id` are reversed so the older and the lower win ties. A location the expression
/// cannot score ranks below every one it can.
pub fn better(a: &Location, b: &Location, score: &Expr) -> Ordering {
    // eval never yields NaN, so partial_cmp is total.
    duplicate_score(a, score)
        .partial_cmp(&duplicate_score(b, score))
        .unwrap_or(Ordering::Equal)
        .then_with(|| b.created_at.cmp(&a.created_at))
        .then_with(|| b.id.cmp(&a.id))
}

/// How `location` scores as a duplicate, or `None` where the expression cannot rate it.
pub fn duplicate_score(location: &Location, score: &Expr) -> Option<f64> {
    let row = RowRef::from_loc(location);
    field_expr::eval(score, &|name| row.resolve_field(name))
}

/// Prune duplicates. `locs` is the resolved selection. Returns ids to remove.
/// - <= 25 m: relevance prune - each radius cluster keeps its best-scored location
///   (see [`better`]), rest pruned.
/// - > 25 m: greedy max-thinning - repeatedly drop the location with the most in-range
///   > neighbours until no two survivors are within `distance_m`.
pub fn prune_duplicates(locs: &[Location], distance_m: f64, score: &Expr) -> Vec<Id<Location>> {
    let locs: Vec<&Location> = locs.iter().collect();
    if locs.len() < 2 {
        return Vec::new();
    }
    if distance_m > 25.0 {
        prune_thinning(&locs, distance_m)
    } else {
        prune_relevance(&locs, distance_m, score)
    }
}

/// Symmetric within-distance neighbour lists (indices into `locs`).
pub(super) fn neighbor_lists(locs: &[&Location], distance_m: f64) -> Vec<Vec<usize>> {
    let mut out: Vec<Vec<usize>> = vec![Vec::new(); locs.len()];
    for_pairs_within(
        locs.len(),
        |i| (locs[i].lat, locs[i].lng),
        distance_m,
        &mut out,
        |out, pi, pj| {
            out[pi].push(pj);
            out[pj].push(pi);
        },
    );
    out
}

pub(super) fn prune_relevance(
    locs: &[&Location],
    distance_m: f64,
    score: &Expr,
) -> Vec<Id<Location>> {
    let neighbors = neighbor_lists(locs, distance_m);
    let mut pruned = vec![false; locs.len()];
    let mut out = Vec::new();
    for i in 0..locs.len() {
        if pruned[i] {
            continue;
        }
        let mut cluster: Vec<usize> = vec![i];
        cluster.extend(neighbors[i].iter().copied().filter(|&j| !pruned[j]));
        if cluster.len() < 2 {
            continue;
        }
        let survivor = *cluster
            .iter()
            .max_by(|&&a, &&b| better(locs[a], locs[b], score))
            .unwrap();
        for &j in &cluster {
            if j != survivor {
                pruned[j] = true;
                out.push(locs[j].id);
            }
        }
    }
    out
}

pub(super) fn prune_thinning(locs: &[&Location], distance_m: f64) -> Vec<Id<Location>> {
    let n = locs.len();
    let neighbors = neighbor_lists(locs, distance_m);
    let mut deg: Vec<u32> = neighbors.iter().map(|v| v.len() as u32).collect();
    let mut removed = vec![false; n];
    // Bucket queue by degree: O(n + m) total instead of an O(n) max-scan per round.
    // A degree drop re-files the node; the entry left in the old bucket goes stale
    // and is skipped on pop (deg mismatch), so no in-place removal is needed.
    let max_deg = deg.iter().copied().max().unwrap_or(0) as usize;
    let mut buckets: Vec<Vec<usize>> = vec![Vec::new(); max_deg + 1];
    for i in 0..n {
        if deg[i] > 0 {
            buckets[deg[i] as usize].push(i);
        }
    }
    let mut cur = max_deg;
    while cur > 0 {
        let Some(i) = buckets[cur].pop() else {
            cur -= 1;
            continue;
        };
        if removed[i] || deg[i] as usize != cur {
            continue;
        }
        removed[i] = true;
        deg[i] = 0;
        for &u in &neighbors[i] {
            if !removed[u] && deg[u] > 0 {
                deg[u] -= 1;
                if deg[u] > 0 {
                    buckets[deg[u] as usize].push(u);
                }
            }
        }
    }
    (0..n).filter(|&i| removed[i]).map(|i| locs[i].id).collect()
}
