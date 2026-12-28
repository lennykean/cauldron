;; Works with the memories of two instances, for the tests of the translator. Node has a function
;; that compares memories, but Chrome does not.
(module
  (import "one" "memory" (memory $one 1 65536 shared))
  (import "two" "memory" (memory $two 1 65536 shared))

  ;; The address of the first 16 bytes that are different, or -1. Both numbers are multiples
  ;; of 16.
  (func (export "difference") (param $address i32) (param $end i32) (result i32)
    (loop $next
      (if (i32.ge_u (local.get $address) (local.get $end)) (then (return (i32.const -1))))
      (if (v128.any_true (v128.xor
            (v128.load $one (local.get $address))
            (v128.load $two (local.get $address))))
        (then (return (local.get $address))))
      (local.set $address (i32.add (local.get $address) (i32.const 16)))
      (br $next))
    (unreachable))

  ;; Makes the first memory larger by a page, and writes the address of the page to the second one,
  ;; as quickly as possible. `$base` is added to the address.
  (func (export "grow") (param $where i32) (param $base i32)
    (i64.atomic.store $two (local.get $where)
      (i64.extend_i32_u (i32.add (local.get $base)
        (i32.shl (memory.grow $one (i32.const 1)) (i32.const 16))))))

  ;; Copies a range from the first memory to the second one.
  (func (export "copy") (param $address i32) (param $length i32)
    (memory.copy $two $one (local.get $address) (local.get $address) (local.get $length))))
