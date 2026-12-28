# Threads, fibers, processes, pipes, signals and Ractors.
require "open3"
require "timeout"

counter, mutex = 0, Mutex.new
10.times.map { Thread.new { 1000.times { mutex.synchronize { counter += 1 } } } }.each(&:join)
puts counter
queue = Thread::SizedQueue.new(2)
producer = Thread.new { 5.times { |i| queue << i }; queue.close }
seen = []
while (item = queue.pop) do seen << item end
producer.join
puts seen.inspect
puts Thread.new { Thread.current[:x] = 1; sleep 0.01; :result }.value
begin
  Timeout.timeout(0.05) { sleep }
rescue Timeout::Error => error
  puts error.class
end

fiber = Fiber.new { |x| y = Fiber.yield(x * 2); Fiber.yield(y + 1); :done }
puts fiber.resume(5), fiber.resume(10), fiber.resume
puts Enumerator.new { |y| a, b = 0, 1; loop { y << a; a, b = b, a + b } }.lazy.select(&:even?).first(5).inspect

reader, writer = IO.pipe
pid = fork do
  reader.close
  writer.puts "from the child"
  exit! 3
end
writer.close
puts reader.read, Process.wait2(pid)[1].exitstatus
puts `echo backticks`, $?.success?, system("exit 2"), $?.exitstatus
out, err, status = Open3.capture3("tr a-z A-Z; echo oops >&2; exit 4", stdin_data: "input")
puts out, err, status.exitstatus
puts IO.popen(["cat"], "r+") { |io| io.write "through cat"; io.close_write; io.read }

trap("USR1") { puts "got USR1" }
Process.kill("USR1", Process.pid)
sleep 0.05
child = spawn("sleep 1000")
Process.kill("TERM", child)
puts Process.wait2(child)[1].termsig

$VERBOSE = nil
ractors = 3.times.map { |i| Ractor.new(i) { |n| (1..1000).sum * n } }
puts ractors.map(&:value).inspect
$stdout.flush
exec "echo", "echo took the place of Ruby"
