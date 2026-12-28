# Methods, blocks, arrays, hashes and strings.
def fib(n) = n < 2 ? n : fib(n - 1) + fib(n - 2)
puts fib(25)
primes = (2..60_000).each_with_object([]) { |n, found| found << n if found.take_while { |p| p * p <= n }.none? { |p| (n % p).zero? } }
puts primes.size
counts = Hash.new(0)
200_000.times { |i| counts["key#{i % 500}"] += i }
puts counts.values.sum
puts (1..100_000).map { |i| (i * 7919) % 100_003 }.sort.each_slice(1000).map(&:first).sum
puts "lorem ipsum dolor " * 3000 =~ /dolor \z/, ("lorem ipsum " * 20_000).gsub(/o(.)/) { $1.upcase }.count("R")
