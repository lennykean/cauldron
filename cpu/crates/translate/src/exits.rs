//! The shared code for ways out of a region.
//!
//! A region has many ways out that are rarely taken, and each of them has to write the
//! registers that have changed to the CPU state. Most of these registers are the same ones. So
//! this code is shared: it is a tree where every node writes one register and goes on with its
//! parent, and the root jumps to the code outside. A way out begins at the node from which on
//! exactly its registers are written.

use crate::registers::members;
use crate::{MAX_REGISTERS, Set, TO_INTERPRETER, TO_INTERPRETER_FOR_ADDRESS};
use alloc::vec::Vec;
use wasm::Label;

pub(crate) const ROOT: u32 = 0;
const NONE: u32 = u32::MAX;

#[derive(Clone, Copy)]
pub(crate) struct Node {
    /// What it writes, unless it is the root. For `TO_INTERPRETER` and the one for addresses, that is
    /// a local.
    pub register: u8,
    pub parent: u32,
    first_child: u32,
    next: u32,
    /// Do others jump here, and not just fall into it?
    is_target: bool,
    pub label: Option<Label>,
}

#[derive(Default)]
pub(crate) struct Exits {
    nodes: Vec<Node>,
    /// The registers of each way out, and the node where it begins.
    beginnings: Vec<(Set, u32)>,
    /// The nodes in the order of their code: each one is before its parent.
    order: Vec<u32>,
}

impl Exits {
    pub fn clear(&mut self) {
        self.nodes.clear();
        self.beginnings.clear();
        self.order.clear();
    }

    /// Notes that some way out has to write these registers.
    pub fn add(&mut self, registers: Set) {
        if !self.beginnings.iter().any(|(set, _)| *set == registers) {
            self.beginnings.push((registers, ROOT));
        }
    }

    /// Makes the tree. What most ways out have in common is next to the root.
    pub fn build(&mut self) {
        if self.beginnings.is_empty() {
            return;
        }
        let mut frequency = [0u16; MAX_REGISTERS];
        for (set, _) in &self.beginnings {
            members(*set).for_each(|register| frequency[register] += 1);
        }
        self.nodes.push(Node {
            register: 0,
            parent: NONE,
            first_child: NONE,
            next: NONE,
            is_target: false,
            label: None,
        });
        for i in 0..self.beginnings.len() {
            let mut registers: Vec<usize> = members(self.beginnings[i].0).collect();
            // That the interpreter goes on is the first thing on the way out. So everything behind
            // it can be shared with others.
            registers.sort_by_key(|register| {
                let is_first = matches!(*register, TO_INTERPRETER | TO_INTERPRETER_FOR_ADDRESS);
                (is_first, u16::MAX - frequency[*register], *register)
            });
            let mut node = ROOT;
            for register in registers {
                node = self.child(node, register as u8);
            }
            self.beginnings[i].1 = node;
            self.nodes[node as usize].is_target = true;
        }
        self.sort();
    }

    fn child(&mut self, parent: u32, register: u8) -> u32 {
        let mut child = self.nodes[parent as usize].first_child;
        while child != NONE {
            let node = &self.nodes[child as usize];
            if node.register == register {
                return child;
            }
            child = node.next;
        }
        let new = self.nodes.len() as u32;
        let next = core::mem::replace(&mut self.nodes[parent as usize].first_child, new);
        self.nodes.push(Node {
            register,
            parent,
            first_child: NONE,
            next,
            is_target: false,
            label: None,
        });
        new
    }

    /// Orders the nodes so that only the last child of each one falls into it.
    fn sort(&mut self) {
        let mut open = Vec::from([ROOT]);
        while let Some(node) = open.pop() {
            self.order.push(node);
            let mut child = self.nodes[node as usize].first_child;
            while child != NONE {
                open.push(child);
                child = self.nodes[child as usize].next;
            }
        }
        self.order.reverse();
        for place in 1..self.order.len() {
            let parent = self.nodes[self.order[place - 1] as usize].parent;
            if parent != self.order[place] {
                self.nodes[parent as usize].is_target = true;
            }
        }
    }

    /// Does any way out write this register?
    pub fn has(&self, register: usize) -> bool {
        self.beginnings.iter().any(|(set, _)| set >> register & 1 != 0)
    }

    /// The nodes in the order of their code.
    pub fn order(&self) -> &[u32] {
        &self.order
    }

    pub fn node(&self, node: u32) -> Node {
        self.nodes[node as usize]
    }

    /// Calls a function for each node that needs a label, the one whose code comes last first.
    pub fn open_labels(&mut self, mut open: impl FnMut() -> Label) {
        for node in self.order.iter().rev() {
            let node = &mut self.nodes[*node as usize];
            if node.is_target {
                node.label = Some(open());
            }
        }
    }

    /// Where a way out begins that was added before.
    pub fn beginning(&self, registers: Set) -> Label {
        let found = self.beginnings.iter().find(|(set, _)| *set == registers);
        let (_, node) = found.expect("a way out that nobody has added");
        self.nodes[*node as usize].label.expect("a beginning has a label")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The registers that are written from a node on.
    fn written(exits: &Exits, mut node: u32) -> Set {
        let mut set = 0;
        while node != ROOT {
            let Node { register, parent, .. } = exits.node(node);
            assert_eq!(set >> register & 1, 0, "register {register} twice");
            set |= 1 << register;
            node = parent;
        }
        set
    }

    #[test]
    fn writes_the_right_registers() {
        let sets = [0b1011, 0b0011, 0, 0b1111, 0b0011, 0b1010_0011, 1 << 127];
        let mut exits = Exits::default();
        for _ in 0..2 {
            exits.clear();
            sets.iter().for_each(|set| exits.add(*set));
            exits.build();
            for (set, node) in &exits.beginnings {
                assert_eq!(written(&exits, *node), *set);
            }
            // 0 and 1 are shared by four sets.
            assert_eq!(exits.order().len(), 1 + 2 + 2 + 2 + 1);
            for (place, node) in exits.order().iter().enumerate() {
                let parent = exits.node(*node).parent;
                assert!(*node == ROOT || exits.order()[place + 1..].contains(&parent));
            }
            assert_eq!(exits.order().last(), Some(&ROOT));
        }
    }
}
