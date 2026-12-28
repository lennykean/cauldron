//! Decides from the call graph where the checks go, and which functions can be
//! on the stack while it is saved.

use crate::module::Module;
use crate::options::{EntryChecks, LoopChecks, Options};
use std::collections::{HashMap, HashSet};
use wasmparser::FuncType;

/// Function numbers count from the first function that the module defines.
pub struct Plan {
    /// Functions that check when they are entered.
    pub entry: Vec<bool>,
    pub loops: bool,
    /// Imports that can save the stack.
    pub import_saves: Vec<bool>,
    /// The check-in can save the stack.
    pub checks_save: bool,
    /// Functions that can lead to one of these while they run.
    pub can_save: Vec<bool>,
    /// The same for indirect calls, by signature.
    signature_can_save: Vec<bool>,
    signatures: Signatures,
}

impl Plan {
    pub fn new(m: &Module, opts: &Options) -> Self {
        let signatures = Signatures::new(m);
        let graph = Graph::new(m, &signatures);
        let functions = m.bodies.len();
        let entry = match opts.entry {
            EntryChecks::None => vec![false; functions],
            EntryChecks::All => vec![true; functions],
            EntryChecks::Cycles if !m.library => graph.cut(m),
            // The call graph of a library is not complete.
            EntryChecks::NonLeaf | EntryChecks::Cycles => m.bodies.iter().map(|b| b.calls_anything()).collect(),
        };
        let listed = |name: &str| {
            opts.saves.iter().any(|pattern| match pattern.strip_suffix('*') {
                Some(prefix) => name.starts_with(prefix),
                None => name == pattern,
            })
        };
        let mut plan = Plan {
            entry,
            loops: opts.loops == LoopChecks::All,
            import_saves: m.func_import_names.iter().map(|name| listed(name)).collect(),
            checks_save: listed("cauldron.checkin"),
            can_save: Vec::new(),
            signature_can_save: Vec::new(),
            signatures,
        };
        let mut reached = plan.reach(m, &graph);
        plan.signature_can_save = reached.split_off(functions);
        plan.can_save = reached;
        plan
    }

    pub fn has_check(&self, m: &Module, function: usize) -> bool {
        self.entry[function] || (self.loops && !m.bodies[function].loops.is_empty())
    }

    pub fn indirect_can_save(&self, type_index: u32) -> bool {
        self.signature_can_save[self.signatures.of(type_index) as usize]
    }

    /// Goes backwards through the call graph, from everything that can save.
    fn reach(&self, m: &Module, graph: &Graph) -> Vec<bool> {
        let imports = m.func_imports();
        let functions = m.bodies.len();
        let mut callers = vec![Vec::new(); graph.edges.len()];
        for (from, edges) in graph.edges.iter().enumerate() {
            for &to in edges {
                callers[to as usize].push(from as u32);
            }
        }
        let mut work: Vec<u32> = Vec::new();
        if self.checks_save || self.import_saves.contains(&true) {
            for (f, body) in m.bodies.iter().enumerate() {
                let direct = body.calls.iter().chain(&body.tail_calls)
                    .any(|&c| c < imports && self.import_saves[c as usize]);
                if direct || (self.checks_save && self.has_check(m, f)) {
                    work.push(f as u32);
                }
            }
            if m.open_table {
                work.extend(functions as u32..graph.edges.len() as u32);
            }
        }
        for &f in &m.address_taken {
            if f < imports && self.import_saves[f as usize] {
                work.push(functions as u32 + self.signatures.of(m.func_types[f as usize]));
            }
        }
        let mut seen = vec![false; graph.edges.len()];
        while let Some(node) = work.pop() {
            if !std::mem::replace(&mut seen[node as usize], true) {
                work.extend(&callers[node as usize]);
            }
        }
        seen
    }
}

impl crate::module::Body<'_> {
    fn calls_anything(&self) -> bool {
        [&self.calls, &self.indirect, &self.tail_calls, &self.tail_indirect].iter().any(|list| !list.is_empty())
    }
}

struct Signatures {
    /// Signature number of every type index.
    of_type: Vec<u32>,
    count: usize,
}

impl Signatures {
    fn new(m: &Module) -> Self {
        let mut seen: HashMap<&FuncType, u32> = HashMap::new();
        let mut of_type = Vec::with_capacity(m.types.len());
        for ty in &m.types {
            let next = seen.len() as u32;
            of_type.push(match ty {
                _ if !m.exact_types => 0,
                Some(f) => *seen.entry(f).or_insert(next),
                None => u32::MAX,
            });
        }
        let count = seen.len().max(1);
        Signatures { of_type, count }
    }

    fn of(&self, type_index: u32) -> u32 {
        self.of_type[type_index as usize]
    }
}

/// The call graph. Nodes are the defined functions, followed by one node per
/// signature that stands for "any function of this type whose address is taken".
struct Graph {
    functions: usize,
    edges: Vec<Vec<u32>>,
}

impl Graph {
    fn new(m: &Module, signatures: &Signatures) -> Self {
        let functions = m.bodies.len();
        let imports = m.func_imports();
        let mut edges = vec![Vec::new(); functions + signatures.count];
        for (f, body) in m.bodies.iter().enumerate() {
            let direct = body.calls.iter().chain(&body.tail_calls);
            let indirect = body.indirect.iter().chain(&body.tail_indirect);
            edges[f].extend(direct.filter(|&&c| c >= imports).map(|c| c - imports));
            edges[f].extend(indirect.map(|&ty| functions as u32 + signatures.of(ty)));
        }
        for &f in &m.address_taken {
            if f >= imports {
                let signature = signatures.of(m.func_types[f as usize]);
                edges[functions + signature as usize].push(f - imports);
            }
        }
        Graph { functions, edges }
    }

    /// Tarjan's algorithm without recursion. Only returns components that contain a cycle.
    fn cycles(&self, alive: &[bool]) -> Vec<Vec<u32>> {
        const NEW: u32 = u32::MAX;
        let n = self.edges.len();
        let (mut index, mut low) = (vec![NEW; n], vec![0u32; n]);
        let mut on_stack = vec![false; n];
        let mut stack: Vec<u32> = Vec::new();
        let mut work: Vec<(u32, usize)> = Vec::new();
        let mut next = 0;
        let mut found = Vec::new();
        for root in 0..n as u32 {
            if !alive[root as usize] || index[root as usize] != NEW {
                continue;
            }
            work.push((root, 0));
            while let Some((node, edge)) = work.pop() {
                let v = node as usize;
                if edge == 0 {
                    index[v] = next;
                    low[v] = next;
                    next += 1;
                    stack.push(node);
                    on_stack[v] = true;
                }
                let mut position = edge;
                let mut child = None;
                while let Some(&w) = self.edges[v].get(position) {
                    position += 1;
                    if !alive[w as usize] {
                        continue;
                    }
                    if index[w as usize] == NEW {
                        child = Some(w);
                        break;
                    }
                    if on_stack[w as usize] {
                        low[v] = low[v].min(index[w as usize]);
                    }
                }
                if let Some(w) = child {
                    // `position` is at least 1 here, so `node` is not set up again.
                    work.push((node, position));
                    work.push((w, 0));
                    continue;
                }
                if let Some(&(parent, _)) = work.last() {
                    low[parent as usize] = low[parent as usize].min(low[v]);
                }
                if low[v] == index[v] {
                    let start = stack.iter().rposition(|&s| s == node).unwrap();
                    let members = stack.split_off(start);
                    for &s in &members {
                        on_stack[s as usize] = false;
                    }
                    if members.len() > 1 || self.edges[v].contains(&node) {
                        found.push(members);
                    }
                }
            }
        }
        found
    }

    /// Picks functions so that every cycle in the graph contains at least one of
    /// them. Finding the smallest such set is hard, so this is a heuristic.
    fn cut(&self, m: &Module) -> Vec<bool> {
        let mut alive = vec![true; self.edges.len()];
        let mut chosen = vec![false; self.functions];
        loop {
            let cycles = self.cycles(&alive);
            if cycles.is_empty() {
                return chosen;
            }
            for members in cycles {
                let inside: HashSet<u32> = members.iter().copied().collect();
                let mut incoming: HashMap<u32, u64> = HashMap::new();
                for &f in &members {
                    for g in self.edges[f as usize].iter().filter(|g| inside.contains(g)) {
                        *incoming.entry(*g).or_default() += 1;
                    }
                }
                let functions = members.iter().copied().filter(|&f| (f as usize) < self.functions);
                let mut candidates: Vec<_> = functions
                    .map(|f| {
                        let edges = &self.edges[f as usize];
                        let outgoing = edges.iter().filter(|g| inside.contains(g)).count() as u64;
                        // A function that calls itself has to be chosen anyway. Among
                        // equals, take the larger one: one check matters less there.
                        let degree = incoming.get(&f).copied().unwrap_or(0) * outgoing;
                        (edges.contains(&f), degree, m.bodies[f as usize].ops, std::cmp::Reverse(f))
                    })
                    .collect();
                candidates.sort_unstable_by(|a, b| b.cmp(a));
                // One at a time gives the smallest set, but takes too long in a
                // program with tens of thousands of functions.
                let selfish = candidates.iter().filter(|c| c.0).count();
                let count = selfish.max(candidates.len() / 64).max(1);
                for (.., std::cmp::Reverse(f)) in &candidates[..count] {
                    alive[*f as usize] = false;
                    chosen[*f as usize] = true;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(wat: &str, options: &str) -> Plan {
        let wasm = wat::parse_str(wat).unwrap();
        let m = Module::parse(&wasm).unwrap();
        Plan::new(&m, &Options::parse(options).unwrap())
    }

    fn set(list: &[bool]) -> Vec<usize> {
        list.iter().enumerate().filter_map(|(i, &x)| x.then_some(i)).collect()
    }

    #[test]
    fn straight_calls_need_no_check() {
        let p = plan("(module (func $a call $b call $b) (func $b call $c) (func $c))", "");
        assert_eq!(set(&p.entry), []);
    }

    #[test]
    fn self_recursion_is_checked() {
        let p = plan("(module (func $a call $b) (func $b call $b))", "");
        assert_eq!(set(&p.entry), [1]);
    }

    #[test]
    fn one_check_breaks_a_ring() {
        let p = plan(
            "(module (func $a call $b) (func $b call $c) (func $c call $a) (func $d call $a))",
            "",
        );
        assert_eq!(set(&p.entry).len(), 1);
        assert!(!p.entry[3]);
    }

    #[test]
    fn a_ring_of_tail_calls_is_checked() {
        let p = plan("(module (func $a return_call $b) (func $b return_call $a))", "");
        assert_eq!(set(&p.entry).len(), 1);
    }

    #[test]
    fn hub_is_chosen_before_spokes() {
        // $hub calls three functions that all call it back.
        let p = plan(
            "(module (func $x call $hub) (func $y call $hub) (func $z call $hub)
               (func $hub call $x call $y call $z))",
            "",
        );
        assert_eq!(set(&p.entry), [3]);
    }

    #[test]
    fn indirect_recursion_is_checked() {
        let p = plan(
            "(module (type $t (func)) (type $u (func (param i32)))
               (table 2 funcref) (elem (i32.const 0) $a $b)
               (func $a (type $t) (call_indirect (type $t) (i32.const 0)))
               (func $b (type $u))
               (func $c (call_indirect (type $u) (i32.const 1) (i32.const 1))))",
            "",
        );
        assert_eq!(set(&p.entry), [0]);
    }

    #[test]
    fn deep_graphs_do_not_overflow_the_stack() {
        let mut wat = String::from("(module ");
        for i in 0..20_000 {
            wat += &format!("(func $f{i} call $f{})", (i + 1) % 20_000);
        }
        wat += ")";
        assert!(!set(&plan(&wat, "").entry).is_empty());
    }

    #[test]
    fn saving_follows_signatures() {
        let wat = r#"(module (type $t (func)) (type $u (func (param i32)))
             (import "wosix_1" "fork" (func $fork (result i32)))
             (table 2 funcref) (elem (i32.const 0) $forks $other)
             (func $forks (type $t) (drop (call $fork)))
             (func $other (type $u))
             (func $can (call_indirect (type $t) (i32.const 0)))
             (func $cannot (call_indirect (type $u) (i32.const 1) (i32.const 1)))
             (func $main call $can call $cannot)
             (func $tail return_call $can))"#;
        let p = plan(wat, "save=fork");
        assert_eq!(set(&p.can_save), [0, 2, 4, 5]);
        assert!(plan(wat, "save=never").can_save.iter().all(|x| !x));
    }

    #[test]
    fn unseen_code_is_expected_to_do_anything() {
        let program = |extra: &str| {
            format!(
                r#"(module (import "wosix_1" "fork" (func $fork (result i32)))
                     (func $indirect (call_indirect (i32.const 0))) (func $leaf)
                     (func $caller call $leaf) {extra})"#
            )
        };
        let closed = plan(&program("(table 1 funcref)"), "save=fork");
        assert_eq!((set(&closed.can_save), set(&closed.entry)), (vec![], vec![]));
        let open = plan(&program(r#"(table (export "t") 1 funcref)"#), "save=fork");
        assert_eq!(set(&open.can_save), [0]);
        let library = program(r#"(@dylink.0 (mem-info)) (table 1 funcref)"#);
        assert_eq!(set(&plan(&library, "save=fork").entry), [0, 2]);
    }
}
