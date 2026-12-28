//! Copy-on-write memory accounting across a container's `fork` tree.
//!
//! Because `fork` copies a parent's Wasm memory eagerly, counting every process's resident pages
//! independently overcounts shared pages. Each process records its fork parent and the parent's
//! `own` bytes at `fork` until `execve`. Summing bottom-up counts each inherited baseline once
//! at the parent (even if the parent later shrinks or exits) while adding each child's own growth
//! beyond `inherited`.
//!
//! This file needs nothing from the kernel. `kernel/test/fork-tree.mjs` runs its tests as an
//! ordinary program.

#[cfg(test)]
extern crate alloc;

use alloc::vec::Vec;

/// An ended parent remembered while its forked descendants still live.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ForkAncestor {
    pub id: u64,
    pub parent: u64,
    /// `u64::MAX` if unknown at fork time.
    pub inherited: u64,
}

/// One node in a container's fork tree for COW-deduplicated `own` memory accounting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ForkNode {
    pub id: u64,
    /// `0` for a root process or after `execve`.
    pub parent: u64,
    /// Parent's `own` bytes at `fork`, or `u64::MAX` if unknown (treated as fully shared).
    pub inherited: u64,
    /// Current `own` bytes, or `0` for an ended ancestor kept for its live descendants.
    pub own: u64,
}

/// Computes total unreclaimable `own` memory across a fork forest from leaves up:
/// - each child adds only what exceeds what it inherited (`own - inherited`),
/// - what children share with their parent counts once at the parent (`max(parent.own, max child shared)`).
///
/// Expects every child's `id` to be greater than its `parent`'s `id` (monotonic lineage IDs).
pub fn fork_tree_own(nodes: &[ForkNode]) -> u64 {
    if nodes.is_empty() {
        return 0;
    }
    let mut ordered: Vec<ForkNode> = nodes.to_vec();
    ordered.sort_unstable_by(|a, b| b.id.cmp(&a.id));
    let mut child_shared: Vec<(u64, u64)> = Vec::new();
    let mut total = 0u64;
    for node in &ordered {
        let from_children = child_shared.iter().find(|(id, _)| *id == node.id).map_or(0, |(_, bytes)| *bytes);
        let effective = node.own.max(from_children);
        if node.parent != 0 && ordered.iter().any(|other| other.id == node.parent) {
            let (extra, shared) = if node.inherited == u64::MAX {
                (0, effective)
            } else {
                (effective.saturating_sub(node.inherited), effective.min(node.inherited))
            };
            total += extra;
            if let Some((_, best)) = child_shared.iter_mut().find(|(id, _)| *id == node.parent) {
                *best = (*best).max(shared);
            } else {
                child_shared.push((node.parent, shared));
            }
        } else {
            total += effective;
        }
    }
    total
}

/// Compresses ended ancestors in place so every remaining ended ancestor has at least two
/// children (across `live` and `ancestors`). An ended parent with zero children is dropped; one
/// with a single child is spliced out, passing its parent and `min(parent.inherited, child.inherited)`
/// (with `u64::MAX` as infinity, or `(0, 0)` if it was a root) to that child.
pub fn compress_ancestors(ancestors: &mut Vec<ForkAncestor>, live: &mut [ForkNode]) {
    let exists = |id: u64, ancestors: &[ForkAncestor], live: &[ForkNode]| {
        id != 0 && (live.iter().any(|n| n.id == id) || ancestors.iter().any(|a| a.id == id))
    };
    loop {
        let mut changed = false;
        let mut index = 0;
        while index < ancestors.len() {
            let dead = ancestors[index];
            let mut live_child: Option<usize> = None;
            let mut dead_child: Option<usize> = None;
            let mut count = 0usize;
            for (i, node) in live.iter().enumerate() {
                if node.parent == dead.id {
                    live_child = Some(i);
                    count += 1;
                    if count >= 2 {
                        break;
                    }
                }
            }
            if count < 2 {
                for (i, other) in ancestors.iter().enumerate() {
                    if i != index && other.parent == dead.id {
                        dead_child = Some(i);
                        count += 1;
                        if count >= 2 {
                            break;
                        }
                    }
                }
            }
            if count == 0 {
                ancestors.swap_remove(index);
                changed = true;
                continue;
            }
            if count == 1 {
                ancestors.swap_remove(index);
                let has_parent = exists(dead.parent, ancestors, live);
                if let Some(i) = live_child {
                    if has_parent {
                        live[i].parent = dead.parent;
                        live[i].inherited = dead.inherited.min(live[i].inherited);
                    } else {
                        live[i].parent = 0;
                        live[i].inherited = 0;
                    }
                } else if let Some(mut i) = dead_child {
                    // `swap_remove(index)` moved the last element into `index`.
                    if i == ancestors.len() {
                        i = index;
                    }
                    if has_parent {
                        ancestors[i].parent = dead.parent;
                        ancestors[i].inherited = dead.inherited.min(ancestors[i].inherited);
                    } else {
                        ancestors[i].parent = 0;
                        ancestors[i].inherited = 0;
                    }
                }
                changed = true;
                continue;
            }
            index += 1;
        }
        if !changed {
            break;
        }
    }
    if ancestors.is_empty() {
        ancestors.shrink_to_fit();
    }
}

/// Collects reachable dead ancestors for a set of live nodes and prunes unneeded ones in place.
pub fn take_live_ancestors(ancestors: &mut Vec<ForkAncestor>, live: &[ForkNode], out: &mut Vec<ForkNode>) {
    if ancestors.is_empty() {
        return;
    }
    ancestors.sort_unstable_by(|a, b| b.id.cmp(&a.id));
    let mut needed: Vec<u64> =
        live.iter().filter_map(|node| (node.parent != 0).then_some(node.parent)).collect();
    ancestors.retain(|ancestor| {
        if needed.contains(&ancestor.id) {
            if ancestor.parent != 0 && !needed.contains(&ancestor.parent) {
                needed.push(ancestor.parent);
            }
            out.push(ForkNode {
                id: ancestor.id,
                parent: ancestor.parent,
                inherited: ancestor.inherited,
                own: 0,
            });
            true
        } else {
            false
        }
    });
    if ancestors.is_empty() {
        ancestors.shrink_to_fit();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MB: u64 = 1 << 20;

    #[test]
    fn helper_first_family_counts_large_parent_once() {
        let nodes = [
            ForkNode { id: 1, parent: 0, inherited: 0, own: 68 * MB },
            ForkNode { id: 2, parent: 1, inherited: 10 * MB, own: 10 * MB },
            ForkNode { id: 3, parent: 1, inherited: 68 * MB, own: 70 * MB },
            ForkNode { id: 4, parent: 1, inherited: 68 * MB, own: 70 * MB },
            ForkNode { id: 5, parent: 1, inherited: 68 * MB, own: 70 * MB },
        ];
        assert_eq!(fork_tree_own(&nodes), 74 * MB);
    }

    #[test]
    fn manager_and_pool_adds_manager_growth_without_recounting_workers() {
        let nodes = [
            ForkNode { id: 1, parent: 0, inherited: 0, own: 70 * MB },
            ForkNode { id: 2, parent: 1, inherited: 12 * MB, own: 22 * MB },
            ForkNode { id: 3, parent: 1, inherited: 70 * MB, own: 72 * MB },
            ForkNode { id: 4, parent: 1, inherited: 70 * MB, own: 72 * MB },
            ForkNode { id: 5, parent: 1, inherited: 70 * MB, own: 72 * MB },
        ];
        assert_eq!(fork_tree_own(&nodes), 86 * MB);
    }

    #[test]
    fn parent_that_shrinks_still_covers_shared_children_once() {
        let nodes = [
            ForkNode { id: 1, parent: 0, inherited: 0, own: 10 * MB },
            ForkNode { id: 2, parent: 1, inherited: 68 * MB, own: 68 * MB },
            ForkNode { id: 3, parent: 1, inherited: 68 * MB, own: 68 * MB },
            ForkNode { id: 4, parent: 1, inherited: 68 * MB, own: 68 * MB },
        ];
        assert_eq!(fork_tree_own(&nodes), 68 * MB);
    }

    #[test]
    fn exited_parent_stays_as_ancestor_for_live_children_and_prunes_when_unused() {
        let mut ancestors = alloc::vec![
            ForkAncestor { id: 2, parent: 1, inherited: 68 * MB },
            ForkAncestor { id: 9, parent: 1, inherited: 10 * MB },
        ];
        let live = [
            ForkNode { id: 1, parent: 0, inherited: 0, own: 10 * MB },
            ForkNode { id: 3, parent: 2, inherited: 68 * MB, own: 68 * MB },
            ForkNode { id: 4, parent: 2, inherited: 68 * MB, own: 68 * MB },
            ForkNode { id: 5, parent: 2, inherited: 68 * MB, own: 68 * MB },
        ];
        let mut combined = live.to_vec();
        take_live_ancestors(&mut ancestors, &live, &mut combined);
        assert_eq!(ancestors.len(), 1);
        assert_eq!(ancestors[0].id, 2);
        assert_eq!(fork_tree_own(&combined), 68 * MB);

        // Even if the root kept its 68 MB copy, the shared pages still count once.
        combined[0].own = 68 * MB;
        assert_eq!(fork_tree_own(&combined), 68 * MB);

        // Once the workers exit, the dead ancestor is pruned and capacity is freed.
        let root_only = [ForkNode { id: 1, parent: 0, inherited: 0, own: 10 * MB }];
        let mut after = root_only.to_vec();
        take_live_ancestors(&mut ancestors, &root_only, &mut after);
        assert!(ancestors.is_empty());
        assert_eq!(ancestors.capacity(), 0);
        assert_eq!(fork_tree_own(&after), 10 * MB);
    }

    #[test]
    fn grandchild_and_execve_and_growing_child() {
        // Middle inherited 60 MB, grew to 80 MB, forked grandchild, then exited; grandchild grew to 95 MB.
        let grandchild = [
            ForkNode { id: 1, parent: 0, inherited: 0, own: 60 * MB },
            ForkNode { id: 2, parent: 1, inherited: 60 * MB, own: 0 },
            ForkNode { id: 3, parent: 2, inherited: 80 * MB, own: 95 * MB },
        ];
        assert_eq!(fork_tree_own(&grandchild), 95 * MB);

        // Child allocates +120 MB beyond its 68 MB baseline.
        let child_too_much = [
            ForkNode { id: 1, parent: 0, inherited: 0, own: 68 * MB },
            ForkNode { id: 2, parent: 1, inherited: 68 * MB, own: 188 * MB },
        ];
        assert_eq!(fork_tree_own(&child_too_much), 188 * MB);

        // Child after execve has parent=0 and counts independently.
        let after_exec = [
            ForkNode { id: 1, parent: 0, inherited: 0, own: 68 * MB },
            ForkNode { id: 2, parent: 0, inherited: 0, own: 50 * MB },
        ];
        assert_eq!(fork_tree_own(&after_exec), 118 * MB);

        // Unknown inherited baseline errs on the side of letting the program live.
        let unknown = [
            ForkNode { id: 1, parent: 0, inherited: 0, own: 68 * MB },
            ForkNode { id: 2, parent: 1, inherited: u64::MAX, own: 68 * MB },
        ];
        assert_eq!(fork_tree_own(&unknown), 68 * MB);
    }

    #[test]
    fn chain_of_1000_generations_compresses_to_one_node_with_same_sum() {
        // 1,000-generation daemon chain: each process forks once and exits.
        let mut all_nodes = Vec::with_capacity(1000);
        let mut ancestors = Vec::with_capacity(999);
        for step in 1u64..=1000 {
            let parent = step - 1;
            let inherited = if parent == 0 {
                0
            } else if step % 7 == 0 {
                u64::MAX
            } else {
                ((step % 13) + 5) * MB
            };
            let own = if step == 1000 { 42 * MB } else { 0 };
            all_nodes.push(ForkNode { id: step, parent, inherited, own });
            if step < 1000 {
                ancestors.push(ForkAncestor { id: step, parent, inherited });
            }
        }
        let expected = fork_tree_own(&all_nodes);
        let mut live = [all_nodes[999]];
        compress_ancestors(&mut ancestors, &mut live);
        assert!(ancestors.is_empty(), "all 999 ended single-child parents must compress away");
        assert_eq!(ancestors.capacity(), 0);
        assert_eq!(live[0].parent, 0);
        assert_eq!(live[0].inherited, 0);
        assert_eq!(fork_tree_own(&live), expected);

        // Also check a chain hanging off a still-living root: 1,000 dead links compress to 0 dead
        // ancestors, preserving min(inherited) along the whole path and yielding the exact same sum.
        let mut with_root = Vec::with_capacity(1001);
        let mut chain_ancestors = Vec::with_capacity(999);
        with_root.push(ForkNode { id: 1, parent: 0, inherited: 0, own: 60 * MB });
        for step in 2u64..=1001 {
            let parent = step - 1;
            let inherited = if step == 500 {
                12 * MB
            } else if step % 5 == 0 {
                u64::MAX
            } else {
                55 * MB
            };
            let own = if step == 1001 { 70 * MB } else { 0 };
            with_root.push(ForkNode { id: step, parent, inherited, own });
            if step < 1001 {
                chain_ancestors.push(ForkAncestor { id: step, parent, inherited });
            }
        }
        let expected_with_root = fork_tree_own(&with_root);
        let mut live_pair = [with_root[0], with_root[1000]];
        compress_ancestors(&mut chain_ancestors, &mut live_pair);
        assert!(chain_ancestors.is_empty());
        assert_eq!(live_pair[1].parent, 1);
        assert_eq!(live_pair[1].inherited, 12 * MB);
        assert_eq!(fork_tree_own(&live_pair), expected_with_root);
    }

    #[test]
    fn branching_dead_ancestor_compresses_once_down_to_one_child() {
        // Root (1) -> dead middle (2, inh 60) -> two workers (3 inh 68, 4 inh 68).
        let mut ancestors = alloc::vec![ForkAncestor { id: 2, parent: 1, inherited: 60 * MB }];
        let mut two_kids = [
            ForkNode { id: 1, parent: 0, inherited: 0, own: 60 * MB },
            ForkNode { id: 3, parent: 2, inherited: 68 * MB, own: 72 * MB },
            ForkNode { id: 4, parent: 2, inherited: 68 * MB, own: 75 * MB },
        ];
        compress_ancestors(&mut ancestors, &mut two_kids);
        assert_eq!(ancestors.len(), 1, "dead ancestor stays while 2 children live");

        // Worker 4 exits: dead middle (2) now has only worker 3 -> splices into worker 3 with min(60, 68) = 60.
        let before_nodes =
            [two_kids[0], ForkNode { id: 2, parent: 1, inherited: 60 * MB, own: 0 }, two_kids[1]];
        let expected = fork_tree_own(&before_nodes);
        let mut one_kid = [two_kids[0], two_kids[1]];
        compress_ancestors(&mut ancestors, &mut one_kid);
        assert!(ancestors.is_empty());
        assert_eq!(one_kid[1].parent, 1);
        assert_eq!(one_kid[1].inherited, 60 * MB);
        assert_eq!(fork_tree_own(&one_kid), expected);
    }
}
