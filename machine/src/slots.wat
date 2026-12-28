;; Fills the slots of a function table. jit.ts contains the result. To change it:
;; wat2wasm --enable-threads slots.wat -o - | base64
(module
  (type $region (func (param i32 i32 i32) (result i64)))
  (import "env" "memory" (memory 1 65536 shared))
  (import "env" "table" (table 0 funcref))

  ;; What an empty slot holds: there is no translated code for $pc. Returns MISSING.
  (func $empty (type $region) (param $cpu i32) (param $pc i32) (param $room i32) (result i64)
    (i64.or (i64.const 0x7_0000_0000) (i64.extend_i32_u (local.get $pc))))

  ;; Adds empty slots until the table has this size.
  (func (export "grow") (param $size i32)
    (drop (table.grow (ref.func $empty) (i32.sub (local.get $size) (table.size)))))

  (func (export "clear") (param $first i32) (param $count i32)
    (table.fill (local.get $first) (ref.func $empty) (local.get $count)))

  (elem declare func $empty))
