//! Text coming in from JavaScript, piece by piece.

/// A document on its way in.
#[derive(Default)]
pub struct Input {
    /// Room for the next piece. Kept between pieces, so that `units` stays the last thing
    /// in memory and can grow where it is.
    pub piece: Vec<u8>,
    units: Vec<u16>,
    /// The start of a character whose remaining bytes are in the next piece.
    partial: Vec<u8>,
}

impl Input {
    /// Decode a piece as a browser's `TextDecoder` does, replacing invalid bytes.
    pub fn push_utf8(&mut self) {
        let joined;
        let mut rest = if self.partial.is_empty() {
            self.piece.as_slice()
        } else {
            joined = [std::mem::take(&mut self.partial), self.piece.clone()].concat();
            &joined
        };
        loop {
            let (valid, invalid) = match std::str::from_utf8(rest) {
                Ok(_) => (rest.len(), Some(0)),
                Err(error) => (error.valid_up_to(), error.error_len()),
            };
            push_text(&mut self.units, &rest[..valid]);
            rest = &rest[valid..];
            match invalid {
                Some(0) => return,
                Some(length) => {
                    self.units.push(REPLACEMENT);
                    rest = &rest[length..];
                }
                None => {
                    self.partial = rest.to_vec();
                    return;
                }
            }
        }
    }

    /// Take the piece in as little-endian UTF-16, isolated surrogates included.
    pub fn push_utf16(&mut self) {
        let pairs = self.piece.chunks_exact(2);
        self.units
            .extend(pairs.map(|pair| u16::from_le_bytes([pair[0], pair[1]])));
    }

    /// The whole document. A character cut off by its end is replaced.
    pub fn take(&mut self) -> Vec<u16> {
        if !self.partial.is_empty() {
            self.units.push(REPLACEMENT);
        }
        std::mem::take(self).units
    }
}

const REPLACEMENT: u16 = 0xfffd;

/// Append valid UTF-8. Runs of ASCII are widened together, which is most of any JSON.
fn push_text(units: &mut Vec<u16>, mut bytes: &[u8]) {
    while !bytes.is_empty() {
        let ascii = bytes
            .iter()
            .position(|byte| !byte.is_ascii())
            .unwrap_or(bytes.len());
        units.extend(bytes[..ascii].iter().map(|&byte| u16::from(byte)));
        bytes = &bytes[ascii..];
        let other = bytes.iter().position(u8::is_ascii).unwrap_or(bytes.len());
        let text = std::str::from_utf8(&bytes[..other]).expect("cut between characters");
        units.extend(text.encode_utf16());
        bytes = &bytes[other..];
    }
}
