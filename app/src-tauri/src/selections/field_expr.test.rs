use super::*;
use crate::selections::{Selection, Selector};
use crate::types::{Location, LocationFlags, RawExtra};
use mma_algebra::Id;
use serde_json::json;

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
fn the_live_check_reports_only_failures() {
    assert_eq!(expr_error("a + 1".into()), None);
    assert_eq!(expr_error("a +".into()), Some(ExprError::UnexpectedEnd));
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
fn stored_text_that_spells_no_expression_names_a_field() {
    let read = |text: &str| -> Selector {
        serde_json::from_value(
            json!({"type": "Ranked", "selection": null, "expr": text, "k": 3, "ascending": false}),
        )
        .unwrap()
    };
    let Selector::Ranked { expr, .. } = read("my field") else {
        panic!("a ranking");
    };
    assert_eq!(expr, Expr::field("my field", Clock::Utc));
    assert_eq!(expr.to_string(), "`my field`");
    let Selector::Ranked { expr, .. } = read("tagCount + altitude") else {
        panic!("a ranking");
    };
    assert_eq!(expr, parse("tagCount + altitude").unwrap());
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
    for case in quoting["literals"].as_array().unwrap() {
        let text = case[1].as_str().unwrap();
        assert_eq!(parse(text), Ok(Expr::lit(case[0].clone())), "{text}");
    }
}
