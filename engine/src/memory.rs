//! Memory that grows in steps worth taking.

use std::alloc::{GlobalAlloc, Layout, System};
use std::arch::wasm32::memory_size;

/// The standard allocator, except that memory which had to grow for something small grows
/// some more. A damaged document can need millions of small messages, for which memory
/// would grow 64 KB at a time, and a browser that already holds much of it collects
/// garbage each time.
pub struct Allocator;

const PAGE: usize = 1 << 16;
const MOST_AHEAD: usize = 32 << 20;

// SAFETY: every request goes to the standard allocator unchanged.
//
// None of this may be inlined. The compiler takes what was just allocated for fresh and
// unwritten memory, but the allocator keeps the size of a block right before it. With
// `dealloc` merged into the code that allocated, reading that size was taken for undefined,
// and the check on it was turned into a panic. The attribute is only a request, so a new
// compiler has to be tried: when this goes wrong, the first document already fails, as
// does every test that uses the optimised module.
unsafe impl GlobalAlloc for Allocator {
    #[inline(never)]
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let before = memory_size::<0>();
        let found = System.alloc(layout);
        if memory_size::<0>() > before {
            let ahead = (before * PAGE / 8).min(MOST_AHEAD);
            if let (true, Ok(room)) = (layout.size() < ahead, Layout::array::<u8>(ahead)) {
                // Given back at once, it is where the next requests are served from.
                let start = System.alloc(room);
                if !start.is_null() {
                    System.dealloc(start, room);
                }
            }
        }
        found
    }
    #[inline(never)]
    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        System.dealloc(at, layout);
    }
    #[inline(never)]
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        System.alloc_zeroed(layout)
    }
    #[inline(never)]
    unsafe fn realloc(&self, at: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        System.realloc(at, layout, size)
    }
}
