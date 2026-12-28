;; What the kernel needs but Rust cannot express: access to the memory of the
;; calling program and to the shared memory, and a check of the native stack.
;;
;; The build merges this into the kernel, so these become ordinary functions of
;; the kernel module. See docs/machine.md for what is in the three memories. The
;; shared one belongs to the container of the program.
;;
;; Functions that take an address check it. Those that copy return 0, or 1 if the
;; program may not use part of the range. Those that return a value return it as 64
;; bits, or -1 if the address is wrong or not a multiple of 4.
(module
  (import "host" "now" (func $host_now (param i32) (result f64)))
  (import "kernel" "memory" (memory $kernel 1 65536 shared))
  (import "program" "memory" (memory $program 0 65536 shared))
  (import "shared" "memory" (memory $shared 1 65536 shared))

  ;; Is the range [start, start + len) outside the program's memory? The sum
  ;; needs 64 bits, because it can be more than 4 GB.
  ;;
  ;; When another thread has made a memory larger, a browser can still use the old size
  ;; here. `memory.grow` always finds the right one, also if it adds nothing. So these do
  ;; that and look again before they say that something is outside.
  (func $outside (param $start i32) (param $len i32) (result i32)
    (local $end i64)
    (local.set $end
      (i64.add (i64.extend_i32_u (local.get $start)) (i64.extend_i32_u (local.get $len))))
    (if (i64.le_u (local.get $end) (i64.shl (i64.extend_i32_u (memory.size $program)) (i64.const 16)))
      (then (return (i32.const 0))))
    (drop (memory.grow $program (i32.const 0)))
    (i64.gt_u (local.get $end) (i64.shl (i64.extend_i32_u (memory.size $program)) (i64.const 16))))

  (func $outside_shared (param $start i32) (param $len i32) (result i32)
    (local $end i64)
    (local.set $end
      (i64.add (i64.extend_i32_u (local.get $start)) (i64.extend_i32_u (local.get $len))))
    (if (i64.le_u (local.get $end) (i64.shl (i64.extend_i32_u (memory.size $shared)) (i64.const 16)))
      (then (return (i32.const 0))))
    (drop (memory.grow $shared (i32.const 0)))
    (i64.gt_u (local.get $end) (i64.shl (i64.extend_i32_u (memory.size $shared)) (i64.const 16))))

  ;; --- What an emulated program may use ---------------------------------------
  ;;
  ;; Its emulator keeps one byte for each 4 KB of the memory, see docs/machine.md: 1 to
  ;; read, 2 to write, 4 to run, and 0 if nothing is mapped there. Whoever may do one
  ;; of these may also read, as on real arm64.
  ;;
  ;; This is only for addresses that come from such a program. The bytes for the
  ;; emulator's own memory are 0, and programs in wasm have no such bytes at all.
  (global $checks_pages (mut i32) (i32.const 0))
  ;; Where these bytes are. The emulator is not at the same place in every process.
  (global $page_table (mut i32) (i32.const 0))

  ;; Returns whether it was on before.
  (func (export "check_pages") (param $is_on i32) (result i32)
    (global.get $checks_pages)
    (global.set $checks_pages (local.get $is_on)))

  (func (export "set_page_table") (param $address i32)
    (global.set $page_table (local.get $address)))

  ;; Does part of the range need a right that the program does not have? For a range
  ;; inside the memory. $right is 7 for reading, and 2 for writing.
  (func $forbidden (param $start i32) (param $len i32) (param $right i32) (result i32)
    (local $page i32)
    (local $last i32)
    (if (i32.eqz (global.get $checks_pages))
      (then (return (i32.const 0))))
    (local.set $page (i32.shr_u (local.get $start) (i32.const 12)))
    (local.set $last
      (i32.shr_u (i32.sub (i32.add (local.get $start) (local.get $len)) (i32.const 1)) (i32.const 12)))
    (loop $next
      (if (i32.eqz (i32.and
            (i32.load8_u $program (i32.add (global.get $page_table) (local.get $page)))
            (local.get $right)))
        (then (return (i32.const 1))))
      (br_if $next
        (i32.le_u (local.tee $page (i32.add (local.get $page) (i32.const 1))) (local.get $last))))
    (i32.const 0))

  ;; The emulator writes this to page 0.
  (func (export "places_behind") (result i32) (i32.load $program (i32.const 20)))

  ;; The entry for some far addresses, or 0. The emulator writes to page 0 where its table is.
  (func (export "far_entry") (param $slot i32) (result i32)
    (local $table i32)
    (if (i32.eqz (local.tee $table (i32.load $program (i32.const 32))))
      (then (return (i32.const 0))))
    (i32.load $program (i32.add (local.get $table) (i32.shl (local.get $slot) (i32.const 2)))))

  (func $unusable (param $start i32) (param $len i32) (param $right i32) (result i32)
    (if (call $outside (local.get $start) (local.get $len))
      (then (return (i32.const 1))))
    (call $forbidden (local.get $start) (local.get $len) (local.get $right)))

  (func (export "is_usable") (param $address i32) (param $right i32) (result i32)
    (i32.eqz (call $unusable (local.get $address) (i32.const 1) (local.get $right))))

  ;; The same for an address in the shared window. The bytes for that say what the program itself
  ;; has mapped there. Whether the memory is that large is another question.
  (func (export "is_forbidden") (param $address i32) (param $len i32) (param $right i32) (result i32)
    (if (i32.eqz (local.get $len)) (then (return (i32.const 0))))
    (call $forbidden (local.get $address) (local.get $len) (local.get $right)))

  ;; --- Copies ---------------------------------------------------------------

  (func (export "copy_in") (param $to i32) (param $from i32) (param $len i32) (result i32)
    (if (call $unusable (local.get $from) (local.get $len) (i32.const 7))
      (then (return (i32.const 1))))
    (memory.copy $kernel $program (local.get $to) (local.get $from) (local.get $len))
    (i32.const 0))

  (func (export "copy_out") (param $to i32) (param $from i32) (param $len i32) (result i32)
    (if (call $unusable (local.get $to) (local.get $len) (i32.const 2))
      (then (return (i32.const 1))))
    (memory.copy $program $kernel (local.get $to) (local.get $from) (local.get $len))
    (i32.const 0))

  (func (export "copy_shared_in") (param $to i32) (param $from i32) (param $len i32) (result i32)
    (if (call $outside_shared (local.get $from) (local.get $len))
      (then (return (i32.const 1))))
    (memory.copy $kernel $shared (local.get $to) (local.get $from) (local.get $len))
    (i32.const 0))

  (func (export "copy_shared_out") (param $to i32) (param $from i32) (param $len i32) (result i32)
    (if (call $outside_shared (local.get $to) (local.get $len))
      (then (return (i32.const 1))))
    (memory.copy $shared $kernel (local.get $to) (local.get $from) (local.get $len))
    (i32.const 0))

  (func (export "copy_shared_to_program") (param $to i32) (param $from i32) (param $len i32) (result i32)
    (if (i32.or
          (call $outside (local.get $to) (local.get $len))
          (call $outside_shared (local.get $from) (local.get $len)))
      (then (return (i32.const 1))))
    (memory.copy $program $shared (local.get $to) (local.get $from) (local.get $len))
    (i32.const 0))

  (func (export "move_shared") (param $to i32) (param $from i32) (param $len i32) (result i32)
    (if (i32.or
          (call $outside_shared (local.get $to) (local.get $len))
          (call $outside_shared (local.get $from) (local.get $len)))
      (then (return (i32.const 1))))
    (memory.copy $shared $shared (local.get $to) (local.get $from) (local.get $len))
    (i32.const 0))

  (func (export "clear_shared") (param $to i32) (param $len i32) (result i32)
    (if (call $outside_shared (local.get $to) (local.get $len))
      (then (return (i32.const 1))))
    (memory.fill $shared (local.get $to) (i32.const 0) (local.get $len))
    (i32.const 0))

  ;; --- Atomic access, for futexes ---------------------------------------------

  (func $wrong (param $address i32) (param $right i32) (result i32)
    (i32.or
      (i32.and (local.get $address) (i32.const 3))
      (call $unusable (local.get $address) (i32.const 4) (local.get $right))))

  (func $wrong_shared (param $address i32) (result i32)
    (i32.or
      (i32.and (local.get $address) (i32.const 3))
      (call $outside_shared (local.get $address) (i32.const 4))))

  (func (export "load") (param $address i32) (result i64)
    (if (call $wrong (local.get $address) (i32.const 7)) (then (return (i64.const -1))))
    (i64.extend_i32_u (i32.atomic.load $program (local.get $address))))

  (func (export "load_shared") (param $address i32) (result i64)
    (if (call $wrong_shared (local.get $address)) (then (return (i64.const -1))))
    (i64.extend_i32_u (i32.atomic.load $shared (local.get $address))))

  ;; Stores `new` if the value is `expected`. Returns the value from before.
  (func (export "exchange") (param $address i32) (param $expected i32) (param $new i32) (result i64)
    (if (call $wrong (local.get $address) (i32.const 2)) (then (return (i64.const -1))))
    (i64.extend_i32_u
      (i32.atomic.rmw.cmpxchg $program (local.get $address) (local.get $expected) (local.get $new))))

  (func (export "exchange_shared") (param $address i32) (param $expected i32) (param $new i32) (result i64)
    (if (call $wrong_shared (local.get $address)) (then (return (i64.const -1))))
    (i64.extend_i32_u
      (i32.atomic.rmw.cmpxchg $shared (local.get $address) (local.get $expected) (local.get $new))))

  ;; --- Check-in flags -----------------------------------------------------------

  ;; The caller passes an address in page 0, so these check nothing.
  (func (export "set_flag") (param $address i32) (param $value i32)
    (i32.atomic.store $shared (local.get $address) (local.get $value)))

  (func (export "flag") (param $address i32) (result i32)
    (i32.atomic.load $shared (local.get $address)))

  ;; --- The size of the shared memory, in pages of 64 KB -----------------------------

  (func (export "shared_pages") (result i32) (memory.size $shared))
  ;; Returns the size from before, or -1 if there is no more memory. Writes the size to the end of page
  ;; 0, so that emulators can see it without asking the browser, which would interrupt all threads.
  (func (export "grow_shared") (param $pages i32) (result i32)
    (local $before i32) (local $known i32) (local $size i32)
    (local.set $before (memory.grow $shared (local.get $pages)))
    (if (i32.eq (local.get $before) (i32.const -1)) (then (return (i32.const -1))))
    (local.set $size (i32.add (local.get $before) (local.get $pages)))
    (loop $again
      (local.set $known (i32.atomic.load $shared (i32.const 65532)))
      (if (i32.lt_u (local.get $known) (local.get $size))
        (then
          (br_if $again (i32.ne (local.get $known)
            (i32.atomic.rmw.cmpxchg $shared (i32.const 65532) (local.get $known) (local.get $size)))))))
    (local.get $before))

  ;; --- The native stack -------------------------------------------------------------

  ;; Traps if there is less than 16 KB left on the native stack.
  ;;
  ;; The kernel runs on the same native stack as the program. If that stack ended
  ;; in the middle of a call, then the call would stop halfway, with locks held.
  ;; So every call starts with this function. It does nothing, but its stack frame
  ;; is large, and the browser checks that a frame fits before it runs a function.
  ;;
  ;; The frame is large because of the branch that never runs: it needs 1024
  ;; values of 16 bytes at the same time, before and after a call. The browser
  ;; cannot know that no thread has address 0.
  (func (export "check_stack") (param $thread i32)
    (local $sum v128)
    (if (i32.eqz (local.get $thread))
      (then
        MANY_LOADS
        (drop (call $host_now (i32.const 0)))
        MANY_XORS
        (local.set $sum)
        (v128.store $kernel (i32.const 0) (local.get $sum))))))
