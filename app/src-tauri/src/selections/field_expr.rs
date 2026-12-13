//! The expression language: one grammar for every test, score and computed value over a
//! location's fields, parsed once where its text enters and evaluated per row.
//!
//! A field reads as its value, `local(x)` as a timestamp on the location's own clock.
//! Comparisons, `between`, `contains` and `has` are tests. A test the row cannot answer, a
//! field it lacks or a list test of a scalar, is unknown; `!` keeps it unknown and `&&`
//! and `||` follow three-valued logic, so a predicate keeps only the rows it holds for.
//! Numbers compare as numbers, numeric text as its number, other values by their text,
//! and a list by its length except under `contains`. Where a number is wanted a truth
//! reads as 1 or 0, an unknown one as 0, and a list as its length.
//!
//! Text says what to test; [`Expr::bind`] says what it means on one map, once per use: a
//! range over a field declared circular wraps at its period, and text tested for in a
//! field of interned values is the value of that name.

use std::borrow::Cow;
use std::cmp::Ordering;
use std::fmt::{self, Display, Formatter};
use std::ops::Not;
use std::str::FromStr;

use mma_algebra::number_value;
use serde::Deserialize;
use serde_json::Value;

use super::{as_f64, order, tree, val_eq, FilterOp, Names, Order, Rating, RowRef};
use crate::store::engine::{StoreState, WindowLabel};
use crate::types::{wire_str_enum, AppError, AppResult};
use crate::util::{tz_offset_seconds, unix_to_hour_min, unix_to_month_day};

/// A syntax or argument error in an expression.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, specta::Type)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ExprError {
    InvalidNumber { position: u32 },
    UnterminatedString,
    UnexpectedCharacter { character: String, position: u32 },
    ExpectedSymbol { symbol: String },
    ChainedComparison,
    UnexpectedEnd,
    MissingLeftOperand,
    TakesFieldName { name: String },
    UnknownFunction { name: String },
    WrongArgCount { name: String, expected: u32 },
    UnexpectedToken { token: String },
    TrailingToken { token: String },
}

type ExprResult<T> = Result<T, ExprError>;

impl Display for ExprError {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        match self {
            ExprError::InvalidNumber { position } => {
                write!(f, "invalid number at position {position}")
            }
            ExprError::UnterminatedString => f.write_str("unterminated string"),
            ExprError::UnexpectedCharacter {
                character,
                position,
            } => write!(
                f,
                "unexpected character {character:?} at position {position}"
            ),
            ExprError::ExpectedSymbol { symbol } => write!(f, "expected {symbol:?}"),
            ExprError::ChainedComparison => f.write_str("chained comparison"),
            ExprError::UnexpectedEnd => f.write_str("unexpected end of expression"),
            ExprError::MissingLeftOperand => f.write_str("missing left operand"),
            ExprError::TakesFieldName { name } => write!(f, "{name}() takes a field name"),
            ExprError::UnknownFunction { name } => write!(f, "unknown function {name:?}"),
            ExprError::WrongArgCount { name, expected } => {
                write!(f, "{name}() takes {expected} arguments")
            }
            ExprError::UnexpectedToken { token } => write!(f, "unexpected {token:?}"),
            ExprError::TrailingToken { token } => {
                write!(f, "unexpected {token:?} after expression")
            }
        }
    }
}

impl From<ExprError> for AppError {
    fn from(e: ExprError) -> Self {
        AppError(e.to_string())
    }
}

/// The clock a timestamp is read on: the world's, or the location's own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Clock {
    Utc,
    Local,
}

/// A field by name, read on a clock.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldRef {
    pub key: String,
    pub clock: Clock,
}

impl FieldRef {
    /// What `row` holds here, absent when it holds nothing. On the local clock a timestamp
    /// reads in the location's own timezone, absent when it has none.
    fn read(&self, row: &RowRef) -> Option<Value> {
        match self.clock {
            Clock::Utc => row.resolve_field(&self.key),
            Clock::Local => {
                let (value, zone) = row.resolve_field_and_tz(&self.key);
                let at = as_f64(&value?)?;
                Some(Value::from(at + f64::from(tz_offset_seconds(&zone?, at)?)))
            }
        }
    }
}

/// An expression over a location's fields: a test, a score or a computed value.
#[derive(Debug, Clone, PartialEq)]
pub enum Expr {
    /// A number, text, `true`, `false` or `null`.
    Lit(Value),
    Field(FieldRef),
    Neg(Box<Expr>),
    Not(Box<Expr>),
    /// An operator over its arguments; a test reads its first argument against the rest.
    Op(Op, Vec<Expr>),
}

/// How an operator is spelled: between its two operands at a precedence, or as a call.
#[derive(Clone, Copy, PartialEq)]
enum Form {
    Infix(u8),
    Call(usize),
}

/// An operator: arithmetic, a join of truths, a test, or a function.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Op {
    Or,
    And,
    Eq,
    Neq,
    Gte,
    Lte,
    Gt,
    Lt,
    Add,
    Sub,
    Mul,
    Div,
    Rem,
    Between,
    Contains,
    Has,
    /// Lazy: only the taken branch is evaluated, so `if(has(x), x * 2, 0)` is safe.
    If,
    Mod,
    Clamp,
    Abs,
    Min,
    Max,
    Round,
    Floor,
    /// A date as `MM-DD`, its year dropped; a range over it wraps the new year.
    MonthDay,
    /// A timestamp as `HH:MM`, its date dropped; a range over it wraps midnight.
    TimeOfDay,
    /// How many members a list holds, or how many characters a text.
    Len,
}

impl Op {
    /// Every operator by its spelling. Two-character symbols come first so `>=` never
    /// tokenizes as `>` followed by a stray `=`.
    const ALL: [(Op, &'static str, Form); 27] = [
        (Op::Or, "||", Form::Infix(1)),
        (Op::And, "&&", Form::Infix(2)),
        (Op::Eq, "==", Form::Infix(3)),
        (Op::Neq, "!=", Form::Infix(3)),
        (Op::Gte, ">=", Form::Infix(3)),
        (Op::Lte, "<=", Form::Infix(3)),
        (Op::Gt, ">", Form::Infix(3)),
        (Op::Lt, "<", Form::Infix(3)),
        (Op::Add, "+", Form::Infix(4)),
        (Op::Sub, "-", Form::Infix(4)),
        (Op::Mul, "*", Form::Infix(5)),
        (Op::Div, "/", Form::Infix(5)),
        (Op::Rem, "%", Form::Infix(5)),
        (Op::Between, "between", Form::Call(3)),
        (Op::Contains, "contains", Form::Call(2)),
        (Op::Has, "has", Form::Call(1)),
        (Op::If, "if", Form::Call(3)),
        (Op::Mod, "mod", Form::Call(2)),
        (Op::Clamp, "clamp", Form::Call(3)),
        (Op::Abs, "abs", Form::Call(1)),
        (Op::Min, "min", Form::Call(2)),
        (Op::Max, "max", Form::Call(2)),
        (Op::Round, "round", Form::Call(1)),
        (Op::Floor, "floor", Form::Call(1)),
        (Op::MonthDay, "monthDay", Form::Call(1)),
        (Op::TimeOfDay, "timeOfDay", Form::Call(1)),
        (Op::Len, "len", Form::Call(1)),
    ];

    /// This operator over `args`.
    pub fn of(self, args: impl IntoIterator<Item = Expr>) -> Expr {
        Expr::Op(self, args.into_iter().collect())
    }

    fn spelled(self) -> (&'static str, Form) {
        let (_, spelling, form) = Op::ALL.iter().find(|(op, ..)| *op == self).expect("listed");
        (spelling, *form)
    }

    fn precedence(self) -> u8 {
        match self.spelled().1 {
            Form::Infix(level) => level,
            Form::Call(_) => 7,
        }
    }

    /// Whether the operator tests its first argument rather than computing a value.
    pub fn tests(self) -> bool {
        matches!(
            self,
            Op::Eq
                | Op::Neq
                | Op::Gte
                | Op::Lte
                | Op::Gt
                | Op::Lt
                | Op::Between
                | Op::Contains
                | Op::Has
        )
    }

    /// Whether the operator reads a place on a cycle rather than a number.
    pub fn cyclic(self) -> bool {
        matches!(self, Op::MonthDay | Op::TimeOfDay)
    }

    /// Whether `args` pass this test on `row`; unknown when the row cannot say.
    fn holds(self, args: &[Expr], row: &RowRef) -> Option<bool> {
        let subject = args.first()?.operand(row);
        if self == Op::Has {
            return Some(subject.is_some());
        }
        if let (Op::Between, Some(period)) = (self, args.get(3)) {
            let [at, from, to, period] =
                [&args[0], &args[1], &args[2], period].map(|arg| arg.numeric(row));
            let (at, from, to, period) = (at?, from?, to?, period?);
            if 0.0 <= from && from <= to && to <= period {
                return Some(from <= at && at <= to);
            }
            let arc = to - from;
            return Some(
                arc.abs() >= period || (at - from).rem_euclid(period) <= arc.rem_euclid(period),
            );
        }
        let subject = subject?;
        let first = args.get(1)?.operand(row)?;
        let length;
        let subject = match subject.as_array() {
            Some(members) if self == Op::Contains => {
                return Some(members.iter().any(|member| val_eq(member, &first)))
            }
            Some(members) => {
                length = Value::from(members.len() as f64);
                &length
            }
            None if self == Op::Contains => {
                return Some(subject.as_str()?.contains(first.as_str()?));
            }
            None => &*subject,
        };
        let against = |bound: &Value| order(subject, bound);
        Some(match self {
            Op::Eq => val_eq(subject, &first),
            Op::Neq => !val_eq(subject, &first),
            Op::Gt => against(&first) == Ordering::Greater,
            Op::Lt => against(&first) == Ordering::Less,
            Op::Gte => against(&first) != Ordering::Less,
            Op::Lte => against(&first) != Ordering::Greater,
            _ => {
                let last = args.get(2)?.operand(row)?;
                let from = against(&first) != Ordering::Less;
                let to = against(&last) != Ordering::Greater;
                let cyclic = matches!(args[0], Expr::Op(op, _) if op.cyclic());
                if cyclic && order(&first, &last) == Ordering::Greater {
                    from || to
                } else {
                    from && to
                }
            }
        })
    }

    fn apply(self, a: &[f64]) -> f64 {
        match self {
            Op::Add => a[0] + a[1],
            Op::Sub => a[0] - a[1],
            Op::Mul => a[0] * a[1],
            Op::Div => a[0] / a[1],
            Op::Rem => a[0] % a[1],
            Op::Mod => ((a[0] % a[1]) + a[1]) % a[1],
            Op::Clamp => a[0].max(a[1]).min(a[2]),
            Op::Abs => a[0].abs(),
            Op::Min => a[0].min(a[1]),
            Op::Max => a[0].max(a[1]),
            // JS Math.round: halves go up, so -2.5 rounds to -2.
            Op::Round => (a[0] + 0.5).floor(),
            _ => a[0].floor(),
        }
    }

    /// Where `value` falls on this operator's cycle.
    fn place(self, value: &Value) -> Option<String> {
        let seconds = match value.as_array() {
            Some(members) => Some(members.len() as f64),
            None => as_f64(value),
        };
        if self == Op::TimeOfDay {
            let (h, m) = unix_to_hour_min(seconds?);
            return Some(format!("{h:02}:{m:02}"));
        }
        if let Some(at) = seconds {
            let (m, d) = unix_to_month_day(at);
            return Some(format!("{m:02}-{d:02}"));
        }
        let text = value
            .as_str()
            .filter(|t| t.len() >= 7 && t.as_bytes()[4] == b'-')?;
        Some(match text.get(5..10) {
            Some(day) => day.to_string(),
            None => format!("{}-01", text.get(5..7)?),
        })
    }
}

impl Not for Expr {
    type Output = Expr;
    fn not(self) -> Expr {
        Expr::Not(Box::new(self))
    }
}

fn flag(truth: bool) -> f64 {
    f64::from(u8::from(truth))
}

impl Expr {
    /// The field `key` names, read on `clock`.
    pub fn field(key: impl Into<String>, clock: Clock) -> Expr {
        Expr::Field(FieldRef {
            key: key.into(),
            clock,
        })
    }

    /// A literal. A whole number is held as an integer, and a list or an object, which no
    /// test can match, reads as `null`.
    pub fn lit(value: impl Into<Value>) -> Expr {
        Expr::Lit(match value.into() {
            Value::Array(_) | Value::Object(_) => Value::Null,
            Value::Number(n) => n.as_f64().map_or(Value::Null, number_value),
            scalar => scalar,
        })
    }

    /// This expression with each part `rewrite` answers for replaced by its answer.
    fn rewritten(&self, rewrite: &mut impl FnMut(&Expr) -> Option<Expr>) -> Expr {
        if let Some(replaced) = rewrite(self) {
            return replaced;
        }
        match self {
            Expr::Lit(_) | Expr::Field(_) => self.clone(),
            Expr::Neg(arg) => Expr::Neg(Box::new(arg.rewritten(rewrite))),
            Expr::Not(arg) => Expr::Not(Box::new(arg.rewritten(rewrite))),
            Expr::Op(op, args) => {
                Expr::Op(*op, args.iter().map(|arg| arg.rewritten(rewrite)).collect())
            }
        }
    }

    /// This expression with every field read through `field` instead.
    pub fn with_fields(&self, field: &mut impl FnMut(&FieldRef) -> FieldRef) -> Expr {
        self.rewritten(&mut |part| match part {
            Expr::Field(read) => Some(Expr::Field(field(read))),
            _ => None,
        })
    }

    /// The fields the expression reads.
    pub fn fields(&self) -> Vec<&FieldRef> {
        match self {
            Expr::Lit(_) => Vec::new(),
            Expr::Field(read) => vec![read],
            Expr::Neg(arg) | Expr::Not(arg) => arg.fields(),
            Expr::Op(_, args) => args.iter().flat_map(Expr::fields).collect(),
        }
    }

    /// This expression as `names` reads it on one map.
    pub fn bind(&self, names: &Names) -> Expr {
        self.named(names).rewritten(&mut |part| match part {
            Expr::Op(Op::Between, args) => match args.as_slice() {
                [Expr::Field(field), _, _] if field.clock == Clock::Utc => {
                    let period = Expr::lit(names.period(&field.key)?);
                    Some(Op::Between.of(args.iter().cloned().chain([period])))
                }
                _ => None,
            },
            Expr::Op(Op::Contains, args) => match args.as_slice() {
                [subject @ Expr::Field(field), Expr::Lit(Value::String(_))] => {
                    names.value_named(&field.key, "")?;
                    Some(Op::Contains.of([subject.clone(), Expr::Lit(Value::Null)]))
                }
                _ => None,
            },
            _ => None,
        })
    }

    /// This expression with each name of a value `names` knows, tested for in the field
    /// that interns it, replaced by the value's id.
    pub fn named(&self, names: &Names) -> Expr {
        self.rewritten(&mut |part| match part {
            Expr::Op(Op::Contains, args) => match args.as_slice() {
                [subject @ Expr::Field(field), Expr::Lit(Value::String(name))] => {
                    let id = names.value_named(&field.key, name)??;
                    Some(Op::Contains.of([subject.clone(), Expr::lit(id)]))
                }
                _ => None,
            },
            _ => None,
        })
    }

    /// Whether the expression holds for `row`; an unknown answer does not.
    pub fn holds(&self, row: &RowRef) -> bool {
        self.truth(row) == Some(true)
    }

    /// The expression as a number for `row`. `None` when a field it reads is missing or no
    /// number, or the result is not finite: that row is skipped.
    pub fn number(&self, row: &RowRef) -> Option<f64> {
        self.numeric(row).filter(|n| n.is_finite())
    }

    /// What the expression comes to for `row`: a test its truth, anything else the number,
    /// text or list it reads or computes. `None` when the row cannot supply it or the test
    /// is unknown.
    pub fn value(&self, row: &RowRef) -> Option<Value> {
        match self {
            Expr::Op(Op::If, args) => self.taken(args, row)?.value(row),
            Expr::Not(_) => self.truth(row).map(Value::Bool),
            Expr::Op(op, _) if op.tests() || matches!(op, Op::And | Op::Or) => {
                self.truth(row).map(Value::Bool)
            }
            other => other
                .operand(row)
                .map(Cow::into_owned)
                .filter(|value| !value.is_null()),
        }
    }

    /// What `row` ranks by under the expression.
    pub fn rating(&self, row: &RowRef) -> Option<Rating> {
        self.value(row).and_then(Rating::of)
    }

    fn truth(&self, row: &RowRef) -> Option<bool> {
        match self {
            Expr::Op(op, args) if op.tests() => op.holds(args, row),
            Expr::Op(join @ (Op::And | Op::Or), args) => {
                let settles = *join == Op::Or;
                let mut known = true;
                for arg in args {
                    match arg.truth(row) {
                        Some(truth) if truth == settles => return Some(settles),
                        Some(_) => {}
                        None => known = false,
                    }
                }
                known.then_some(!settles)
            }
            Expr::Not(arg) => arg.truth(row).map(|truth| !truth),
            other => other.numeric(row).map(|n| n != 0.0),
        }
    }

    /// The branch an `if` over `args` takes on `row`.
    fn taken<'e>(&self, args: &'e [Expr], row: &RowRef) -> Option<&'e Expr> {
        let branch = if args[0].numeric(row)? != 0.0 { 1 } else { 2 };
        Some(&args[branch])
    }

    /// A test's operand keeps its kind, so `panoId == "abc"` compares text and `zoom > 1`
    /// compares numbers.
    fn operand(&self, row: &RowRef) -> Option<Cow<'_, Value>> {
        match self {
            Expr::Lit(value) => Some(Cow::Borrowed(value)),
            Expr::Field(field) => field.read(row).map(Cow::Owned),
            Expr::Op(cycle, args) if cycle.cyclic() => {
                let value = args.first()?.operand(row)?;
                cycle.place(&value).map(|place| Cow::Owned(place.into()))
            }
            Expr::Op(Op::If, args) => self.taken(args, row)?.operand(row),
            other => other.numeric(row).map(|n| Cow::Owned(number_value(n))),
        }
    }

    fn numeric(&self, row: &RowRef) -> Option<f64> {
        Some(match self {
            Expr::Lit(Value::Bool(b)) => flag(*b),
            Expr::Lit(value) => as_f64(value)?,
            Expr::Field(field) => match field.read(row)? {
                Value::Bool(b) => flag(b),
                Value::Array(items) => items.len() as f64,
                v => as_f64(&v)?,
            },
            Expr::Neg(arg) => -arg.numeric(row)?,
            Expr::Not(_) => flag(self.holds(row)),
            Expr::Op(op, _) if op.tests() || matches!(op, Op::And | Op::Or) => {
                flag(self.holds(row))
            }
            Expr::Op(op, _) if op.cyclic() => return None,
            Expr::Op(Op::Len, args) => match args.first()?.operand(row)?.as_ref() {
                Value::Array(members) => members.len() as f64,
                Value::String(text) => text.chars().count() as f64,
                _ => return None,
            },
            Expr::Op(Op::If, args) => self.taken(args, row)?.numeric(row)?,
            Expr::Op(op, args) => {
                let values = args
                    .iter()
                    .map(|arg| arg.numeric(row))
                    .collect::<Option<Vec<_>>>()?;
                op.apply(&values)
            }
        })
    }

    fn precedence(&self) -> u8 {
        match self {
            Expr::Op(op, _) => op.precedence(),
            Expr::Neg(_) | Expr::Not(_) => 6,
            Expr::Lit(Value::Number(n)) if n.as_f64().is_some_and(|n| n < 0.0) => 6,
            _ => 7,
        }
    }
}

impl FilterOp {
    /// The expression this test of `field` spells.
    pub fn expr(&self, field: &str) -> Expr {
        let read = |local: bool| {
            let clock = if local { Clock::Local } else { Clock::Utc };
            Expr::field(field, clock)
        };
        let lit = |value: &Value| Expr::lit(value.clone());
        let on = |cycle: Op, local: bool, lo: &str, hi: &str| {
            Op::Between.of([cycle.of([read(local)]), Expr::lit(lo), Expr::lit(hi)])
        };
        match self {
            FilterOp::Has => Op::Has.of([read(false)]),
            FilterOp::Nothas => !Op::Has.of([read(false)]),
            FilterOp::Eq { value } => Op::Eq.of([read(false), lit(value)]),
            FilterOp::Neq { value } => Op::Neq.of([read(false), lit(value)]),
            FilterOp::Contains { value } => Op::Contains.of([read(false), lit(value)]),
            FilterOp::Notcontains { value } => !Op::Contains.of([read(false), lit(value)]),
            FilterOp::Gt { value, tz_local } => Op::Gt.of([read(*tz_local), lit(value)]),
            FilterOp::Lt { value, tz_local } => Op::Lt.of([read(*tz_local), lit(value)]),
            FilterOp::Gte { value, tz_local } => Op::Gte.of([read(*tz_local), lit(value)]),
            FilterOp::Lte { value, tz_local } => Op::Lte.of([read(*tz_local), lit(value)]),
            FilterOp::Between { lo, hi, tz_local } => {
                Op::Between.of([read(*tz_local), lit(lo), lit(hi)])
            }
            FilterOp::BetweenAnyyear { lo, hi, tz_local } => on(Op::MonthDay, *tz_local, lo, hi),
            FilterOp::BetweenAnytime { lo, hi, tz_local } => on(Op::TimeOfDay, *tz_local, lo, hi),
        }
    }

    /// The field and stored test `expr` spells, when it is one test of one field against
    /// literals that a stored test says exactly.
    pub fn spelling(expr: &Expr) -> Option<(String, FilterOp)> {
        let (negated, inner) = match expr {
            Expr::Not(inner) => (true, &**inner),
            inner => (false, inner),
        };
        let Expr::Op(test, args) = inner else {
            return None;
        };
        let (subject, operands) = args.split_first()?;
        let (cycle, field) = match subject {
            Expr::Field(field) => (None, field),
            Expr::Op(cycle, read) => match read.as_slice() {
                [Expr::Field(field)] => (Some(*cycle), field),
                _ => return None,
            },
            _ => return None,
        };
        let operands: Vec<&Value> = operands
            .iter()
            .map(|operand| match operand {
                Expr::Lit(value) => Some(value),
                _ => None,
            })
            .collect::<Option<_>>()?;
        let tz_local = field.clock == Clock::Local;
        let value = |value: &Value| value.clone();
        let stored = match (test, negated, cycle, operands.as_slice()) {
            (Op::Has, false, None, []) => FilterOp::Has,
            (Op::Has, true, None, []) => FilterOp::Nothas,
            (Op::Eq, false, None, [v]) => FilterOp::Eq { value: value(v) },
            (Op::Neq, false, None, [v]) => FilterOp::Neq { value: value(v) },
            (Op::Contains, false, None, [v]) => FilterOp::Contains { value: value(v) },
            (Op::Contains, true, None, [v]) => FilterOp::Notcontains { value: value(v) },
            (Op::Gt, false, None, [v]) => FilterOp::Gt {
                value: value(v),
                tz_local,
            },
            (Op::Lt, false, None, [v]) => FilterOp::Lt {
                value: value(v),
                tz_local,
            },
            (Op::Gte, false, None, [v]) => FilterOp::Gte {
                value: value(v),
                tz_local,
            },
            (Op::Lte, false, None, [v]) => FilterOp::Lte {
                value: value(v),
                tz_local,
            },
            (Op::Between, false, None, [lo, hi]) => FilterOp::Between {
                lo: value(lo),
                hi: value(hi),
                tz_local,
            },
            (Op::Between, false, Some(Op::MonthDay), [Value::String(lo), Value::String(hi)]) => {
                FilterOp::BetweenAnyyear {
                    lo: lo.clone(),
                    hi: hi.clone(),
                    tz_local,
                }
            }
            (Op::Between, false, Some(Op::TimeOfDay), [Value::String(lo), Value::String(hi)]) => {
                FilterOp::BetweenAnytime {
                    lo: lo.clone(),
                    hi: hi.clone(),
                    tz_local,
                }
            }
            _ => return None,
        };
        (stored.expr(&field.key) == *expr).then(|| (field.key.clone(), stored))
    }
}

/// A quoted token's text: a backslash before the quote or another backslash.
fn quoted(text: &str, quote: char) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push(quote);
    for c in text.chars() {
        if c == quote || c == '\\' {
            out.push('\\');
        }
        out.push(c);
    }
    out.push(quote);
    out
}

/// Prints text that parses back to an equal expression.
impl Display for Expr {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        let operand = |f: &mut Formatter<'_>, expr: &Expr, least: u8| {
            if expr.precedence() < least {
                write!(f, "({expr})")
            } else {
                write!(f, "{expr}")
            }
        };
        match self {
            Expr::Lit(Value::String(text)) => f.write_str(&quoted(text, '"')),
            Expr::Lit(Value::Number(n)) => {
                f.write_str(&tree::number(n.as_f64().unwrap_or_default()))
            }
            Expr::Lit(value) => write!(f, "{value}"),
            Expr::Field(field) => {
                let key = field.key.as_str();
                let plain = key.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                    && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                    && !matches!(key, "true" | "false" | "null");
                let symbol = if plain {
                    Cow::Borrowed(key)
                } else {
                    Cow::Owned(quoted(key, '`'))
                };
                match field.clock {
                    Clock::Utc => f.write_str(&symbol),
                    Clock::Local => write!(f, "local({symbol})"),
                }
            }
            Expr::Neg(arg) => {
                f.write_str("-")?;
                operand(f, arg, 7)
            }
            Expr::Not(arg) => {
                f.write_str("!")?;
                operand(f, arg, 6)
            }
            Expr::Op(op, args) => match op.spelled() {
                (symbol, Form::Infix(level)) => {
                    operand(f, &args[0], if level == 3 { 4 } else { level })?;
                    write!(f, " {symbol} ")?;
                    operand(f, &args[1], level + 1)
                }
                (name, Form::Call(arity)) => {
                    write!(f, "{name}(")?;
                    for (i, arg) in args.iter().take(arity).enumerate() {
                        if i > 0 {
                            f.write_str(", ")?;
                        }
                        write!(f, "{arg}")?;
                    }
                    f.write_str(")")
                }
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Num(f64),
    Str(String),
    Ident(String),
    /// A backquoted field name, never a keyword.
    Symbol(String),
    Op(Op),
    Punct(char),
}

fn tokenize(src: &str) -> ExprResult<Vec<Token>> {
    let chars: Vec<char> = src.chars().collect();
    let mut tokens = Vec::new();
    let mut i = 0;
    let quoted = |i: &mut usize, close: char| -> ExprResult<String> {
        let mut text = String::new();
        loop {
            let ch = *chars.get(*i).ok_or(ExprError::UnterminatedString)?;
            *i += 1;
            match ch {
                '\\' => {
                    text.push(*chars.get(*i).ok_or(ExprError::UnterminatedString)?);
                    *i += 1;
                }
                ch if ch == close => return Ok(text),
                ch => text.push(ch),
            }
        }
    };
    let digits = |i: &mut usize| {
        while chars.get(*i).is_some_and(char::is_ascii_digit) {
            *i += 1;
        }
    };
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
        } else if c.is_ascii_digit() || c == '.' {
            let start = i;
            digits(&mut i);
            if chars.get(i) == Some(&'.') {
                i += 1;
                digits(&mut i);
            }
            if chars[i - 1].is_ascii_digit() && matches!(chars.get(i), Some('e' | 'E')) {
                let sign = usize::from(matches!(chars.get(i + 1), Some('+' | '-')));
                if chars.get(i + 1 + sign).is_some_and(char::is_ascii_digit) {
                    i += 1 + sign;
                    digits(&mut i);
                }
            }
            let text: String = chars[start..i].iter().collect();
            match text.parse::<f64>() {
                Ok(v) if chars[i - 1].is_ascii_digit() => tokens.push(Token::Num(v)),
                _ => {
                    return Err(ExprError::InvalidNumber {
                        position: start as u32,
                    })
                }
            }
        } else if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            while chars
                .get(i)
                .is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_')
            {
                i += 1;
            }
            tokens.push(Token::Ident(chars[start..i].iter().collect()));
        } else if c == '"' || c == '`' {
            i += 1;
            let text = quoted(&mut i, c)?;
            tokens.push(if c == '"' {
                Token::Str(text)
            } else {
                Token::Symbol(text)
            });
        } else if let Some(&(op, symbol, _)) = Op::ALL.iter().find(|(_, symbol, form)| {
            matches!(form, Form::Infix(_))
                && symbol
                    .chars()
                    .eq(chars[i..].iter().take(symbol.len()).copied())
        }) {
            tokens.push(Token::Op(op));
            i += symbol.len();
        } else if "(),!".contains(c) {
            tokens.push(Token::Punct(c));
            i += 1;
        } else {
            return Err(ExprError::UnexpectedCharacter {
                character: c.to_string(),
                position: i as u32,
            });
        }
    }
    Ok(tokens)
}

struct Parser {
    tokens: Vec<Token>,
    pos: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    fn is(&self, c: char) -> bool {
        self.peek() == Some(&Token::Punct(c))
    }

    fn expect(&mut self, c: char) -> ExprResult<()> {
        if !self.is(c) {
            return Err(ExprError::ExpectedSymbol {
                symbol: c.to_string(),
            });
        }
        self.pos += 1;
        Ok(())
    }

    /// Comma-separated arguments up to and including the closing paren. The opening
    /// paren is already consumed.
    fn arg_list(&mut self) -> ExprResult<Vec<Expr>> {
        let mut args = Vec::new();
        if !self.is(')') {
            args.push(self.joined(1)?);
            while self.is(',') {
                self.pos += 1;
                args.push(self.joined(1)?);
            }
        }
        self.expect(')')?;
        Ok(args)
    }

    /// The operators at `level` over the next level down: left to right, except that a
    /// comparison never chains, so `a < b < c` is a mistake.
    fn joined(&mut self, level: u8) -> ExprResult<Expr> {
        if level > 5 {
            return self.unary();
        }
        let mut left = self.joined(level + 1)?;
        while let Some(&Token::Op(op)) = self.peek() {
            if op.precedence() != level {
                break;
            }
            self.pos += 1;
            left = op.of([left, self.joined(level + 1)?]);
            if level == 3 {
                return match self.peek() {
                    Some(Token::Op(next)) if next.precedence() == 3 => {
                        Err(ExprError::ChainedComparison)
                    }
                    _ => Ok(left),
                };
            }
        }
        Ok(left)
    }

    fn unary(&mut self) -> ExprResult<Expr> {
        if self.is('!') {
            self.pos += 1;
            return Ok(!self.unary()?);
        }
        if self.peek() == Some(&Token::Op(Op::Sub)) {
            self.pos += 1;
            return Ok(match self.unary()? {
                Expr::Lit(Value::Number(n)) => Expr::lit(-n.as_f64().unwrap_or_default()),
                arg => Expr::Neg(Box::new(arg)),
            });
        }
        self.primary()
    }

    fn primary(&mut self) -> ExprResult<Expr> {
        let tok = self.peek().cloned().ok_or(ExprError::UnexpectedEnd)?;
        self.pos += 1;
        match tok {
            Token::Num(v) => Ok(Expr::lit(v)),
            Token::Str(text) => Ok(Expr::lit(text)),
            Token::Symbol(name) => Ok(Expr::field(name, Clock::Utc)),
            Token::Op(op) if op.precedence() == 3 => Err(ExprError::MissingLeftOperand),
            Token::Ident(name) if !self.is('(') => Ok(match name.as_str() {
                "true" => Expr::lit(true),
                "false" => Expr::lit(false),
                "null" => Expr::Lit(Value::Null),
                _ => Expr::field(name, Clock::Utc),
            }),
            Token::Ident(name) => {
                self.pos += 1;
                let args = self.arg_list()?;
                if matches!(name.as_str(), "local" | "has") {
                    let Ok([Expr::Field(field)]) = <[Expr; 1]>::try_from(args) else {
                        return Err(ExprError::TakesFieldName { name });
                    };
                    return Ok(match name.as_str() {
                        "local" if field.clock == Clock::Utc => {
                            Expr::field(field.key, Clock::Local)
                        }
                        "local" => return Err(ExprError::TakesFieldName { name }),
                        _ => Op::Has.of([Expr::Field(field)]),
                    });
                }
                let (op, arity) = Op::ALL
                    .iter()
                    .find_map(|(op, spelling, form)| match form {
                        Form::Call(arity) if *spelling == name => Some((*op, *arity)),
                        _ => None,
                    })
                    .ok_or(ExprError::UnknownFunction { name: name.clone() })?;
                if args.len() != arity {
                    return Err(ExprError::WrongArgCount {
                        name,
                        expected: arity as u32,
                    });
                }
                Ok(op.of(args))
            }
            Token::Punct('(') => {
                let inner = self.joined(1)?;
                self.expect(')')?;
                Ok(inner)
            }
            Token::Op(op) => Err(ExprError::UnexpectedToken {
                token: op.spelled().0.to_string(),
            }),
            Token::Punct(c) => Err(ExprError::UnexpectedToken {
                token: c.to_string(),
            }),
        }
    }
}

/// Parses an expression such as `mod(sunAzimuth + 180, 360)`.
impl FromStr for Expr {
    type Err = ExprError;

    fn from_str(src: &str) -> ExprResult<Expr> {
        let mut p = Parser {
            tokens: tokenize(src)?,
            pos: 0,
        };
        let expr = p.joined(1)?;
        if let Some(tok) = p.peek() {
            let token = match tok {
                Token::Num(v) => v.to_string(),
                Token::Str(s) | Token::Ident(s) | Token::Symbol(s) => s.clone(),
                Token::Op(op) => op.spelled().0.to_string(),
                Token::Punct(c) => c.to_string(),
            };
            return Err(ExprError::TrailingToken { token });
        }
        Ok(expr)
    }
}

/// An ordering: rows scored by an expression, one end first, unscored rows last.
#[derive(Clone, Debug, PartialEq)]
pub struct Rank {
    pub expr: Expr,
    pub order: Order,
}

impl Rank {
    /// The expression text `src` wraps and the end it puts first: `desc(x)`, `asc(x)`, or
    /// neither.
    fn parts(src: &str) -> (&str, Option<Order>) {
        let src = src.trim();
        [("desc", Order::Descending), ("asc", Order::Ascending)]
            .into_iter()
            .find_map(|(name, order)| {
                let inner = src.strip_prefix(name)?.trim_start().strip_prefix('(')?;
                Some((inner.strip_suffix(')')?, Some(order)))
            })
            .unwrap_or((src, None))
    }
}

/// Parses `desc(x)`, `asc(x)`, or a bare `x`, which ranks descending.
impl FromStr for Rank {
    type Err = ExprError;

    fn from_str(src: &str) -> ExprResult<Rank> {
        let (expr, order) = Rank::parts(src);
        Ok(Rank {
            expr: expr.parse()?,
            order: order.unwrap_or(Order::Descending),
        })
    }
}

impl Display for Rank {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        match self.order {
            Order::Ascending => write!(f, "asc({})", self.expr),
            Order::Descending => write!(f, "desc({})", self.expr),
        }
    }
}

macro_rules! text_form {
    ($($ty:ty),*) => {$(
        impl serde::Serialize for $ty {
            fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                s.collect_str(self)
            }
        }

        impl<'de> Deserialize<'de> for $ty {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                let text = <Cow<'de, str>>::deserialize(d)?;
                text.parse().map_err(serde::de::Error::custom)
            }
        }
    )*};
}

text_form!(Expr, Rank);

wire_str_enum! {
    /// What a line of typed text is read as.
    derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, specta::Type)
    pub enum Grammar {
        /// An expression.
        Expr = "expr",
        /// An ordering: `desc(x)`, `asc(x)` or a bare `x`.
        Rank = "rank",
    }
}

/// What a check of typed text found.
#[derive(Debug, PartialEq, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct Checked {
    /// Why the text does not parse.
    pub error: Option<ExprError>,
    /// A field the text reads that the open map does not have.
    pub unknown_field: Option<String>,
}

impl Grammar {
    /// `src` read this way and checked against the fields `names` knows.
    pub fn check(self, src: &str, names: Option<&Names>) -> Checked {
        let expr = match self {
            Grammar::Expr => src.parse(),
            Grammar::Rank => src.parse().map(|rank: Rank| rank.expr),
        };
        let unknown = |expr: &Expr| {
            let names = names?;
            let fields = expr.fields();
            let unknown = fields.into_iter().find(|field| !names.knows(&field.key))?;
            Some(unknown.key.clone())
        };
        Checked {
            unknown_field: expr.as_ref().ok().and_then(unknown),
            error: expr.err(),
        }
    }
}

/// What is wrong with `src` read as `grammar`, checked against the window's open map.
#[tauri::command]
#[specta::specta]
pub async fn expr_error(
    label: WindowLabel,
    state: tauri::State<'_, StoreState>,
    src: String,
    grammar: Grammar,
) -> AppResult<Checked> {
    let mut state = state.lock()?;
    let store = state.store_for_window(&label).ok();
    Ok(grammar.check(&src, store.map(|store| store.names()).as_ref()))
}

#[cfg(test)]
#[path = "field_expr.test.rs"]
mod tests;
