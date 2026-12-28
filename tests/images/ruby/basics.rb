# Strings, numbers, collections, files and time.
require "json"
require "date"
require "digest"
require "set"
require "tempfile"
require "tmpdir"
require "zlib"

puts "Grüße".upcase, "a-b_c".tr("-_", "  ").split.map(&:capitalize).join(" "), "%05.2f|%-4s|%x" % [3.14159, "ab", 255]
puts "2024-02-29 and 2023-01-01".scan(/(\d+)-(\d+)/).inspect, "日本語".bytes.size
puts 2**100, 7.divmod(-2).inspect, 10.fdiv(3), Rational(3, 4) + 1, Complex(1, 2)**2, Math.sqrt(2)
puts (1..10).each_slice(3).map(&:sum).inspect, %w[b a c].sort.reverse.inspect, [3, 1, 2].minmax.inspect
hash = Hash.new { |h, key| h[key] = key * 2 }
hash[2]
puts hash, { a: 1, "b" => [nil, true] }.to_json, JSON.parse('{"x": [1, 2.5, "y"]}'), Set[1, 2, 2].size
case { name: "Ann", roles: [:admin, :user] }
in { name: String => name, roles: [*, :user, *] }
  puts "matched #{name}"
end
Point = Data.define(:x, :y) { def +(other) = with(x: x + other.x, y: y + other.y) }
puts (Point.new(1, 2) + Point.new(3, 4)).inspect
puts Date.new(2024, 2, 29).next_year, Time.at(0).utc.iso8601, Digest::SHA256.hexdigest("text")

Tempfile.create("test") do |file|
  file.puts "one", "two"
  file.flush
  puts File.readlines(file.path, chomp: true).inspect, File.size(file.path), File.stat(file.path).mode.to_s(8)
end
Dir.mktmpdir do |folder|
  Dir.chdir(folder) do
    File.write("a", "x" * 100_000)
    Zlib::GzipWriter.open("a.gz") { |gz| gz.write File.read("a") }
    puts Dir.glob("*").sort.inspect, Zlib::GzipReader.open("a.gz", &:read) == File.read("a")
    File.symlink("a", "link")
    puts File.symlink?("link"), File.readlink("link"), File.exist?("nothing")
  end
end
begin
  File.open("/nosuchfile")
rescue SystemCallError => error
  puts error.class, error.message
end
def risky = yield
begin
  risky { raise ArgumentError, "wrong" }
rescue => error
  puts "#{error.class}: #{error.message}"
ensure
  puts "ensured"
end
puts ObjectSpace.count_objects[:TOTAL] > 0, RUBY_ENGINE, RUBY_PLATFORM
