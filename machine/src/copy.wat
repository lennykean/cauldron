;; Copies between two shared memories, compares them, and clears one. This is 3 to 10 times
;; faster than what typed arrays do with shared memory. memory.ts contains the result.
;; To change it: wat2wasm --enable-threads copy.wat -o - | base64
(module
  (import "env" "to" (memory $to 0 65536 shared))
  (import "env" "from" (memory $from 0 65536 shared))
  ;; Between the same addresses.
  (func (export "copy") (param $address i32) (param $length i32)
    (memory.copy $to $from (local.get $address) (local.get $address) (local.get $length)))
  (func (export "move") (param $address i32) (param $source i32) (param $length i32)
    (memory.copy $to $from (local.get $address) (local.get $source) (local.get $length)))
  (func (export "clear") (param $address i32) (param $length i32)
    (memory.fill $to (local.get $address) (i32.const 0) (local.get $length)))
  ;; Are there only zeros from here to `end`? The length is a multiple of 64, and more than 0.
  (func (export "isEmpty") (param $address i32) (param $end i32) (result i32)
    (loop $next
      (if (v128.any_true
        (v128.or
          (v128.or (v128.load $to (local.get $address)) (v128.load $to offset=16 (local.get $address)))
          (v128.or (v128.load $to offset=32 (local.get $address)) (v128.load $to offset=48 (local.get $address)))))
        (then (return (i32.const 0))))
      (local.set $address (i32.add (local.get $address) (i32.const 64)))
      (br_if $next (i32.lt_u (local.get $address) (local.get $end))))
    (i32.const 1))
  ;; Is it the same in both memories? As above.
  (func (export "isSame") (param $address i32) (param $source i32) (param $end i32) (result i32)
    (loop $next
      (if (v128.any_true
        (v128.or
          (v128.or
            (v128.xor (v128.load $to (local.get $address)) (v128.load $from (local.get $source)))
            (v128.xor (v128.load $to offset=16 (local.get $address)) (v128.load $from offset=16 (local.get $source))))
          (v128.or
            (v128.xor (v128.load $to offset=32 (local.get $address)) (v128.load $from offset=32 (local.get $source)))
            (v128.xor (v128.load $to offset=48 (local.get $address)) (v128.load $from offset=48 (local.get $source))))))
        (then (return (i32.const 0))))
      (local.set $address (i32.add (local.get $address) (i32.const 64)))
      (local.set $source (i32.add (local.get $source) (i32.const 64)))
      (br_if $next (i32.lt_u (local.get $address) (local.get $end))))
    (i32.const 1)))
