//! Things in the kernel's heap: with several users, or in a list.

use crate::{Result, heap};
use core::marker::PhantomData;
use core::mem::ManuallyDrop;
use core::ops::Deref;
use core::ptr::{self, NonNull};
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

/// A pointer to something that several others use. Each copy is one use. The last
/// one to go away releases it.
#[repr(transparent)]
pub struct Shared<T>(NonNull<Counted<T>>);

#[repr(C)]
struct Counted<T> {
    value: T,
    users: AtomicU32,
}

impl<T> Shared<T> {
    pub fn new(value: T) -> Result<Self> {
        let block = heap::allocate(size_of::<Counted<T>>())?.cast::<Counted<T>>();
        unsafe {
            block.write(Counted { value, users: AtomicU32::new(1) });
            Ok(Self(NonNull::new_unchecked(block)))
        }
    }

    /// Is it the same thing, and not only an equal one?
    pub fn is(&self, other: &T) -> bool {
        ptr::eq(&**self, other)
    }

    /// Turns this use into an ordinary pointer. `take_back` ends it.
    pub fn keep(self) -> &'static T {
        unsafe { &(*ManuallyDrop::new(self).0.as_ptr()).value }
    }

    /// Ends what `keep` began: the caller has one use again.
    ///
    /// # Safety
    /// The pointer must come from `keep`, and can be taken back once.
    pub unsafe fn take_back(value: &'static T) -> Self {
        // The value is the first field, so it has the address of the block.
        Self(NonNull::from(value).cast())
    }

    /// One more use of something that is being used.
    ///
    /// # Safety
    /// It must have been created by `new`, and nobody may end its last use before
    /// this returns.
    pub unsafe fn again(value: &T) -> Self {
        let this = ManuallyDrop::new(Self(NonNull::from(value).cast()));
        (*this).clone()
    }

    /// Like `again`, but the last use may have ended. Then the value is only still
    /// there because its `drop` waits for a lock that the caller holds.
    ///
    /// # Safety
    /// As described.
    pub unsafe fn try_again(value: &T) -> Option<Self> {
        let block: NonNull<Counted<T>> = NonNull::from(value).cast();
        let add = |users: u32| users.checked_sub(1).map(|_| users + 1);
        unsafe { block.as_ref() }.users.try_update(SeqCst, SeqCst, add).ok().map(|_| Self(block))
    }
}

impl<T> Clone for Shared<T> {
    fn clone(&self) -> Self {
        unsafe { self.0.as_ref() }.users.fetch_add(1, SeqCst);
        Self(self.0)
    }
}

impl<T> Deref for Shared<T> {
    type Target = T;

    #[inline(always)]
    fn deref(&self) -> &T {
        unsafe { &(*self.0.as_ptr()).value }
    }
}

impl<T> Drop for Shared<T> {
    fn drop(&mut self) {
        let block = self.0.as_ptr();
        unsafe {
            if (*block).users.fetch_sub(1, SeqCst) == 1 {
                block.drop_in_place();
                heap::release(block.cast(), size_of::<Counted<T>>());
            }
        }
    }
}

/// A list where things are added at the end and usually taken from the front.
#[repr(C)]
pub struct List<T> {
    first: *mut Item<T>,
    last: *mut Item<T>,
    len: usize,
}

#[repr(C)]
struct Item<T> {
    value: T,
    next: *mut Item<T>,
}

impl<T> List<T> {
    pub const EMPTY: Self = Self { first: ptr::null_mut(), last: ptr::null_mut(), len: 0 };

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn push(&mut self, value: T) -> Result<()> {
        let item = heap::allocate(size_of::<Item<T>>())?.cast::<Item<T>>();
        unsafe { item.write(Item { value, next: ptr::null_mut() }) };
        self.append(item);
        Ok(())
    }

    fn append(&mut self, item: *mut Item<T>) {
        if self.last.is_null() {
            self.first = item;
        } else {
            unsafe { (*self.last).next = item };
        }
        self.last = item;
        self.len += 1;
    }

    /// Takes the first item out of the list, without releasing it.
    fn detach(&mut self) -> Option<*mut Item<T>> {
        let item = self.first;
        if item.is_null() {
            return None;
        }
        self.first = unsafe { ptr::replace(&raw mut (*item).next, ptr::null_mut()) };
        if self.first.is_null() {
            self.last = ptr::null_mut();
        }
        self.len -= 1;
        Some(item)
    }

    pub fn pop(&mut self) -> Option<T> {
        self.detach().map(|item| {
            let value = unsafe { ptr::read(&raw const (*item).value) };
            heap::release(item.cast(), size_of::<Item<T>>());
            value
        })
    }

    /// Moves the first value to the end of another list. This cannot fail, because
    /// it needs no memory.
    pub fn pass_to(&mut self, other: &mut List<T>) {
        if let Some(item) = self.detach() {
            other.append(item);
        }
    }

    pub fn first(&self) -> Option<&T> {
        self.iter().next()
    }

    pub fn iter(&self) -> Items<'_, T> {
        Items { next: self.first, list: PhantomData }
    }

    /// Takes out what `matches` returns true for.
    pub fn take_where(&mut self, mut matches: impl FnMut(&T) -> bool) -> List<T> {
        let mut taken = Self::EMPTY;
        for _ in 0..self.len {
            let Some(first) = self.first() else { break };
            if matches(first) {
                self.pass_to(&mut taken);
            } else if let Some(item) = self.detach() {
                self.append(item);
            }
        }
        taken
    }

    pub fn take(&mut self) -> List<T> {
        core::mem::replace(self, Self::EMPTY)
    }
}

pub struct Items<'a, T> {
    next: *mut Item<T>,
    list: PhantomData<&'a List<T>>,
}

impl<'a, T> Iterator for Items<'a, T> {
    type Item = &'a T;

    fn next(&mut self) -> Option<&'a T> {
        let item = unsafe { self.next.as_ref() }?;
        self.next = item.next;
        Some(&item.value)
    }
}

impl<T> Drop for List<T> {
    fn drop(&mut self) {
        while self.pop().is_some() {}
    }
}
