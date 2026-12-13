use super::*;
use crate::selections::{
    FieldRegistry, KeySpec, LocView, NumericBinning, Records, Selection, Selector,
};
use crate::store::engine::{Tracked, ValueRecord};
use crate::store::maps::FieldDef;
use crate::test_util::Fx;
use crate::types::{Location, LocationFlags, RawExtra};
use mma_algebra::Id;
use serde_json::json;
use std::collections::HashMap;

type Row = Location;

/// A location holding `pairs`: the built-in fields in their columns, the rest in `extra`.
fn json_row(pairs: &[(&str, Value)]) -> Row {
    let mut row = Location::default();
    let mut extra = serde_json::Map::new();
    for (key, value) in pairs {
        match *key {
            "heading" => row.heading = value.as_f64().unwrap(),
            "panoId" => row.pano_id = value.as_str().map(Into::into),
            "loadAsPanoId" => row
                .flags
                .set(LocationFlags::LOAD_AS_PANO_ID, value.as_bool().unwrap()),
            "tagCount" => row.tags = (0..value.as_f64().unwrap() as u32).map(Id::new).collect(),
            "tags" => row.tags = serde_json::from_value(value.clone()).unwrap(),
            _ => {
                extra.insert((*key).to_string(), value.clone());
            }
        }
    }
    if !extra.is_empty() {
        row.extra = RawExtra::from_string(Value::Object(extra).to_string());
    }
    row
}

fn row(pairs: &[(&str, f64)]) -> Row {
    let pairs: Vec<_> = pairs.iter().map(|(k, v)| (*k, json!(v))).collect();
    json_row(&pairs)
}

fn parse(src: &str) -> ExprResult<Expr> {
    src.parse()
}

fn run(src: &str, fields: &Row) -> Option<f64> {
    parse(src).unwrap().number(&RowRef::from_loc(fields))
}

fn value(src: &str, fields: &Row) -> Option<Value> {
    parse(src).unwrap().value(&RowRef::from_loc(fields))
}

fn holds(src: &str, fields: &Row) -> bool {
    parse(src).unwrap().holds(&RowRef::from_loc(fields))
}

#[test]
fn constants_and_arithmetic_follow_precedence() {
    let none = row(&[]);
    assert_eq!(run("1 + 2 * 3", &none), Some(7.0));
    assert_eq!(run("(1 + 2) * 3", &none), Some(9.0));
    assert_eq!(run("-4 + 10", &none), Some(6.0));
    assert_eq!(run("10 % 4", &none), Some(2.0));
    assert_eq!(run("7 / 2", &none), Some(3.5));
    assert_eq!(run(".5 + 1", &none), Some(1.5));
}

#[test]
fn field_references_read_the_row() {
    let r = row(&[("a", 10.0), ("heading", 350.0)]);
    assert_eq!(run("a * 2", &r), Some(20.0));
    assert_eq!(run("mod(heading + 20, 360)", &r), Some(10.0));
}

#[test]
fn functions_match_the_js_originals() {
    let none = row(&[]);
    assert_eq!(run("mod(-10, 360)", &none), Some(350.0));
    assert_eq!(run("clamp(500, 0, 360)", &none), Some(360.0));
    assert_eq!(run("clamp(-5, 0, 360)", &none), Some(0.0));
    assert_eq!(run("abs(-3)", &none), Some(3.0));
    assert_eq!(run("min(2, 9)", &none), Some(2.0));
    assert_eq!(run("max(2, 9)", &none), Some(9.0));
    assert_eq!(run("round(2.5)", &none), Some(3.0));
    assert_eq!(run("round(-2.5)", &none), Some(-2.0));
    assert_eq!(run("floor(-2.5)", &none), Some(-3.0));
}

#[test]
fn a_missing_field_or_non_finite_result_skips_the_row() {
    let r = row(&[("a", 1.0)]);
    assert_eq!(run("b + 1", &r), None);
    assert_eq!(run("a / 0", &r), None);
    assert_eq!(run("0 / 0", &r), None);
}

fn err(src: &str) -> ExprError {
    parse(src).unwrap_err()
}

#[test]
fn syntax_errors_name_the_problem() {
    assert_eq!(err("1 +"), ExprError::UnexpectedEnd);
    assert_eq!(
        err("foo(1)"),
        ExprError::UnknownFunction { name: "foo".into() }
    );
    assert_eq!(
        err("mod(1)"),
        ExprError::WrongArgCount {
            name: "mod".into(),
            expected: 2
        }
    );
    assert_eq!(
        err("abs(1, 2)"),
        ExprError::WrongArgCount {
            name: "abs".into(),
            expected: 1
        }
    );
    assert_eq!(
        err("(1 + 2"),
        ExprError::ExpectedSymbol { symbol: ")".into() }
    );
    assert_eq!(err("1 2"), ExprError::TrailingToken { token: "2".into() });
    assert_eq!(
        err("a $ b"),
        ExprError::UnexpectedCharacter {
            character: "$".into(),
            position: 2
        }
    );
    assert_eq!(err("1."), ExprError::InvalidNumber { position: 0 });
    assert_eq!(err(")"), ExprError::UnexpectedToken { token: ")".into() });
}

/// Every kind the TS renderer switches on; both sides must list the same set.
#[test]
fn every_kind_serialises_with_its_parameters() {
    let json = |src: &str| serde_json::to_value(err(src)).unwrap();
    assert_eq!(
        json("1."),
        json!({ "kind": "invalidNumber", "position": 0 })
    );
    assert_eq!(json("\"abc"), json!({ "kind": "unterminatedString" }));
    assert_eq!(
        json("a $ b"),
        json!({ "kind": "unexpectedCharacter", "character": "$", "position": 2 })
    );
    assert_eq!(
        json("(1 + 2"),
        json!({ "kind": "expectedSymbol", "symbol": ")" })
    );
    assert_eq!(json("1 < 2 < 3"), json!({ "kind": "chainedComparison" }));
    assert_eq!(json("1 +"), json!({ "kind": "unexpectedEnd" }));
    assert_eq!(json("< 2"), json!({ "kind": "missingLeftOperand" }));
    assert_eq!(
        json("has(1)"),
        json!({ "kind": "takesFieldName", "name": "has" })
    );
    assert_eq!(
        json("foo(1)"),
        json!({ "kind": "unknownFunction", "name": "foo" })
    );
    assert_eq!(
        json("abs(1, 2)"),
        json!({ "kind": "wrongArgCount", "name": "abs", "expected": 1 })
    );
    assert_eq!(
        json(")"),
        json!({ "kind": "unexpectedToken", "token": ")" })
    );
    assert_eq!(
        json("1 2"),
        json!({ "kind": "trailingToken", "token": "2" })
    );
}

#[test]
fn the_live_check_reports_a_syntax_error_or_else_an_unknown_field() {
    let names = Names::builtins();
    let check = |src: &str, grammar: Grammar| grammar.check(src, Some(&names));
    let sound = Checked {
        error: None,
        unknown_field: None,
    };
    assert_eq!(check("heading + 1", Grammar::Expr), sound);
    assert_eq!(
        check("a +", Grammar::Expr).error,
        Some(ExprError::UnexpectedEnd)
    );
    assert_eq!(
        check("heading + `sun azimuth`", Grammar::Expr),
        Checked {
            error: None,
            unknown_field: Some("sun azimuth".into())
        }
    );
    assert_eq!(Grammar::Expr.check("anything + 1", None), sound);
    assert_eq!(check("desc(heading)", Grammar::Rank), sound);
    assert_eq!(
        check("desc(heading)", Grammar::Expr).error,
        Some(ExprError::UnknownFunction {
            name: "desc".into()
        })
    );
}

#[test]
fn comparisons_yield_one_or_zero_so_a_predicate_is_a_score_term() {
    let r = row(&[("heading", 90.0), ("tagCount", 3.0)]);
    assert_eq!(run("heading != 0", &r), Some(1.0));
    assert_eq!(run("heading == 0", &r), Some(0.0));
    assert_eq!(run("tagCount >= 3", &r), Some(1.0));
    assert_eq!(run("tagCount > 3", &r), Some(0.0));
    assert_eq!(run("tagCount <= 2", &r), Some(0.0));
    assert_eq!(run("tagCount < 9", &r), Some(1.0));
    assert_eq!(run("tagCount + 5 * (heading != 0)", &r), Some(8.0));
}

#[test]
fn comparisons_bind_looser_than_arithmetic() {
    let r = row(&[("a", 2.0)]);
    assert_eq!(run("a + 1 == 3", &r), Some(1.0));
    assert_eq!(run("a * 2 > 3", &r), Some(1.0));
    assert_eq!(err("1 < 2 < 3"), ExprError::ChainedComparison);
    assert_eq!(run("(1 < 2) < 3", &row(&[])), Some(1.0));
}

#[test]
fn a_comparison_the_row_cannot_answer_is_false_not_a_skip() {
    let r = row(&[("a", 1.0)]);
    // `b + 1` alone skips the row; as a comparison operand it just loses.
    assert_eq!(run("b + 1", &r), None);
    assert_eq!(run("b == 1", &r), Some(0.0));
    assert_eq!(run("b != 1", &r), Some(0.0));
    assert_eq!(run("a + (b > 0)", &r), Some(1.0));
}

#[test]
fn has_reports_presence_without_skipping() {
    let r = json_row(&[("panoId", json!("abc")), ("zero", json!(0))]);
    assert_eq!(run("has(panoId)", &r), Some(1.0));
    assert_eq!(run("has(missing)", &r), Some(0.0));
    assert_eq!(run("has(zero)", &r), Some(1.0));
    // A non-numeric field is still present, which bare arithmetic could never say.
    assert_eq!(run("panoId + 1", &r), None);
}

#[test]
fn strings_compare_as_strings() {
    let r = json_row(&[("panoId", json!("abc"))]);
    assert_eq!(run("panoId == \"abc\"", &r), Some(1.0));
    assert_eq!(run("panoId == \"xyz\"", &r), Some(0.0));
    assert_eq!(run("panoId != \"xyz\"", &r), Some(1.0));
    assert_eq!(run("\"a\\\"b\" == \"a\\\"b\"", &r), Some(1.0));
}

#[test]
fn if_evaluates_only_the_branch_it_takes() {
    let r = row(&[("a", 4.0)]);
    assert_eq!(run("if(1, 2, 3)", &r), Some(2.0));
    assert_eq!(run("if(0, 2, 3)", &r), Some(3.0));
    // The untaken branch references a missing field and must not skip the row.
    assert_eq!(run("if(has(a), a * 2, missing)", &r), Some(8.0));
    assert_eq!(run("if(has(missing), missing, a)", &r), Some(4.0));
}

#[test]
fn the_prune_default_is_expressible() {
    let src = "tagCount + has(panoId) + loadAsPanoId + (heading != 0)";
    let best = json_row(&[
        ("tagCount", json!(2)),
        ("panoId", json!("abc")),
        ("loadAsPanoId", json!(true)),
        ("heading", json!(90)),
    ]);
    let bare = json_row(&[
        ("tagCount", json!(0)),
        ("loadAsPanoId", json!(false)),
        ("heading", json!(0)),
    ]);
    assert_eq!(run(src, &best), Some(5.0));
    assert_eq!(run(src, &bare), Some(0.0));
}

#[test]
fn boolean_literals_compare_against_a_boolean_field() {
    let on = json_row(&[("loadAsPanoId", json!(true))]);
    let off = json_row(&[("loadAsPanoId", json!(false))]);
    assert_eq!(run("loadAsPanoId == true", &on), Some(1.0));
    assert_eq!(run("loadAsPanoId == true", &off), Some(0.0));
    assert_eq!(run("loadAsPanoId != false", &on), Some(1.0));
    assert_eq!(run("if(loadAsPanoId == true, 5, 1)", &on), Some(5.0));
    assert_eq!(run("true + false", &on), Some(1.0));
}

#[test]
fn a_field_reads_as_a_number_the_way_a_filter_reads_it() {
    let quoted = json_row(&[("elevation", json!("1200"))]);
    let native = json_row(&[("elevation", json!(1200))]);
    assert_eq!(run("elevation * 2", &quoted), Some(2400.0));
    assert_eq!(run("elevation * 2", &quoted), run("elevation * 2", &native));

    let listed = json_row(&[("stops", json!(["a", "b", "c"]))]);
    assert_eq!(run("stops + 1", &listed), Some(4.0));
    assert_eq!(run("stops > 2", &listed), Some(1.0));

    let word = json_row(&[("elevation", json!("high"))]);
    assert_eq!(run("elevation * 2", &word), None);
}

#[test]
fn new_syntax_errors_name_the_problem() {
    assert_eq!(
        err("has(1)"),
        ExprError::TakesFieldName { name: "has".into() }
    );
    assert_eq!(
        err("if(1, 2)"),
        ExprError::WrongArgCount {
            name: "if".into(),
            expected: 3
        }
    );
    assert_eq!(err("< 2"), ExprError::MissingLeftOperand);
    assert_eq!(err("\"abc"), ExprError::UnterminatedString);
}

fn roundtrip(src: &str) -> String {
    let expr = parse(src).unwrap();
    let printed = expr.to_string();
    assert_eq!(parse(&printed).unwrap(), expr, "{src} printed as {printed}");
    printed
}

#[test]
fn an_expression_prints_text_that_parses_back_to_itself() {
    for (src, printed) in [
        ("a+b*c", "a + b * c"),
        ("(a+b)*c", "(a + b) * c"),
        ("a-(b-c)", "a - (b - c)"),
        ("a - b - c", "a - b - c"),
        ("-a", "-a"),
        ("-(a + 1)", "-(a + 1)"),
        ("- 5", "-5"),
        ("a - -5", "a - -5"),
        ("1e21", "1e+21"),
        ("1.5e-7", "1.5e-7"),
        ("2.0", "2"),
        ("!has(a)", "!has(a)"),
        ("!(a > 1)", "!(a > 1)"),
        ("!a > 1", "!a > 1"),
        ("a > 1 && b < 2 || c == 3", "a > 1 && b < 2 || c == 3"),
        ("a > 1 && (b < 2 || c == 3)", "a > 1 && (b < 2 || c == 3)"),
        ("(a > 1) + 1", "(a > 1) + 1"),
        ("local(datetime) > 5", "local(datetime) > 5"),
        (
            "between(monthDay(local(d)), \"12-01\", \"02-01\")",
            "between(monthDay(local(d)), \"12-01\", \"02-01\")",
        ),
        ("`Coverage Date` > 1", "`Coverage Date` > 1"),
        ("`plain`", "plain"),
        ("`true`", "`true`"),
        ("`null` + `false`", "`null` + `false`"),
        ("`a\\`b\\\\c`", "`a\\`b\\\\c`"),
        (
            "`pa\u{ed}s` == \"M\u{e9}xico\"",
            "`pa\u{ed}s` == \"M\u{e9}xico\"",
        ),
        (
            "x == \"say \\\"hi\\\" \\\\ bye\"",
            "x == \"say \\\"hi\\\" \\\\ bye\"",
        ),
        ("x == null", "x == null"),
        (
            "if(contains(tags, 7), true, false)",
            "if(contains(tags, 7), true, false)",
        ),
    ] {
        assert_eq!(roundtrip(src), printed);
    }
}

#[test]
fn a_backquoted_name_reads_any_field() {
    let r = json_row(&[("Coverage Date", json!(3)), ("pano-date", json!(4))]);
    assert_eq!(run("`Coverage Date` + `pano-date`", &r), Some(7.0));
    assert!(holds("has(`Coverage Date`)", &r));
    assert_eq!(
        parse("`open"),
        Err(ExprError::UnterminatedString),
        "an open backquote is an unterminated name"
    );
}

#[test]
fn a_test_the_row_cannot_answer_is_unknown_and_stays_unknown_under_not() {
    let r = json_row(&[("a", json!(1)), ("tags", json!([7, 8]))]);
    assert!(holds("!has(b)", &r));
    assert!(!holds("b != 1", &r));
    assert!(!holds("!(b == 1)", &r));
    assert!(!holds("!contains(b, 7)", &r));
    assert!(holds("!contains(tags, 9)", &r));
    assert!(!holds("contains(a, 1)", &r));
    assert!(!holds("!contains(a, 1)", &r));
}

#[test]
fn and_and_or_follow_three_valued_logic() {
    let r = row(&[("a", 1.0)]);
    let (yes, no, unknown) = ("a == 1", "a == 2", "b == 1");
    assert!(holds(&format!("{yes} || {unknown}"), &r));
    assert!(!holds(&format!("{no} || {unknown}"), &r));
    assert!(!holds(&format!("!({no} || {unknown})"), &r));
    assert!(!holds(&format!("{yes} && {unknown}"), &r));
    assert!(holds(&format!("!({no} && {unknown})"), &r));
    assert!(!holds(&format!("!({yes} && {unknown})"), &r));
    assert_eq!(run(&format!("({yes} && {unknown}) + 1"), &r), Some(1.0));
}

#[test]
fn between_ranges_inclusively_and_a_reversed_range_holds_nothing() {
    let r = row(&[("a", 5.0)]);
    assert!(holds("between(a, 5, 9)", &r));
    assert!(holds("between(a, 1, 5)", &r));
    assert!(!holds("between(a, 6, 9)", &r));
    assert!(!holds("between(a, 9, 1)", &r));
}

#[test]
fn a_range_over_a_cycle_wraps_past_its_end() {
    let december = json_row(&[("d", json!("2021-12")), ("t", json!(23 * 3600 + 30 * 60))]);
    assert!(holds(
        "between(monthDay(d), \"11-15\", \"02-01\")",
        &december
    ));
    assert!(!holds(
        "between(monthDay(d), \"02-01\", \"11-15\")",
        &december
    ));
    assert!(holds(
        "between(timeOfDay(t), \"22:00\", \"02:00\")",
        &december
    ));
    assert!(!holds(
        "between(timeOfDay(t), \"02:00\", \"22:00\")",
        &december
    ));
    assert!(!holds(
        "between(timeOfDay(d), \"00:00\", \"23:59\")",
        &december
    ));
}

#[test]
fn the_local_clock_reads_a_timestamp_in_the_rows_own_timezone() {
    let noon_utc = 1_600_000_000.0 - 1_600_000_000.0 % 86_400.0 + 12.0 * 3600.0;
    let tokyo = json_row(&[("at", json!(noon_utc)), ("timezone", json!("Asia/Tokyo"))]);
    assert!(holds(
        "between(timeOfDay(at), \"12:00\", \"12:00\")",
        &tokyo
    ));
    assert!(holds(
        "between(timeOfDay(local(at)), \"21:00\", \"21:00\")",
        &tokyo
    ));
    let nowhere = json_row(&[("at", json!(noon_utc))]);
    assert!(!holds("local(at) > 0", &nowhere));
    assert!(holds("at > 0", &nowhere));
    assert_eq!(
        parse("local(1)"),
        Err(ExprError::TakesFieldName {
            name: "local".into()
        })
    );
}

#[test]
fn an_expression_comes_to_text_a_truth_or_a_list_as_well_as_a_number() {
    let r = json_row(&[
        ("altitude", json!(1200)),
        ("country", json!("FR")),
        ("tags", json!([7, 8])),
    ]);
    assert_eq!(value("country", &r), Some(json!("FR")));
    assert_eq!(
        value("if(altitude > 1000, \"high\", \"low\")", &r),
        Some(json!("high"))
    );
    assert_eq!(value("altitude > 1000", &r), Some(json!(true)));
    assert_eq!(
        value("!has(missing) && altitude < 5", &r),
        Some(json!(false))
    );
    assert_eq!(value("tags", &r), Some(json!([7, 8])));
    assert_eq!(value("altitude / 0", &r), None);
    assert_eq!(value("missing", &r), None);
    assert_eq!(value("missing > 1", &r), None);
    assert_eq!(value("!(missing > 1)", &r), None);
    assert_eq!(value("\"5\" + 1", &r), Some(json!(6)));
    assert_eq!(value("null", &r), None);
    assert_eq!(
        value("if(country == \"FR\", country, 1) == \"FR\"", &r),
        Some(json!(true))
    );
}

/// Every stored filter test with the expression it spells.
fn stored_tests() -> Vec<(Value, &'static str)> {
    vec![
        (json!({"op": "has"}), "has(f)"),
        (json!({"op": "nothas"}), "!has(f)"),
        (json!({"op": "eq", "value": 0}), "f == 0"),
        (json!({"op": "eq", "value": "BR"}), "f == \"BR\""),
        (json!({"op": "eq", "value": true}), "f == true"),
        (json!({"op": "neq", "value": 2.5}), "f != 2.5"),
        (json!({"op": "contains", "value": 7}), "contains(f, 7)"),
        (json!({"op": "notcontains", "value": 7}), "!contains(f, 7)"),
        (json!({"op": "gt", "value": 1, "tzLocal": false}), "f > 1"),
        (
            json!({"op": "lt", "value": 1, "tzLocal": true}),
            "local(f) < 1",
        ),
        (
            json!({"op": "gte", "value": -1, "tzLocal": false}),
            "f >= -1",
        ),
        (
            json!({"op": "lte", "value": "2020-03", "tzLocal": false}),
            "f <= \"2020-03\"",
        ),
        (
            json!({"op": "between", "lo": 1, "hi": 2, "tzLocal": false}),
            "between(f, 1, 2)",
        ),
        (
            json!({"op": "between", "lo": 1, "hi": 2, "tzLocal": true}),
            "between(local(f), 1, 2)",
        ),
        (
            json!({"op": "between_anyyear", "lo": "12-01", "hi": "02-01", "tzLocal": false}),
            "between(monthDay(f), \"12-01\", \"02-01\")",
        ),
        (
            json!({"op": "between_anytime", "lo": "22:00", "hi": "02:00", "tzLocal": true}),
            "between(timeOfDay(local(f)), \"22:00\", \"02:00\")",
        ),
    ]
}

#[test]
fn every_stored_filter_test_spells_one_expression_and_back() {
    for (stored, text) in stored_tests() {
        let test: FilterOp = serde_json::from_value(stored).unwrap();
        let expr = test.expr("f");
        assert_eq!(expr.to_string(), text);
        assert_eq!(parse(text).unwrap(), expr);
        assert_eq!(FilterOp::spelling(&expr), Some(("f".to_string(), test)));
    }
}

#[test]
fn only_a_test_a_stored_filter_says_exactly_has_a_spelling() {
    for text in [
        "f + 1 > 2",
        "f > g",
        "!(f == 1)",
        "local(f) == 1",
        "contains(local(f), 1)",
        "between(monthDay(f), 1, 2)",
        "abs(f) > 1",
        "f > 1 && f < 3",
        "f",
    ] {
        assert_eq!(FilterOp::spelling(&parse(text).unwrap()), None, "{text}");
    }
}

#[test]
fn a_where_that_is_one_field_test_ships_as_its_filter() {
    let built = |text: &str| {
        Selection::of(Selector::Where {
            expr: parse(text).unwrap(),
        })
    };
    let unpanned = built("heading == 0");
    assert_eq!(unpanned, Selection::of(Selector::unpanned()));
    assert_eq!(unpanned.key, "filter:heading:eq:0");
    assert_eq!(
        built("contains(tags, 7)").selector.member_test(),
        Some(("tags", 7))
    );
    let free = built("heading == 0 || has(panoId)");
    assert!(matches!(free.selector, Selector::Where { .. }));
    assert_eq!(free.key, "where:heading == 0 || has(panoId)");
}

#[test]
fn a_where_selector_travels_as_its_text() {
    let selector = Selector::Where {
        expr: parse("a>1&&has(b)").unwrap(),
    };
    let stored = serde_json::to_value(&selector).unwrap();
    assert_eq!(stored, json!({"type": "Where", "expr": "a > 1 && has(b)"}));
    assert_eq!(
        serde_json::from_value::<Selector>(stored).unwrap(),
        selector
    );
}

#[test]
fn text_that_is_no_expression_fails_to_deserialize() {
    let read = |selector: Value| serde_json::from_value::<Selector>(selector);
    assert!(read(json!({"type": "Where", "expr": "a >"})).is_err());
    assert!(read(
        json!({"type": "Ranked", "selection": null, "expr": "a >", "k": 3, "ascending": false})
    )
    .is_err());
    assert!(serde_json::from_value::<Rank>(json!("desc(a >)")).is_err());
}

#[test]
fn quoted_text_matches_the_shared_mirror_cases() {
    let cases: Value =
        serde_json::from_str(include_str!("../../../test/fixtures/mirrors.json")).unwrap();
    let quoting = &cases["exprQuoting"];
    for case in quoting["fields"].as_array().unwrap() {
        let (key, text) = (case[0].as_str().unwrap(), case[1].as_str().unwrap());
        assert_eq!(parse(text), Ok(Expr::field(key, Clock::Utc)), "{text}");
    }
}

fn field_def(def: Value) -> FieldDef {
    serde_json::from_value(def).unwrap()
}

/// Rows numbered from 1, each holding its `pairs`.
fn rows(each: &[&[(&str, Value)]]) -> Vec<Row> {
    let numbered = each.iter().zip(1..);
    numbered
        .map(|(pairs, id)| Location {
            id: Id::new(id),
            ..json_row(pairs)
        })
        .collect()
}

fn headings() -> Vec<Row> {
    rows(
        &[350, 0, 10, 100, 200]
            .map(|heading| [("heading", json!(heading))])
            .each_ref()
            .map(|r| &r[..]),
    )
}

/// The ids of `rows` that `text` selects, read through `names`.
fn selected(rows: &[Row], names: Names, text: &str) -> Vec<u32> {
    let (dead, patches) = Default::default();
    let view = LocView::new(None, &dead, &patches, rows, None, names);
    let selector = Selection::of(Selector::Where {
        expr: parse(text).unwrap(),
    })
    .selector;
    let ids = view.select(&selector).ids();
    ids.iter().map(Id::get).collect()
}

#[test]
fn a_range_on_a_circular_field_wraps_only_when_its_bounds_leave_the_cycle_or_run_backwards() {
    let names = Names::builtins;
    let none = Vec::<u32>::new();
    let mut rows = headings();
    rows.push(Location {
        id: Id::new(6),
        heading: -170.0,
        ..Default::default()
    });
    assert_eq!(
        selected(&rows, names(), "between(heading, 330, 30)"),
        [1, 2, 3]
    );
    assert_eq!(
        selected(&rows, names(), "between(heading, -30, 30)"),
        [1, 2, 3]
    );
    assert_eq!(selected(&rows, names(), "between(heading, 270, 360)"), [1]);
    assert_eq!(
        selected(&rows, names(), "between(heading, 0, 360)"),
        [1, 2, 3, 4, 5]
    );
    assert_eq!(
        selected(&rows, names(), "between(heading, 30, 330)"),
        [4, 5]
    );
    assert_eq!(selected(&rows, names(), "between(heading, 0, 20)"), [2, 3]);
    assert_eq!(selected(&rows, names(), "between(heading, 350, 350)"), [1]);
    assert_eq!(selected(&rows, names(), "heading >= 350"), [1]);
    assert_eq!(
        selected(&rows, names(), "between(heading + 0, 330, 30)"),
        none
    );
    assert_eq!(selected(&rows, names(), "between(heading, 190, 200)"), [5]);
    assert_eq!(selected(&rows, names(), "between(heading, 185, 195)"), none);
    assert_eq!(
        selected(&rows, names(), "between(heading, 180, -160)"),
        [5, 6]
    );
}

#[test]
fn a_row_without_the_field_is_in_no_range_over_it_however_wide() {
    let defs = HashMap::from([(
        "bearing".to_string(),
        field_def(json!({"type": "number", "comparison": {"type": "circular", "period": 360}})),
    )]);
    let (plugins, records) = (HashMap::new(), Records::new());
    let names = || Names::new(FieldRegistry::new(&defs), &plugins, &records);
    let rows = rows(&[
        &[("bearing", json!(10))],
        &[],
        &[("bearing", json!("north"))],
    ]);
    assert_eq!(selected(&rows, names(), "between(bearing, -400, 400)"), [1]);
    assert_eq!(selected(&rows, names(), "between(bearing, 0, 360)"), [1]);
    assert_eq!(
        selected(&rows, names(), "!between(bearing, -400, 400)"),
        Vec::<u32>::new()
    );
}

#[test]
fn width_bins_over_a_circular_field_hold_each_row_once() {
    let rows = headings();
    let bins = [(0, 90), (90, 180), (180, 270), (270, 360)];
    let held: Vec<Vec<u32>> = bins
        .iter()
        .map(|(lo, hi)| {
            selected(
                &rows,
                Names::builtins(),
                &format!("heading >= {lo} && between(heading, {lo}, {hi}) && heading != {hi}"),
            )
        })
        .collect();
    assert_eq!(held, [vec![2, 3], vec![4], vec![5], vec![1]]);
    let whole: Vec<Vec<u32>> = bins
        .iter()
        .map(|(lo, hi)| {
            selected(
                &rows,
                Names::builtins(),
                &format!("between(heading, {lo}, {hi})"),
            )
        })
        .collect();
    assert_eq!(whole, [vec![2, 3], vec![4], vec![5], vec![1]]);
}

#[test]
fn a_bound_range_prints_as_the_range_it_was_written_as() {
    let expr = parse("!between(heading, 330, 30)").unwrap();
    let bound = expr.bind(&Names::builtins());
    assert_ne!(bound, expr);
    assert_eq!(bound.to_string(), "!between(heading, 330, 30)");
}

#[test]
fn a_fields_own_declaration_decides_whether_its_range_wraps() {
    let circular =
        || field_def(json!({"type": "number", "comparison": {"type": "circular", "period": 360}}));
    let defs = HashMap::from([("bearing".to_string(), circular())]);
    let plugins = HashMap::from([("sunAzimuth".to_string(), circular())]);
    let (none, records) = (HashMap::new(), Records::new());
    let names = || Names::new(FieldRegistry::new(&defs), &plugins, &records);
    let rows = rows(&[
        &[
            ("bearing", json!(350)),
            ("slope", json!(350)),
            ("sunAzimuth", json!(350)),
        ],
        &[
            ("bearing", json!(100)),
            ("slope", json!(100)),
            ("sunAzimuth", json!(100)),
        ],
    ]);
    assert_eq!(selected(&rows, names(), "between(bearing, 330, 30)"), [1]);
    assert_eq!(
        selected(&rows, names(), "between(sunAzimuth, 330, 30)"),
        [1]
    );
    assert_eq!(
        selected(&rows, names(), "between(slope, 330, 30)"),
        Vec::<u32>::new()
    );
    assert_eq!(selected(&rows, names(), "between(slope, 30, 330)"), [2]);
    assert!(names().knows("sunAzimuth"));
    let unplugged = Names::new(FieldRegistry::new(&defs), &none, &records);
    assert_eq!(
        selected(&rows, unplugged, "between(sunAzimuth, 330, 30)"),
        Vec::<u32>::new()
    );
}

#[test]
fn a_stored_filter_range_wraps_the_way_the_expression_does() {
    let fx = Fx::adds(headings());
    let stored: Selector = serde_json::from_value(json!({
        "type": "Filter",
        "field": "heading",
        "test": {"op": "between", "lo": 330, "hi": 30},
    }))
    .unwrap();
    let ids = fx.view().select(&stored).ids();
    assert_eq!(ids.iter().map(Id::get).collect::<Vec<_>>(), [1, 2, 3]);
    let row_test = stored.row_test(&Names::builtins()).unwrap();
    let kept: Vec<bool> = headings()
        .iter()
        .map(|row| row_test.holds(&RowRef::from_loc(row)))
        .collect();
    assert_eq!(kept, [true, true, true, false, false]);
}

#[test]
fn text_tested_for_in_an_interned_field_is_the_value_of_that_name() {
    let defs = HashMap::new();
    let keep = ValueRecord {
        id: Id::new(7),
        name: Some("Keep".into()),
        ..Default::default()
    };
    let records: Records = HashMap::from([(
        "tags".to_string(),
        Tracked::new(HashMap::from([(keep.id, keep)])),
    )]);
    let plugins = HashMap::new();
    let names = || Names::new(FieldRegistry::new(&defs), &plugins, &records);
    let rows = rows(&[
        &[("tags", json!([7, 8]))],
        &[("tags", json!([8]))],
        &[("uploader", json!("Keep"))],
    ]);
    assert_eq!(selected(&rows, names(), "contains(tags, \"Keep\")"), [1]);
    assert_eq!(selected(&rows, names(), "contains(tags, \" keep \")"), [1]);
    assert_eq!(
        selected(&rows, names(), "contains(tags, \"Missing\")"),
        Vec::<u32>::new()
    );
    assert_eq!(selected(&rows, names(), "!contains(tags, \"Keep\")"), [2]);
    assert_eq!(
        selected(&rows, names(), "contains(uploader, \"Keep\")"),
        [3]
    );
    assert_eq!(
        selected(&rows, Names::builtins(), "contains(tags, \"Keep\")"),
        Vec::<u32>::new()
    );

    let score = crate::selections::parse_duplicate_score(
        Some("contains(tags, \"Keep\") * 10 + tagCount"),
        &names(),
    )
    .unwrap();
    let scores: Vec<_> = rows
        .iter()
        .map(|row| score.number(&RowRef::from_loc(row)))
        .collect();
    assert_eq!(scores, [Some(12.0), Some(1.0), Some(0.0)]);
}

#[test]
fn contains_on_text_is_a_case_sensitive_substring_test() {
    let r = json_row(&[("uploader", json!("Google")), ("n", json!(5))]);
    assert!(holds("contains(uploader, \"oog\")", &r));
    assert!(!holds("contains(uploader, \"OOG\")", &r));
    assert!(holds("!contains(uploader, \"OOG\")", &r));
    assert!(!holds("contains(n, 5)", &r));
    assert!(!holds("!contains(n, 5)", &r));
}

#[test]
fn len_counts_the_members_of_a_list_and_the_characters_of_text() {
    let r = json_row(&[
        ("coverageDates", json!(["2019-01", "2020-02"])),
        ("none", json!([])),
        ("word", json!("h\u{e9}llo")),
        ("n", json!(12)),
    ]);
    assert_eq!(run("len(coverageDates)", &r), Some(2.0));
    assert_eq!(run("len(none)", &r), Some(0.0));
    assert_eq!(run("len(word)", &r), Some(5.0));
    assert_eq!(run("len(n)", &r), None);
    assert_eq!(run("len(missing)", &r), None);
    assert_eq!(
        roundtrip("len(coverageDates) > 1"),
        "len(coverageDates) > 1"
    );
}

#[test]
fn grouping_by_len_makes_one_group_per_count_where_a_list_makes_one_per_member() {
    let rows = rows(&[
        &[("coverageDates", json!(["2019-01", "2020-02"]))],
        &[("coverageDates", json!(["2019-01"]))],
        &[("coverageDates", json!([]))],
        &[("coverageDates", json!(["2021-05", "2022-06"]))],
        &[],
    ]);
    let fx = Fx::adds(rows);
    let view = fx.view();
    let groups = |by: &str, spec: KeySpec| -> Vec<(String, Vec<u32>)> {
        let groups = view.all().partition(&parse(by).unwrap(), &spec);
        groups
            .into_iter()
            .map(|g| (g.key, g.ids.iter().map(|id| id.get()).collect()))
            .collect()
    };
    let named = |pairs: &[(&str, &[u32])]| -> Vec<(String, Vec<u32>)> {
        pairs
            .iter()
            .map(|(key, ids)| (key.to_string(), ids.to_vec()))
            .collect()
    };
    assert_eq!(
        groups("len(coverageDates)", KeySpec::Value),
        named(&[("2", &[1, 4]), ("1", &[2]), ("0", &[3])])
    );
    assert_eq!(
        groups("coverageDates", KeySpec::Value),
        named(&[
            ("2019-01", &[1, 2]),
            ("2020-02", &[1]),
            ("2021-05", &[4]),
            ("2022-06", &[4])
        ])
    );
    assert_eq!(
        groups(
            "if(len(coverageDates) > 1, \"many\", \"few\")",
            KeySpec::Value
        ),
        named(&[("many", &[1, 4]), ("few", &[2, 3, 5])])
    );
    let binned = KeySpec::NumericBin {
        binning: NumericBinning::Width { w: 2.0 },
    };
    assert_eq!(
        groups("len(coverageDates)", binned),
        named(&[("0\u{2013}2", &[2, 3]), ("2\u{2013}4", &[1, 4])])
    );
    let counted = view
        .all()
        .count_by(&[parse("len(coverageDates)").unwrap()], &KeySpec::Value)
        .remove(0);
    assert_eq!(counted.covered, 4);
    assert_eq!(
        counted.counts,
        [
            ("2".to_string(), 2),
            ("1".to_string(), 1),
            ("0".to_string(), 1)
        ]
    );
}

#[test]
fn an_ordering_puts_the_highest_first_unless_it_asks_for_the_lowest() {
    let rank = |text: &str| text.parse::<Rank>().unwrap();
    assert_eq!(rank("desc(tagCount + 1)").order, Order::Descending);
    assert_eq!(rank(" asc ( tagCount )").order, Order::Ascending);
    assert_eq!(rank("-year").order, Order::Descending);
    assert_eq!(rank("-year").to_string(), "desc(-year)");
    assert_eq!(
        rank("desc(tagCount + 1)").expr,
        parse("tagCount + 1").unwrap()
    );
    for text in ["desc(tagCount + 1)", "asc(-year)"] {
        assert_eq!(rank(text).to_string(), text);
    }
    assert_eq!("desc(a +".parse::<Rank>(), Err(ExprError::UnexpectedEnd));
}

#[test]
fn rows_rate_numbers_before_text_and_numeric_text_as_its_number() {
    let rate = Rating::of;
    assert_eq!(rate(json!("12")), Some(Rating::Number(12.0)));
    assert_eq!(rate(json!(true)), Some(Rating::Number(1.0)));
    assert_eq!(rate(json!(["a", "b"])), Some(Rating::Number(2.0)));
    assert_eq!(rate(json!("2020-03")), Some(Rating::Text("2020-03".into())));
    assert_eq!(rate(json!(null)), None);
}
