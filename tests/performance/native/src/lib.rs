use aho_corasick::AhoCorasick;
use napi::bindgen_prelude::{Buffer, BufferSlice, Error, Result};
use napi_derive::napi;

#[napi(object)]
pub struct Query {
    pub exact: Buffer,
    pub prefix: Buffer,
    pub suffix: Buffer,
}

#[napi(object)]
#[derive(Default)]
pub struct Hit {
    pub offset: Option<u32>,
    pub score: u32,
    pub tied: bool,
}

impl Hit {
    fn accept(&mut self, byte: usize, score: u32) {
        if byte % 2 != 0 {
            return;
        }
        if score > self.score {
            self.offset = Some((byte / 2) as u32);
            self.score = score;
            self.tied = false;
        } else if score == self.score {
            self.tied = true;
        }
    }
}

// Experimental only. Inputs and patterns use UTF-16LE, including lone surrogates.
#[napi]
pub struct Batch {
    matcher: AhoCorasick,
    context: Vec<(Vec<u8>, Vec<u8>)>,
    hits: Vec<Hit>,
    cursor: usize,
}

#[napi]
impl Batch {
    #[napi(constructor)]
    pub fn new(queries: Vec<Query>) -> Result<Self> {
        if queries.is_empty()
            || queries.len() > 4096
            || queries.iter().any(|q| {
                q.exact.is_empty()
                    || [&q.exact, &q.prefix, &q.suffix]
                        .iter()
                        .any(|s| s.len() % 2 != 0 || s.len() > 65536)
            })
            || queries
                .iter()
                .map(|q| q.exact.len() + q.prefix.len() + q.suffix.len())
                .sum::<usize>()
                > 4 * 1024 * 1024
        {
            return Err(Error::from_reason("Invalid quote batch"));
        }
        let matcher = AhoCorasick::new(queries.iter().map(|q| q.exact.as_ref()))
            .map_err(|_| Error::from_reason("Cannot build matcher"))?;
        Ok(Self {
            matcher,
            context: queries
                .iter()
                .map(|q| (q.prefix.to_vec(), q.suffix.to_vec()))
                .collect(),
            hits: queries.iter().map(|_| Hit::default()).collect(),
            cursor: 0,
        })
    }

    // Return to the worker between chunks so termination can take effect.
    #[napi]
    pub fn step(&mut self, text: BufferSlice<'_>) -> Result<bool> {
        if text.len() % 2 != 0 || self.cursor > text.len() {
            return Err(Error::from_reason("Invalid UTF-16 input"));
        }
        let stop = (self.cursor + 512 * 1024).min(text.len());
        let limit = (stop + self.matcher.max_pattern_len() - 1).min(text.len());
        for m in self
            .matcher
            .find_overlapping_iter(&text[self.cursor..limit])
        {
            let start = self.cursor + m.start();
            if start >= stop || start % 2 != 0 {
                continue;
            }
            let index = m.pattern().as_usize();
            let (left, right) = &self.context[index];
            let prefix = !left.is_empty() && text[..start].ends_with(left);
            let suffix = !right.is_empty() && text[self.cursor + m.end()..].starts_with(right);
            self.hits[index].accept(start, 2 + u32::from(prefix) + u32::from(suffix));
        }
        self.cursor = stop;
        Ok(stop == text.len())
    }

    #[napi]
    pub fn results(&self) -> Vec<Hit> {
        self.hits
            .iter()
            .map(|h| Hit {
                offset: h.offset,
                tied: h.tied,
                score: h.score,
            })
            .collect()
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_only_aligned_overlapping_matches() {
        let mut result = Hit::default();
        result.accept(3, 2);
        result.accept(4, 2);
        result.accept(6, 2);
        assert_eq!(result.offset, Some(2));
        assert!(result.tied);
        result.accept(10, 4);
        assert_eq!(result.offset, Some(5));
        assert!(!result.tied);
    }
}
