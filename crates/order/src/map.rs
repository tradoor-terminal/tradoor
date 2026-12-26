//! A map by name that keeps the order things came in, as JavaScript's does:
//! what is shown first and what is forgotten first both go by it. Small, where
//! the standard library's own maps weigh several kB of wasm for each kind.

use crate::kinds::Name;

pub struct Map<V> {
    /// In the order they came; one taken out leaves its place empty until the next tidying.
    rows: Vec<Option<(Name, V)>>,
    /// Where each is by its hash: its row and one, or 0.
    table: Vec<u32>,
    live: usize,
}

pub type Set = Map<()>;

impl<V> Default for Map<V> {
    fn default() -> Self {
        Map { rows: Vec::new(), table: Vec::new(), live: 0 }
    }
}

/// FNV-1a.
fn hash(key: &str) -> usize {
    key.bytes().fold(0x811c_9dc5_u32, |h, b| (h ^ u32::from(b)).wrapping_mul(0x0100_0193)) as usize
}

impl<V> Map<V> {
    fn row(&self, key: &str) -> Option<usize> {
        let mask = self.table.len().checked_sub(1)?;
        let mut i = hash(key) & mask;
        while self.table[i] != 0 {
            let row = self.table[i] as usize - 1;
            if self.rows[row].as_ref().is_some_and(|(k, _)| **k == *key) {
                return Some(row);
            }
            i = (i + 1) & mask;
        }
        None
    }

    /// The empty places gone, and room for as many again.
    fn tidy(&mut self) {
        self.rows.retain(Option::is_some);
        self.table = vec![0; (self.live * 4).next_power_of_two().max(8)];
        for row in 0..self.rows.len() {
            self.point(row);
        }
    }

    fn point(&mut self, row: usize) {
        let Some((key, _)) = &self.rows[row] else { return };
        let mask = self.table.len() - 1;
        let mut i = hash(key) & mask;
        while self.table[i] != 0 {
            i = (i + 1) & mask;
        }
        self.table[i] = row as u32 + 1;
    }

    pub fn get(&self, key: &str) -> Option<&V> {
        self.rows[self.row(key)?].as_ref().map(|(_, v)| v)
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut V> {
        let row = self.row(key)?;
        self.rows[row].as_mut().map(|(_, v)| v)
    }

    pub fn has(&self, key: &str) -> bool {
        self.row(key).is_some()
    }

    /// Put there; one there already keeps its place.
    pub fn set(&mut self, key: &Name, value: V) {
        if let Some(there) = self.get_mut(key) {
            *there = value;
            return;
        }
        if (self.rows.len() + 1) * 2 > self.table.len() {
            self.tidy();
        }
        self.rows.push(Some((key.clone(), value)));
        self.live += 1;
        self.point(self.rows.len() - 1);
    }

    pub fn take(&mut self, key: &str) -> Option<V> {
        let row = self.row(key)?;
        self.live -= 1;
        self.rows[row].take().map(|(_, v)| v)
    }

    /// The oldest forgotten until there are no more than `most`.
    pub fn keep(&mut self, most: usize) {
        let mut row = 0;
        while self.live > most && row < self.rows.len() {
            if self.rows[row].take().is_some() {
                self.live -= 1;
            }
            row += 1;
        }
    }

    pub fn len(&self) -> usize {
        self.live
    }

    pub fn is_empty(&self) -> bool {
        self.live == 0
    }

    pub fn clear(&mut self) {
        *self = Map::default();
    }

    pub fn iter(&self) -> impl Iterator<Item = (&Name, &V)> {
        self.rows.iter().flatten().map(|(k, v)| (k, v))
    }

    pub fn values(&self) -> impl Iterator<Item = &V> {
        self.rows.iter().flatten().map(|(_, v)| v)
    }

    pub fn values_mut(&mut self) -> impl Iterator<Item = &mut V> {
        self.rows.iter_mut().flatten().map(|(_, v)| v)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Against a plain list, over many changes: the same things in the same order.
    #[test]
    fn it_keeps_what_a_plain_list_keeps() {
        let (mut map, mut list) = (Map::default(), Vec::<(Name, u32)>::new());
        let mut n = 7_u32;
        for step in 0..60_000_u32 {
            n = n.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let key: Name = format!("k{}", (n >> 8) % 300).into();
            match n >> 29 {
                0..=4 => {
                    map.set(&key, step);
                    match list.iter_mut().find(|(k, _)| *k == key) {
                        Some(x) => x.1 = step,
                        None => list.push((key, step)),
                    }
                }
                5 | 6 => {
                    let at = list.iter().position(|(k, _)| *k == key);
                    assert_eq!(map.take(&key), at.map(|i| list.remove(i).1));
                }
                _ if step % 97 == 0 => {
                    map.keep(120);
                    list.drain(..list.len().saturating_sub(120));
                }
                _ => assert_eq!(map.get(&key), list.iter().find(|(k, _)| *k == key).map(|x| &x.1)),
            }
            assert_eq!(map.len(), list.len());
            if step % 500 == 0 {
                assert!(map.iter().map(|(k, v)| (k.clone(), *v)).eq(list.iter().cloned()));
            }
        }
        map.clear();
        assert!(map.is_empty() && map.get("k1").is_none());
    }
}
