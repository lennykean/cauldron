//! Doubly linked lists of things that hold their own links. Adding and removing
//! needs no memory, so it cannot fail, and takes the same short time however long
//! the list is.

use crate::sync::Field;
use core::marker::PhantomData;
use core::ptr;

/// The place of an item in a list. Only used by whoever may use the list, which
/// is usually whoever holds its lock.
#[repr(C)]
pub struct Link<T> {
    next: Field<*const T>,
    /// Null for the first item, and `NOWHERE` while it is in no list.
    previous: Field<*const T>,
}

impl<T> Link<T> {
    const NOWHERE: *const T = ptr::without_provenance(usize::MAX);

    pub const fn new() -> Self {
        Self { next: Field::new(ptr::null()), previous: Field::new(Self::NOWHERE) }
    }

    pub fn is_in_list(&self) -> bool {
        self.previous.get() != Self::NOWHERE
    }
}

/// Something that can be in a list. If it can be in several at the same time,
/// `Which` says which one this is about.
pub trait Item<Which = ()>: Sized {
    fn link(&self) -> &Link<Self>;
}

/// The list does not own its items. Whoever releases an item has to remove it
/// from the list before that.
#[repr(C)]
pub struct List<T, Which = ()> {
    first: *const T,
    last: *const T,
    which: PhantomData<Which>,
}

impl<T: Item<Which>, Which> List<T, Which> {
    pub const EMPTY: Self = Self { first: ptr::null(), last: ptr::null(), which: PhantomData };

    pub fn is_empty(&self) -> bool {
        self.first.is_null()
    }

    /// The result can be used until somebody releases the item.
    pub fn first<'a>(&self) -> Option<&'a T> {
        unsafe { self.first.as_ref() }
    }

    pub fn last<'a>(&self) -> Option<&'a T> {
        unsafe { self.last.as_ref() }
    }

    /// Adds an item at the end. It must not be in this list, or in another one of
    /// the same kind.
    pub fn push(&mut self, item: &T) {
        let link = item.link();
        debug_assert!(!link.is_in_list());
        link.previous.set(self.last);
        link.next.set(ptr::null());
        match unsafe { self.last.as_ref() } {
            Some(last) => last.link().next.set(item),
            None => self.first = item,
        }
        self.last = item;
    }

    pub fn push_first(&mut self, item: &T) {
        let link = item.link();
        debug_assert!(!link.is_in_list());
        link.previous.set(ptr::null());
        link.next.set(self.first);
        match unsafe { self.first.as_ref() } {
            Some(first) => first.link().previous.set(item),
            None => self.last = item,
        }
        self.first = item;
    }

    /// Removes an item, if it is in the list. Returns whether it was.
    pub fn remove(&mut self, item: &T) -> bool {
        let link = item.link();
        if !link.is_in_list() {
            return false;
        }
        let (previous, next) = (link.previous.replace(Link::<T>::NOWHERE), link.next.get());
        match unsafe { previous.as_ref() } {
            Some(previous) => previous.link().next.set(next),
            None => self.first = next,
        }
        match unsafe { next.as_ref() } {
            Some(next) => next.link().previous.set(previous),
            None => self.last = previous,
        }
        true
    }

    /// Removes and returns the first item.
    pub fn pop<'a>(&mut self) -> Option<&'a T> {
        let item = self.first()?;
        self.remove(item);
        Some(item)
    }

    /// The items from the first to the last one. The caller may remove the item
    /// that it just got from the list, but no other one.
    pub fn iter<'a>(&self) -> impl Iterator<Item = &'a T> + use<'a, T, Which>
    where
        T: 'a,
    {
        let mut next = self.first;
        core::iter::from_fn(move || {
            let item = unsafe { next.as_ref()? };
            next = item.link().next.get();
            Some(item)
        })
    }
}
