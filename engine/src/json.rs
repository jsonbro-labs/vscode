//! Results that cross as JSON.

use crate::MAX_TEXT_UNITS;
use jsonbro_core::{
    format, minify, Change, CoreError, DiffOperation, FormatOptions, FormattedDocument, JsString,
    LineKind, NodeKind, PathSegment, Position, Repair, Resource, ResourceLimit, Scalar, Value,
};
use std::{collections::HashMap, fmt::Write};

/// JSON being written, which stops where a browser could no longer hold it as a string.
struct Out(String);
impl Out {
    fn push(&mut self, text: &str) -> Result<(), CoreError> {
        if self.0.len() + text.len() > MAX_TEXT_UNITS {
            return Err(CoreError::Limit(ResourceLimit {
                resource: Resource::Output,
                limit: MAX_TEXT_UNITS,
                requested: None,
            }));
        }
        self.0
            .try_reserve(text.len())
            .map_err(|_| CoreError::Allocation)?;
        self.0.push_str(text);
        Ok(())
    }
    fn list<T>(
        &mut self,
        items: impl IntoIterator<Item = T>,
        mut item: impl FnMut(&mut Self, T) -> Result<(), CoreError>,
    ) -> Result<(), CoreError> {
        self.push("[")?;
        for (index, it) in items.into_iter().enumerate() {
            if index > 0 {
                self.push(",")?;
            }
            item(self, it)?;
        }
        self.push("]")
    }
    /// A side of a change: its value or, if JavaScript would round a number in it, the text
    /// the panel shows for it, which is on one line only if it is short.
    fn side(&mut self, side: &str, value: &Value) -> Result<(), CoreError> {
        let document = value.to_document()?;
        let compact = minify(&document, MAX_TEXT_UNITS)?;
        if !has_long_number(value)? {
            self.push(&format!(r#","{side}Value":"#))?;
            return self.push(&compact.to_utf8()?);
        }
        self.push(&format!(r#","{side}Text":"#))?;
        if compact.len() <= ONE_LINE {
            return self.push(&compact.to_json());
        }
        drop(compact);
        let options = FormatOptions {
            max_output_units: MAX_TEXT_UNITS,
            ..FormatOptions::default()
        };
        let text = format(&document, &options)?.into_text();
        drop(document);
        self.push(&text.to_json())
    }
}

/// The longest object or array the panel shows on one line. As in `diff.ts`.
const ONE_LINE: usize = 80;

fn has_long_number(value: &Value) -> Result<bool, CoreError> {
    let mut open = vec![value.root()];
    while let Some(part) = open.pop() {
        if matches!(part.kind(), NodeKind::Scalar(Scalar::LongNumber(_))) {
            return Ok(true);
        }
        let children = part.children();
        open.try_reserve(children.len())
            .map_err(|_| CoreError::Allocation)?;
        open.extend(children.map(|(_, child)| child));
    }
    Ok(false)
}

/// What the panel's `Diagnostic[]` is made of: the different kinds, severities and messages
/// in JSON, and five numbers for each repair, which are its place among those, its offset,
/// length, line and column. Millions of repairs tend to share a few messages, and repeating
/// those as JSON was most of the time a damaged document took.
pub fn diagnostics(repairs: &[Repair]) -> Result<(String, Vec<u32>), CoreError> {
    let mut places = HashMap::new();
    let mut different = Vec::new();
    let mut numbers = Vec::new();
    numbers
        .try_reserve_exact(repairs.len() * 5)
        .map_err(|_| CoreError::Allocation)?;
    for repair in repairs {
        let key = (&repair.message, repair.kind as u8, repair.severity as u8);
        let place = *places.entry(key).or_insert_with(|| {
            different.push(repair);
            different.len() - 1
        });
        let Position { line, column } = repair.position;
        numbers.extend([place, repair.offset, repair.length, line, column].map(|it| it as u32));
    }
    let mut out = Out(String::new());
    out.list(different, |out, repair| {
        out.push(&format!(
            r#"{{"kind":"{}","severity":"{}","message":{}}}"#,
            kebab(&format!("{:?}", repair.kind)),
            kebab(&format!("{:?}", repair.severity)),
            repair.message.to_json(),
        ))
    })?;
    Ok((out.0, numbers))
}

/// `MissingComma` as `missing-comma`.
fn kebab(name: &str) -> String {
    let mut out = String::new();
    for (index, char) in name.chars().enumerate() {
        if char.is_uppercase() && index > 0 {
            out.push('-');
        }
        out.push(char.to_ascii_lowercase());
    }
    out
}

/// Path segments as an array of strings.
pub fn path(segments: &[JsString]) -> Result<String, CoreError> {
    let mut out = Out(String::new());
    out.list(segments, |out, it| out.push(&it.to_json()))?;
    Ok(out.0)
}

/// A line as the panel's `NodeView`, less what is only wording, and a scalar's text, which
/// may be most of the document. A line that closes a container stands for the container.
pub fn node(document: &FormattedDocument, line: usize) -> Result<(String, JsString), CoreError> {
    let node = document.tree_node(node_line(document, line)?)?;
    let mut out = String::new();
    let _ = write!(
        out,
        r#"{{"line":{},"depth":{},"type":"{}","childCount":{},"expandable":{}"#,
        node.line,
        node.depth,
        format!("{:?}", node.node_type).to_ascii_lowercase(),
        node.child_count,
        node.expandable
    );
    if let Some(key) = node.key {
        let _ = write!(out, r#","key":{}"#, key.to_json());
    }
    if let Some(index) = node.index {
        let _ = write!(out, r#","index":{index}"#);
    }
    out.push('}');
    let value = node.value.unwrap_or_default();
    let mut units = Vec::new();
    units
        .try_reserve_exact(value.len())
        .map_err(|_| CoreError::Allocation)?;
    units.extend_from_slice(value);
    Ok((out, JsString::from_units(units)))
}

/// The line that is a node: this one, or the container it closes.
pub fn node_line(document: &FormattedDocument, line: usize) -> Result<usize, CoreError> {
    let found = document.line(line)?;
    Ok(match (found.kind, found.parent) {
        (LineKind::Closer, Some(container)) => container,
        _ => line,
    })
}

/// Changes as the panel's `DiffResult[]`.
pub fn changes(operations: &[DiffOperation]) -> Result<String, CoreError> {
    let mut out = Out(String::new());
    out.list(operations, |out, operation| {
        out.push(r#"{"path":"#)?;
        out.list(&operation.path, |out, it| {
            out.push(&it.to_js_string().to_json())
        })?;
        out.push(r#","kinds":"#)?;
        out.list(&operation.path, |out, it| {
            out.push(match it {
                PathSegment::Key(_) => r#""key""#,
                PathSegment::Index(_) => r#""index""#,
            })
        })?;
        match &operation.change {
            Change::Added { value, anchor } => {
                out.push(r#","type":"added""#)?;
                out.side("new", value)?;
                if let Some(anchor) = anchor {
                    out.push(&format!(r#","arrayAnchor":{anchor}"#))?;
                }
            }
            Change::Removed { old } => {
                out.push(r#","type":"removed""#)?;
                out.side("old", old)?;
            }
            Change::Modified { old, new } => {
                out.push(r#","type":"modified""#)?;
                out.side("old", old)?;
                out.side("new", new)?;
            }
        }
        out.push("}")
    })?;
    Ok(out.0)
}
