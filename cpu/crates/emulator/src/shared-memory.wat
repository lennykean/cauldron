;; Access to the shared memory, for crates/guest/src/memory.rs. Rust only reaches
;; one memory, and that is the process's own. cpu/build.mjs merges this module into
;; the emulator, so these become ordinary functions of it.
;;
;; A place is an address in the shared memory of the container. Page 0 holds the
;; check-in flags of its threads. Programs only read their own flag, so everything
;; else here refuses to touch that page.
(module
  (import "env" "shared" (memory $shared 1 65536 shared))
  (import "emulator" "memory" (memory $own 2048 65535 shared))
  (import "emulator" "__heap_base" (global $heap_base i32))

  ;; Breaks as if the program had used an address beyond the end of its memory. No
  ;; process can have this one.
  (func $refuse
    (drop (i32.load $own (i32.const 0xfffffff0))))

  (func $check (param $place i32)
    (if (i32.lt_u (local.get $place) (i32.const 65536)) (then (call $refuse))))

  (func (export "load32") (param $address i32) (result i32)
    (i32.atomic.load $shared (local.get $address)))

  ;; V8 lets a thread use an old size of a memory for a while. This makes it look again.
  (func $look_again (export "look_again") (drop (memory.grow $shared (i32.const 0))))

  ;; The same, but only if it is necessary. The kernel writes the size to the end of page 0.
  (func (export "learn_size")
    (if (i32.lt_u (memory.size $shared) (i32.atomic.load $shared (i32.const 65532)))
      (then (call $look_again))))

  ;; Writes the static data of the emulator again. cpu/build.mjs replaces the number.
  (func (export "load_data") (drop (i32.const 0x10adda7a)))

  ;; Where the static data ends.
  (func (export "data_end") (result i32) (global.get $heap_base))

  ;; These break if part of the range is beyond the end of a memory.
  (func (export "copy_in") (param $to i32) (param $place i32) (param $len i32)
    (call $check (local.get $place))
    (memory.copy $own $shared (local.get $to) (local.get $place) (local.get $len)))

  (func (export "copy_out") (param $place i32) (param $from i32) (param $len i32)
    (call $check (local.get $place))
    (memory.copy $shared $own (local.get $place) (local.get $from) (local.get $len)))

  ;; The size is 1, 2, 4 or 8 bytes. These break if the place is not a multiple of it.
  (func (export "load") (param $place i32) (param $size i32) (result i64)
    (call $check (local.get $place))
    (block $8 (block $4 (block $2 (block $1
      (br_table $8 $1 $2 $8 $4 $8 (local.get $size)))
      (return (i64.atomic.load8_u $shared (local.get $place))))
      (return (i64.atomic.load16_u $shared (local.get $place))))
      (return (i64.atomic.load32_u $shared (local.get $place))))
    (i64.atomic.load $shared (local.get $place)))

  (func (export "store") (param $place i32) (param $size i32) (param $value i64)
    (call $check (local.get $place))
    (block $8 (block $4 (block $2 (block $1
      (br_table $8 $1 $2 $8 $4 $8 (local.get $size)))
      (i64.atomic.store8 $shared (local.get $place) (local.get $value)) (return))
      (i64.atomic.store16 $shared (local.get $place) (local.get $value)) (return))
      (i64.atomic.store32 $shared (local.get $place) (local.get $value)) (return))
    (i64.atomic.store $shared (local.get $place) (local.get $value)))

  ;; For the smaller sizes, an expected value with higher bits would never match.
  (func (export "compare_exchange")
    (param $place i32) (param $size i32) (param $expected i64) (param $new i64) (result i64)
    (call $check (local.get $place))
    (block $8 (block $4 (block $2 (block $1
      (br_table $8 $1 $2 $8 $4 $8 (local.get $size)))
      (return (i64.atomic.rmw8.cmpxchg_u $shared (local.get $place)
        (i64.and (local.get $expected) (i64.const 0xff)) (local.get $new))))
      (return (i64.atomic.rmw16.cmpxchg_u $shared (local.get $place)
        (i64.and (local.get $expected) (i64.const 0xffff)) (local.get $new))))
      (return (i64.atomic.rmw32.cmpxchg_u $shared (local.get $place)
        (i64.and (local.get $expected) (i64.const 0xffffffff)) (local.get $new))))
    (i64.atomic.rmw.cmpxchg $shared (local.get $place) (local.get $expected) (local.get $new)))

CHANGES
)
