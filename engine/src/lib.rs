//! `jsonbro-core` as a WebAssembly module, driven by `src/webview/engine/engine.ts`.
//!
//! An instance keeps any number of formatted documents, fold states and comparisons, by
//! number. Text comes in piece by piece: the caller asks for room with `piece`, writes
//! there, and has it taken in by `push_utf8` or `push_utf16`. The next operation that needs
//! text uses all that was pushed.
//!
//! What an operation returns beyond a number is in the `numbers`, `text` and `report`
//! results, until the next operation. An operation that can be refused then returns zero,
//! with the reason in the report. After a trap the instance must be thrown away.
//!
//! WebAssembly memory never shrinks, so whatever is large is best given an instance of its
//! own, which gives everything back when it is dropped.

mod input;
mod json;
mod memory;

use input::Input;
use jsonbro_core::{
    apply, compare, format, format_path, minify, parse_string, project_value, ClosingLines,
    CoreError, DiffOperation, DiffOptions, Document, Folds, FormatOptions, FormattedDocument,
    JsString, LineKind, LineRow, LineTokenKind, NodeKind, ParseOptions, Repair, Resource, Scalar,
    SearchOptions, SearchScope, Value,
};
use std::cell::RefCell;

#[global_allocator]
static ALLOCATOR: memory::Allocator = memory::Allocator;

/// The panel sets no size limit of its own, so these are as much as 4 GB of memory could
/// ever take rather than the core's more careful defaults. Memory can run out before that,
/// which is refused where the core allocates and a trap elsewhere.
fn parse_options() -> ParseOptions {
    let mut options = ParseOptions::default();
    options.limits.max_input_units = MAX_TEXT_UNITS;
    options.limits.max_nodes = 40_000_000;
    options.limits.max_tokens = 160_000_000;
    options.limits.max_repairs = 40_000_000;
    options
}

/// The longest string a browser can hold, so the longest text that could be copied or saved.
const MAX_TEXT_UNITS: usize = (1 << 29) - 24;

/// Things kept by number. Numbers start at one and are used again.
struct Kept<T>(Vec<Option<T>>);
impl<T> Kept<T> {
    fn add(&mut self, item: T) -> u32 {
        let free = self.0.iter().position(Option::is_none);
        let index = free.unwrap_or_else(|| {
            self.0.push(None);
            self.0.len() - 1
        });
        self.0[index] = Some(item);
        index as u32 + 1
    }
    fn slot(&mut self, id: u32) -> Option<&mut Option<T>> {
        self.0.get_mut((id as usize).checked_sub(1)?)
    }
    /// Asking for something that was dropped is a mistake in the panel, and traps.
    fn get(&mut self, id: u32) -> &mut T {
        self.slot(id).and_then(Option::as_mut).expect("kept")
    }
    fn drop(&mut self, id: u32) {
        if let Some(slot) = self.slot(id) {
            *slot = None;
        }
    }
}

struct State {
    input: Input,
    documents: Kept<FormattedDocument>,
    folds: Kept<Folds>,
    comparisons: Kept<Comparison>,
    /// What was repaired in the document read last, until `diagnostics` has reported it.
    repairs: Vec<Repair>,
    /// Text of a document being handed over from another instance.
    arriving: Vec<u16>,
    numbers: Vec<u32>,
    text: JsString,
    report: String,
    refusal: Refusal,
}

/// Two values and what differs between them.
#[derive(Default)]
struct Comparison {
    sides: [Option<Value>; 2],
    changes: Vec<DiffOperation>,
}

/// Why the last operation was refused, where the panel acts on it.
#[derive(Clone, Copy, Default)]
enum Refusal {
    #[default]
    Other,
    TooLarge,
    BadPattern,
    TooMuchWork,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State {
        input: Input::default(),
        documents: Kept(Vec::new()),
        folds: Kept(Vec::new()),
        comparisons: Kept(Vec::new()),
        repairs: Vec::new(),
        arriving: Vec::new(),
        numbers: Vec::new(),
        text: JsString::default(),
        report: String::new(),
        refusal: Refusal::default(),
    });
}

fn with<R>(operation: impl FnOnce(&mut State) -> R) -> R {
    STATE.with_borrow_mut(operation)
}

/// Run what can be refused. Zero stands for a refusal.
fn attempt(operation: impl FnOnce(&mut State) -> Result<u32, CoreError>) -> u32 {
    with(|state| {
        operation(state).unwrap_or_else(|error| {
            state.refusal = match &error {
                CoreError::Limit(limit) => match limit.resource {
                    Resource::Work => Refusal::TooMuchWork,
                    Resource::Depth => Refusal::Other,
                    _ => Refusal::TooLarge,
                },
                CoreError::InvalidPattern(_) => Refusal::BadPattern,
                _ => Refusal::Other,
            };
            state.report = match error {
                CoreError::InvalidPattern(reason) => reason,
                other => other.to_string(),
            };
            0
        })
    })
}

// ------------------------------------------------------------------ results

#[no_mangle]
pub extern "C" fn numbers() -> *const u32 {
    with(|state| state.numbers.as_ptr())
}
#[no_mangle]
pub extern "C" fn numbers_len() -> usize {
    with(|state| state.numbers.len())
}
#[no_mangle]
pub extern "C" fn text() -> *const u16 {
    with(|state| state.text.units().as_ptr())
}
#[no_mangle]
pub extern "C" fn text_len() -> usize {
    with(|state| state.text.len())
}
#[no_mangle]
pub extern "C" fn report() -> *const u8 {
    with(|state| state.report.as_ptr())
}
#[no_mangle]
pub extern "C" fn report_len() -> usize {
    with(|state| state.report.len())
}
#[no_mangle]
pub extern "C" fn refusal() -> u32 {
    with(|state| state.refusal as u32)
}
/// Give back what the results take, once they have been read.
#[no_mangle]
pub extern "C" fn clear_results() {
    with(|state| {
        state.numbers = Vec::new();
        state.text = JsString::default();
        state.report = String::new();
        state.repairs = Vec::new();
    });
}

// -------------------------------------------------------------------- input

/// Make room for a piece of this many bytes. Returns where to write it.
#[no_mangle]
pub extern "C" fn piece(bytes: usize) -> *mut u8 {
    with(|state| {
        state.input.piece.resize(bytes, 0);
        state.input.piece.as_mut_ptr()
    })
}
/// Take the piece in as UTF-8, which may end in the middle of a character.
#[no_mangle]
pub extern "C" fn push_utf8() {
    with(|state| state.input.push_utf8());
}
/// Take the piece in as little-endian UTF-16.
#[no_mangle]
pub extern "C" fn push_utf16() {
    with(|state| state.input.push_utf16());
}

// ---------------------------------------------------------------- documents

/// Format the text that was pushed. `file` drops a leading byte order mark, as reading a
/// file does and pasting does not. `diagnostics` has the repairs, and the only number is
/// the length of the source.
#[no_mangle]
pub extern "C" fn format_document(indent: usize, file: u32) -> u32 {
    attempt(|state| {
        let mut units = state.input.take();
        if file != 0 && units.first() == Some(&0xfeff) {
            units.remove(0);
        }
        let document = parse_string(JsString::from_units(units), &parse_options())?;
        let pretty = pretty(&document, indent)?;
        state.numbers = vec![document.source().len() as u32];
        state.repairs = document.into_repairs();
        Ok(state.documents.add(pretty))
    })
}

/// Repairs reported at a time, since the report of all may not fit in a string.
const REPAIRS: usize = 1 << 16;

/// Report the next of what was repaired in the document read last, as the report and five
/// numbers for each. Returns one more than how many, so one means that there are no more.
#[no_mangle]
pub extern "C" fn diagnostics(from: usize) -> u32 {
    attempt(|state| {
        let rest = state.repairs.get(from..).unwrap_or_default();
        let next = &rest[..rest.len().min(REPAIRS)];
        (state.report, state.numbers) = json::diagnostics(next)?;
        Ok(next.len() as u32 + 1)
    })
}

/// Read the text that was pushed as a value, which is left in the report as strict JSON.
#[no_mangle]
pub extern "C" fn read_value() -> u32 {
    attempt(|state| {
        let units = JsString::from_units(state.input.take());
        let value = project_value(&parse_string(units, &parse_options())?)?;
        state.report = minify(&value.to_document()?, MAX_TEXT_UNITS)?.to_utf8()?;
        Ok(1)
    })
}

fn pretty(document: &Document, indent: usize) -> Result<FormattedDocument, CoreError> {
    let options = FormatOptions {
        indent,
        max_output_units: MAX_TEXT_UNITS,
    };
    format(document, &options)
}

#[no_mangle]
pub extern "C" fn drop_document(document: u32) {
    with(|state| state.documents.drop(document));
}
#[no_mangle]
pub extern "C" fn document_text(document: u32) -> *const u16 {
    with(|state| state.documents.get(document).text().units().as_ptr())
}
#[no_mangle]
pub extern "C" fn document_text_len(document: u32) -> usize {
    with(|state| state.documents.get(document).text().len())
}
#[no_mangle]
pub extern "C" fn line_count(document: u32) -> usize {
    with(|state| state.documents.get(document).line_count())
}
/// How many lines are nodes rather than closing brackets.
#[no_mangle]
pub extern "C" fn node_count(document: u32) -> usize {
    with(|state| {
        let document = state.documents.get(document);
        let kinds = (0..document.line_count()).filter_map(|line| document.line(line).ok());
        kinds.filter(|line| line.kind != LineKind::Closer).count()
    })
}

/// What is on a line, as the numbers `LineInfo` is read from.
#[no_mangle]
pub extern "C" fn line(document: u32, line: usize) -> u32 {
    attempt(|state| {
        let line = state.documents.get(document).line(line)?;
        let key = line.key.unwrap_or(0..0);
        state.numbers.clear();
        state.numbers.extend(
            [
                line.span.start,
                line.span.end,
                line.depth,
                match line.kind {
                    LineKind::Scalar => 0,
                    LineKind::Object => 1,
                    LineKind::Array => 2,
                    LineKind::Closer => 3,
                },
                line.fold_end.unwrap_or(0),
                line.child_count,
                line.ordinal,
                line.parent.unwrap_or(0),
                key.start,
                key.len(),
            ]
            .map(|number| number as u32),
        );
        Ok(1)
    })
}

/// The coloured parts of a line: a kind, a start and an end each.
#[no_mangle]
pub extern "C" fn line_tokens(document: u32, line: usize) -> u32 {
    attempt(|state| {
        let tokens = state.documents.get(document).line_tokens(line)?;
        state.numbers.clear();
        for token in tokens {
            let kind = match token.kind {
                LineTokenKind::Key => 0,
                LineTokenKind::String => 1,
                LineTokenKind::Number => 2,
                LineTokenKind::Boolean => 3,
                LineTokenKind::Null => 4,
                LineTokenKind::Brace => 5,
                LineTokenKind::Bracket => 6,
                LineTokenKind::Comma => 7,
                LineTokenKind::Colon => 8,
            };
            state
                .numbers
                .extend([kind, token.range.start as u32, token.range.end as u32]);
        }
        Ok(1)
    })
}

/// A line as a tree node, in the report.
#[no_mangle]
pub extern "C" fn node(document: u32, line: usize) -> u32 {
    attempt(|state| {
        (state.report, state.text) = json::node(state.documents.get(document), line)?;
        Ok(1)
    })
}
/// The path of a line: segments in the report, and as most tools spell it in the text.
#[no_mangle]
pub extern "C" fn path_for_line(document: u32, line: usize) -> u32 {
    attempt(|state| {
        let document = state.documents.get(document);
        let path = document.path_for_line(json::node_line(document, line)?)?;
        state.report = json::path(&path)?;
        state.text = format_path(&path);
        Ok(1)
    })
}
/// One more than the line at the path that was pushed as a JSON array of strings, or zero.
#[no_mangle]
pub extern "C" fn line_for_path(document: u32) -> u32 {
    attempt(|state| {
        let units = JsString::from_units(state.input.take());
        let path = project_value(&parse_string(units, &parse_options())?)?;
        let segments: Vec<JsString> = path
            .root()
            .children()
            .filter_map(|(_, segment)| match segment.kind() {
                NodeKind::Scalar(Scalar::String(name)) => Some(name.clone()),
                _ => None,
            })
            .collect();
        let found = state.documents.get(document).line_for_path(&segments)?;
        Ok(found.map_or(0, |line| line as u32 + 1))
    })
}
/// The text of a node and all below it, or only of its value.
#[no_mangle]
pub extern "C" fn subtree(document: u32, line: usize, value_only: u32) -> u32 {
    attempt(|state| {
        let document = state.documents.get(document);
        let line = json::node_line(document, line)?;
        state.text = if value_only == 0 {
            document.subtree_text(line)?
        } else {
            document.value_text(line)?
        };
        Ok(1)
    })
}

/// Search for the text that was pushed. The numbers are a line, a start and an end for each
/// match. Returns two when the limit was reached.
#[no_mangle]
pub extern "C" fn search(
    document: u32,
    match_case: u32,
    regex: u32,
    scope: u32,
    max_matches: usize,
) -> u32 {
    attempt(|state| {
        let term = JsString::from_units(state.input.take());
        let options = SearchOptions {
            match_case: match_case != 0,
            regex: regex != 0,
            scope: match scope {
                1 => SearchScope::Keys,
                2 => SearchScope::Values,
                _ => SearchScope::All,
            },
            max_matches,
            ..SearchOptions::default()
        };
        let result = state.documents.get(document).search(&term, &options)?;
        state.numbers = result
            .matches
            .iter()
            .flat_map(|it| [it.line, it.range.start, it.range.end])
            .map(|number| number as u32)
            .collect();
        Ok(1 + u32::from(result.truncated))
    })
}

#[no_mangle]
pub extern "C" fn depth_that_fits(document: u32, budget: usize) -> usize {
    with(|state| {
        let document = state.documents.get(document);
        document.depth_that_fits(budget).unwrap_or(0)
    })
}

// ----------------------------------------------- handing a document over

/// Lines handed over at a time.
const ROWS: usize = 4096;

/// Lines from this one on, ten numbers each, up to `ROWS` of them.
#[no_mangle]
pub extern "C" fn rows(document: u32, from: usize) {
    with(|state| {
        let rows = state.documents.get(document).rows(from..from + ROWS);
        state.numbers.clear();
        state.numbers.extend(rows.flatten());
    });
}

/// Make room for the text of a document from another instance.
#[no_mangle]
pub extern "C" fn arriving_text(units: usize) -> *mut u16 {
    with(|state| {
        state.arriving = vec![0; units];
        state.arriving.as_mut_ptr()
    })
}

extern "C" {
    /// Write up to `count` numbers of the arriving rows, from this one on. Asked for bit by
    /// bit, so that they are never here twice.
    fn read_rows(to: *mut u32, from: usize, count: usize);
}

struct ArrivingRows {
    next: usize,
    count: usize,
    buffer: Vec<LineRow>,
}
impl Iterator for ArrivingRows {
    type Item = LineRow;
    fn next(&mut self) -> Option<LineRow> {
        if self.next == self.count {
            return None;
        }
        let at = self.next % ROWS;
        if at == 0 {
            let width = self.buffer[0].len();
            let rows = ROWS.min(self.count - self.next);
            // SAFETY: the buffer has room for `ROWS` rows, and any bits are a number.
            unsafe {
                read_rows(
                    self.buffer.as_mut_ptr().cast(),
                    self.next * width,
                    rows * width,
                );
            }
        }
        self.next += 1;
        Some(self.buffer[at])
    }
    fn size_hint(&self) -> (usize, Option<usize>) {
        let left = self.count - self.next;
        (left, Some(left))
    }
}

/// Take over a document of this many lines, whose text was written to `arriving_text`.
#[no_mangle]
pub extern "C" fn adopt(lines: usize) -> u32 {
    attempt(|state| {
        let text = JsString::from_units(std::mem::take(&mut state.arriving));
        let rows = ArrivingRows {
            next: 0,
            count: lines,
            buffer: vec![LineRow::default(); ROWS],
        };
        let document = FormattedDocument::from_rows(text, rows)?;
        Ok(state.documents.add(document))
    })
}

// -------------------------------------------------------------------- folds

#[no_mangle]
pub extern "C" fn new_folds(document: u32, hide_closers: u32) -> u32 {
    attempt(|state| {
        let closers = if hide_closers == 0 {
            ClosingLines::Show
        } else {
            ClosingLines::Hide
        };
        let folds = Folds::new(state.documents.get(document), closers)?;
        Ok(state.folds.add(folds))
    })
}
#[no_mangle]
pub extern "C" fn drop_folds(folds: u32) {
    with(|state| state.folds.drop(folds));
}
#[no_mangle]
pub extern "C" fn is_collapsed(folds: u32, line: usize) -> u32 {
    with(|state| state.folds.get(folds).is_collapsed(line).into())
}
#[no_mangle]
pub extern "C" fn visible_count(folds: u32) -> usize {
    with(|state| state.folds.get(folds).visible_count())
}
#[no_mangle]
pub extern "C" fn toggle(folds: u32, line: usize) -> u32 {
    attempt(|state| state.folds.get(folds).toggle(line).map(|()| 1))
}
#[no_mangle]
pub extern "C" fn collapse_below_depth(folds: u32, depth: usize) -> u32 {
    attempt(|state| {
        state
            .folds
            .get(folds)
            .collapse_below_depth(depth)
            .map(|()| 1)
    })
}
#[no_mangle]
pub extern "C" fn expand_all(folds: u32) -> u32 {
    attempt(|state| state.folds.get(folds).expand_all().map(|()| 1))
}
/// Returns two when something was opened.
#[no_mangle]
pub extern "C" fn expose(folds: u32, line: usize) -> u32 {
    attempt(|state| {
        state
            .folds
            .get(folds)
            .expose(line)
            .map(|it| 1 + u32::from(it))
    })
}
/// One more than the line at a row, or zero past the end.
#[no_mangle]
pub extern "C" fn line_at(folds: u32, row: usize) -> usize {
    with(|state| state.folds.get(folds).line_at(row).map_or(0, |it| it + 1))
}
/// One more than the row of a line, or zero when it is hidden.
#[no_mangle]
pub extern "C" fn row_at(folds: u32, line: usize) -> usize {
    with(|state| state.folds.get(folds).row_at(line).map_or(0, |it| it + 1))
}

/// What a graph shows. The numbers are whether it is truncated and how many nodes there are;
/// then a line, a depth, and whether it is collapsed and expandable for each node; then the
/// two lines of each link.
#[no_mangle]
pub extern "C" fn graph(folds: u32, budget: usize) -> u32 {
    attempt(|state| {
        let graph = state.folds.get(folds).graph(budget)?;
        state.numbers.clear();
        state
            .numbers
            .extend([graph.truncated.into(), graph.nodes.len() as u32]);
        for node in &graph.nodes {
            state.numbers.extend([
                node.line as u32,
                node.depth as u32,
                node.collapsed.into(),
                node.expandable.into(),
            ]);
        }
        for edge in &graph.edges {
            state.numbers.extend([edge.from as u32, edge.to as u32]);
        }
        Ok(1)
    })
}

// --------------------------------------------------------------- comparison

#[no_mangle]
pub extern "C" fn new_comparison() -> u32 {
    with(|state| state.comparisons.add(Comparison::default()))
}
#[no_mangle]
pub extern "C" fn drop_comparison(comparison: u32) {
    with(|state| state.comparisons.drop(comparison));
}

/// Read the text that was pushed as one side of a comparison, zero being the original.
/// Returns that value formatted, as a document, and leaves what `format_document` does.
#[no_mangle]
pub extern "C" fn take_side(comparison: u32, side: usize, indent: usize) -> u32 {
    attempt(|state| {
        let units = JsString::from_units(state.input.take());
        let document = parse_string(units, &parse_options())?;
        let value = project_value(&document)?;
        state.numbers = vec![document.source().len() as u32];
        let repairs = document.into_repairs();
        let pretty = pretty(&value.to_document()?, indent)?;
        state.repairs = repairs;
        state.comparisons.get(comparison).sides[side] = Some(value);
        Ok(state.documents.add(pretty))
    })
}

/// Compare the two sides. The report has the changes.
#[no_mangle]
pub extern "C" fn compare_sides(comparison: u32, strict: u32, array_align_budget: usize) -> u32 {
    attempt(|state| {
        let comparison = state.comparisons.get(comparison);
        let [Some(old), Some(new)] = &comparison.sides else {
            return Err(CoreError::InvalidPath);
        };
        let options = DiffOptions {
            strict: strict != 0,
            array_align_budget,
            ..DiffOptions::default()
        };
        comparison.changes = compare(old, new, &options)?;
        // Only the original is needed to apply changes to.
        comparison.sides[1] = None;
        state.report = json::changes(&comparison.changes)?;
        Ok(1)
    })
}

/// Apply the changes whose positions were written to `piece`. The text is the new original.
#[no_mangle]
pub extern "C" fn apply_changes(comparison: u32, indent: usize) -> u32 {
    attempt(|state| {
        let comparison = state.comparisons.get(comparison);
        let Some(old) = &comparison.sides[0] else {
            return Err(CoreError::InvalidPath);
        };
        let chosen = state.input.piece.chunks_exact(4).filter_map(|bytes| {
            let index = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
            comparison.changes.get(index as usize)
        });
        let result = apply(old, chosen)?;
        state.text = pretty(&result.to_document()?, indent)?.into_text();
        Ok(1)
    })
}
